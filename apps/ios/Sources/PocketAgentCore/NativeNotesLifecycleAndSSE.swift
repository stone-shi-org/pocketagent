import Foundation

// MARK: - Native Notes File/Folder CRUD, Pin/Star, Trash, Uploads & Vault SSE (PA-456)

public extension NativeNotesPathPolicy {
    /// Server-enforced raw attachment byte cap (`packages/protocol/src/prompt-attachment.ts`).
    static let maxAttachmentUploadBytes: Int = 20 * 1024 * 1024
    /// Server-enforced maximum attachment filename length.
    static let maxAttachmentNameChars: Int = 255

    /// Validates and normalizes a new Markdown note path, combining an optional
    /// `parentFolder` and appending `.md` when no Markdown extension is supplied.
    /// Strictly refuses `..`, `.obsidian`, `.git`, `.worktrees`, `.annotations`,
    /// `.pocketagent-notes`, absolute paths, and control characters.
    static func normalizeNewNotePath(_ rawName: String, parentFolder: String? = nil) -> String? {
        let trimmedName = rawName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        guard !trimmedName.isEmpty, !trimmedName.hasPrefix("/") else { return nil }

        let combined: String
        if let parentFolder, !parentFolder.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            guard let cleanParent = normalizeSafeVaultPath(parentFolder) else { return nil }
            combined = "\(cleanParent)/\(trimmedName)"
        } else {
            combined = trimmedName
        }

        guard let cleanBase = normalizeSafeVaultPath(combined) else { return nil }
        if isMarkdownPath(cleanBase) {
            return cleanBase
        }
        return normalizeSafeVaultPath("\(cleanBase).md")
    }

    /// Validates and normalizes a new folder path, combining an optional `parentFolder`.
    static func normalizeNewFolderPath(_ rawName: String, parentFolder: String? = nil) -> String? {
        let trimmedName = rawName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        guard !trimmedName.isEmpty, !trimmedName.hasPrefix("/") else { return nil }

        let combined: String
        if let parentFolder, !parentFolder.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            guard let cleanParent = normalizeSafeVaultPath(parentFolder) else { return nil }
            combined = "\(cleanParent)/\(trimmedName)"
        } else {
            combined = trimmedName
        }
        return normalizeSafeVaultPath(combined)
    }

    /// Validates a rename or move target path for an existing file or folder.
    /// Preserves `.md` when renaming a Markdown note without typing an extension,
    /// refuses identical paths, refuses moving a folder inside itself, and strictly
    /// enforces `normalizeSafeVaultPath` on both endpoints.
    static func normalizeRenameTargetPath(
        fromPath: String,
        targetInput: String,
        isDir: Bool
    ) -> String? {
        guard let cleanFrom = normalizeSafeVaultPath(fromPath) else { return nil }
        let trimmed = targetInput
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        guard !trimmed.isEmpty, !trimmed.hasPrefix("/") else { return nil }

        var candidate = trimmed
        if !isDir && isMarkdownPath(cleanFrom) && fileExtension(of: candidate).isEmpty {
            candidate += ".md"
        }
        guard let cleanTo = normalizeSafeVaultPath(candidate), cleanTo != cleanFrom else {
            return nil
        }
        if isDir && cleanTo.hasPrefix("\(cleanFrom)/") {
            return nil
        }
        return cleanTo
    }

    /// Sanitizes an attachment filename for `POST /api/notes/vaults/:id/attachments?name=...`.
    static func sanitizeAttachmentFileName(_ raw: String, fallbackExtension: String = "bin") -> String {
        let replaced = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        let lastSegment = replaced.split(separator: "/").last.map(String.init) ?? ""
        var cleaned = ""
        for scalar in lastSegment.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar) || scalar == "\n" || scalar == "\r" {
                continue
            }
            cleaned.unicodeScalars.append(scalar)
        }
        cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasPrefix(".") {
            cleaned.removeFirst()
        }
        cleaned = cleaned.replacingOccurrences(of: "..", with: ".")
        if cleaned.count > 180 {
            let ext = fileExtension(of: cleaned)
            if !ext.isEmpty && ext.count <= 12 {
                let stemLimit = max(1, 180 - ext.count - 1)
                let stem = String(cleaned.prefix(stemLimit))
                cleaned = "\(stem).\(ext)"
            } else {
                cleaned = String(cleaned.prefix(180))
            }
        }
        if cleaned.isEmpty {
            let ext = fallbackExtension.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
            return ext.isEmpty ? "attachment.bin" : "attachment.\(ext)"
        }
        return cleaned
    }
}

// MARK: - Domain Models (CRUD, Pin/Star, Trash, Uploads, Vault SSE)

public enum NativeVaultTreeFilter: String, CaseIterable, Identifiable, Equatable, Hashable, Sendable {
    case all
    case starred
    case pinned

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .all: return "All"
        case .starred: return "Starred"
        case .pinned: return "Pinned"
        }
    }

    public var systemImage: String {
        switch self {
        case .all: return "folder"
        case .starred: return "star.fill"
        case .pinned: return "pin.fill"
        }
    }
}

public struct NativeRenameLinkSample: Equatable, Hashable, Sendable {
    public let line: Int
    public let before: String
    public let after: String

    public init(line: Int, before: String, after: String) {
        self.line = line
        self.before = before
        self.after = after
    }
}

public struct NativeRenameAffectedNote: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public let path: String
    public let linkCount: Int
    public let samples: [NativeRenameLinkSample]

    public init(path: String, linkCount: Int, samples: [NativeRenameLinkSample] = []) {
        self.path = path
        self.linkCount = linkCount
        self.samples = samples
    }
}

public struct NativeRenamePreview: Equatable, Sendable {
    public let fromPath: String
    public let toPath: String
    public let isDir: Bool
    public let movedFileCount: Int
    public let affectedNoteCount: Int
    public let totalLinkUpdates: Int
    public let linkStyle: String
    public let affectedNotes: [NativeRenameAffectedNote]

    public init(
        fromPath: String,
        toPath: String,
        isDir: Bool,
        movedFileCount: Int,
        affectedNoteCount: Int,
        totalLinkUpdates: Int,
        linkStyle: String = "wikilink",
        affectedNotes: [NativeRenameAffectedNote] = []
    ) {
        self.fromPath = fromPath
        self.toPath = toPath
        self.isDir = isDir
        self.movedFileCount = movedFileCount
        self.affectedNoteCount = affectedNoteCount
        self.totalLinkUpdates = totalLinkUpdates
        self.linkStyle = linkStyle
        self.affectedNotes = affectedNotes
    }
}

public struct NativeRenameResult: Equatable, Sendable {
    public let changeId: String
    public let fromPath: String
    public let toPath: String
    public let isDir: Bool
    public let movedFileCount: Int
    public let updatedNotePaths: [String]
    public let totalLinkUpdates: Int
    public let linkStyle: String
    public let commitSha: String?

    public init(
        changeId: String,
        fromPath: String,
        toPath: String,
        isDir: Bool,
        movedFileCount: Int,
        updatedNotePaths: [String] = [],
        totalLinkUpdates: Int = 0,
        linkStyle: String = "wikilink",
        commitSha: String? = nil
    ) {
        self.changeId = changeId
        self.fromPath = fromPath
        self.toPath = toPath
        self.isDir = isDir
        self.movedFileCount = movedFileCount
        self.updatedNotePaths = updatedNotePaths
        self.totalLinkUpdates = totalLinkUpdates
        self.linkStyle = linkStyle
        self.commitSha = commitSha
    }
}

public struct NativeUndoConflict: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { relPath }
    public let relPath: String
    public let currentActor: String
    public let changedAt: Int64
    public let reason: String

    public init(relPath: String, currentActor: String, changedAt: Int64, reason: String) {
        self.relPath = relPath
        self.currentActor = currentActor
        self.changedAt = changedAt
        self.reason = reason
    }
}

public struct NativeUndoChangeResult: Equatable, Sendable {
    public let ok: Bool
    public let changeId: String
    public let restoredPaths: [String]
    public let skippedConflicts: [NativeUndoConflict]
    public let commitSha: String?

    public init(
        ok: Bool,
        changeId: String,
        restoredPaths: [String],
        skippedConflicts: [NativeUndoConflict] = [],
        commitSha: String? = nil
    ) {
        self.ok = ok
        self.changeId = changeId
        self.restoredPaths = restoredPaths
        self.skippedConflicts = skippedConflicts
        self.commitSha = commitSha
    }
}

/// Strictly memory-only 1-tap Undo banner shown after a rename/move change batch.
public struct NativeVaultUndoToast: Identifiable, Equatable, Sendable {
    public var id: String { changeId }
    public let changeId: String
    public let vaultID: String
    public let hostID: String?
    public let fromPath: String
    public let toPath: String
    public let isDir: Bool
    public let movedFileCount: Int
    public let totalLinkUpdates: Int
    public let summary: String

    public init(
        changeId: String,
        vaultID: String,
        hostID: String?,
        fromPath: String,
        toPath: String,
        isDir: Bool,
        movedFileCount: Int,
        totalLinkUpdates: Int,
        summary: String
    ) {
        self.changeId = changeId
        self.vaultID = vaultID
        self.hostID = hostID
        self.fromPath = fromPath
        self.toPath = toPath
        self.isDir = isDir
        self.movedFileCount = movedFileCount
        self.totalLinkUpdates = totalLinkUpdates
        self.summary = summary
    }
}

public struct NativeTrashEntry: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { versionId }
    public let versionId: String
    public let relPath: String
    public let name: String
    public let size: Int
    public let deletedAt: Int64
    public let actor: String
    public let chatId: String?
    public let chatTitle: String?
    public let sha256: String
    public let summary: String

    public init(
        versionId: String,
        relPath: String,
        name: String,
        size: Int,
        deletedAt: Int64,
        actor: String,
        chatId: String? = nil,
        chatTitle: String? = nil,
        sha256: String = "",
        summary: String = ""
    ) {
        self.versionId = versionId
        self.relPath = relPath
        self.name = name
        self.size = max(0, size)
        self.deletedAt = deletedAt
        self.actor = actor
        self.chatId = chatId
        self.chatTitle = chatTitle
        self.sha256 = sha256
        self.summary = summary
    }
}

public struct NativeTrashRestoreResult: Equatable, Sendable {
    public let ok: Bool
    public let relPath: String
    public let versionId: String?

    public init(ok: Bool, relPath: String, versionId: String? = nil) {
        self.ok = ok
        self.relPath = relPath
        self.versionId = versionId
    }
}

public struct NativeTrashPurgeResult: Equatable, Sendable {
    public let ok: Bool
    public let deletedFiles: Int
    public let deletedVersions: Int
    public let freedBlobs: Int

    public init(ok: Bool, deletedFiles: Int, deletedVersions: Int, freedBlobs: Int) {
        self.ok = ok
        self.deletedFiles = deletedFiles
        self.deletedVersions = deletedVersions
        self.freedBlobs = freedBlobs
    }
}

public struct NativeNoteAttachmentUploadResult: Equatable, Sendable {
    public let path: String
    public let name: String
    public let size: Int
    public let mtimeMs: Double
    public let embedText: String

    public init(path: String, name: String, size: Int, mtimeMs: Double, embedText: String) {
        self.path = path
        self.name = name
        self.size = max(0, size)
        self.mtimeMs = mtimeMs
        self.embedText = embedText
    }

    /// Guaranteed Obsidian embed syntax (`![[filename]]` fallback if server omits `embedText`).
    public var effectiveEmbedText: String {
        let trimmed = embedText.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "![[\(name)]]" : trimmed
    }
}

/// Strictly memory-only notice shown when SSE reports a remote edit to the open note
/// while Quick Editor holds unsaved edits (never clobbers dirty drafts).
public struct NativeRemoteNoteUpdateNotice: Equatable, Sendable {
    public let vaultID: String
    public let hostID: String?
    public let path: String
    public let version: String
    public let actorLabel: String
    public let changedAt: Int64
    public var serverContent: String?

    public init(
        vaultID: String,
        hostID: String?,
        path: String,
        version: String,
        actorLabel: String,
        changedAt: Int64,
        serverContent: String? = nil
    ) {
        self.vaultID = vaultID
        self.hostID = hostID
        self.path = path
        self.version = version
        self.actorLabel = actorLabel
        self.changedAt = changedAt
        self.serverContent = serverContent
    }
}

public enum NativeVaultSSEState: Equatable, Sendable {
    case disconnected
    case connecting
    case connected
    case reconnecting(attempt: Int)
}

/// Vault-scoped live events emitted by `GET [/h/<hostId>]/api/notes/vaults/:id/events`.
public enum NativeVaultEvent: Equatable, Sendable {
    case connected(vaultID: String)
    case fileChanged(
        vaultID: String,
        path: String,
        version: String,
        size: Int,
        mtimeMs: Double,
        actor: String,
        actorLabel: String,
        changedAt: Int64,
        created: Bool
    )
    case fileDeleted(
        vaultID: String,
        path: String,
        actor: String,
        actorLabel: String,
        changedAt: Int64
    )
    case fileRenamed(
        vaultID: String,
        fromPath: String,
        toPath: String,
        version: String,
        size: Int,
        mtimeMs: Double,
        actor: String,
        actorLabel: String,
        changedAt: Int64
    )
    case treeChanged(vaultID: String, changedAt: Int64)
    case vaultResync(vaultID: String, changedAt: Int64, reason: String)
    case annotationsChanged(vaultID: String, path: String, version: String?, changedAt: Int64)
    case watcherStatus(vaultID: String)
    case syncStatus(vaultID: String, status: NativeVaultSyncStatus?)
    case other(type: String, vaultID: String?)
}

// MARK: - Pure Vault SSE Frame Parser

/// Pure Foundation SSE parser decoding `GET /api/notes/vaults/:id/events` frames
/// (`data: <json>\n\n`, `: ping\n\n` heartbeats, CRLF endings, multi-line `data:`).
/// Malformed JSON frames are safely skipped without aborting the stream.
public struct NativeVaultSSEParser: Sendable {
    private var dataLines: [String] = []

    public init() {}

    public mutating func feedLine(_ rawLine: String) -> NativeVaultEvent? {
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
        if line.isEmpty {
            return flush()
        }
        if line.hasPrefix(":") {
            // Heartbeat comment (`: ping`).
            return nil
        }
        if line.hasPrefix("data:") {
            var value = String(line.dropFirst(5))
            if value.hasPrefix(" ") {
                value.removeFirst()
            }
            dataLines.append(value)
        }
        return nil
    }

    public mutating func flush() -> NativeVaultEvent? {
        guard !dataLines.isEmpty else { return nil }
        let payload = dataLines.joined(separator: "\n")
        dataLines.removeAll(keepingCapacity: true)
        return Self.decodeEvent(from: payload)
    }

    public static func decodeEvent(from jsonString: String) -> NativeVaultEvent? {
        guard let data = jsonString.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else {
            return nil
        }
        let vaultID = obj["vaultId"] as? String ?? ""
        switch type {
        case "connected":
            return .connected(vaultID: vaultID)

        case "file_changed":
            guard let rawPath = obj["path"] as? String,
                  let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPath) else {
                return nil
            }
            return .fileChanged(
                vaultID: vaultID,
                path: cleanPath,
                version: obj["version"] as? String ?? "",
                size: intValue(obj["size"]) ?? 0,
                mtimeMs: doubleValue(obj["mtimeMs"]) ?? 0,
                actor: obj["actor"] as? String ?? "external",
                actorLabel: obj["actorLabel"] as? String ?? (obj["actor"] as? String ?? "another client"),
                changedAt: int64Value(obj["changedAt"]) ?? 0,
                created: (obj["created"] as? Bool) ?? false
            )

        case "file_deleted":
            guard let rawPath = obj["path"] as? String,
                  let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPath) else {
                return nil
            }
            return .fileDeleted(
                vaultID: vaultID,
                path: cleanPath,
                actor: obj["actor"] as? String ?? "external",
                actorLabel: obj["actorLabel"] as? String ?? (obj["actor"] as? String ?? "another client"),
                changedAt: int64Value(obj["changedAt"]) ?? 0
            )

        case "file_renamed":
            guard let rawFrom = obj["fromPath"] as? String,
                  let rawTo = obj["toPath"] as? String,
                  let cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(rawFrom),
                  let cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(rawTo) else {
                return nil
            }
            return .fileRenamed(
                vaultID: vaultID,
                fromPath: cleanFrom,
                toPath: cleanTo,
                version: obj["version"] as? String ?? "",
                size: intValue(obj["size"]) ?? 0,
                mtimeMs: doubleValue(obj["mtimeMs"]) ?? 0,
                actor: obj["actor"] as? String ?? "external",
                actorLabel: obj["actorLabel"] as? String ?? (obj["actor"] as? String ?? "another client"),
                changedAt: int64Value(obj["changedAt"]) ?? 0
            )

        case "tree_changed":
            return .treeChanged(vaultID: vaultID, changedAt: int64Value(obj["changedAt"]) ?? 0)

        case "vault_resync":
            return .vaultResync(
                vaultID: vaultID,
                changedAt: int64Value(obj["changedAt"]) ?? 0,
                reason: obj["reason"] as? String ?? ""
            )

        case "annotations_changed":
            guard let rawPath = obj["path"] as? String,
                  let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPath) else {
                return nil
            }
            return .annotationsChanged(
                vaultID: vaultID,
                path: cleanPath,
                version: obj["version"] as? String,
                changedAt: int64Value(obj["changedAt"]) ?? 0
            )

        case "watcher_status":
            return .watcherStatus(vaultID: vaultID)

        case "sync_status":
            let parsedStatus = NativeVaultSyncStatusDTO.decode(from: obj["status"])
            return .syncStatus(vaultID: vaultID, status: parsedStatus)

        default:
            return .other(type: type, vaultID: vaultID.isEmpty ? nil : vaultID)
        }
    }

    private static func intValue(_ raw: Any?) -> Int? {
        if let n = raw as? Int { return n }
        if let n = raw as? NSNumber { return n.intValue }
        return nil
    }

    private static func int64Value(_ raw: Any?) -> Int64? {
        if let n = raw as? Int64 { return n }
        if let n = raw as? Int { return Int64(n) }
        if let n = raw as? NSNumber { return n.int64Value }
        return nil
    }

    private static func doubleValue(_ raw: Any?) -> Double? {
        if let d = raw as? Double { return d }
        if let n = raw as? NSNumber { return n.doubleValue }
        return nil
    }
}

/// Thread-safe box wrapping `NativeVaultSSEParser` for `@Sendable` `onLine` closures.
private final class LockedVaultSSEParserBox: @unchecked Sendable {
    private let lock = NSLock()
    private var parser = NativeVaultSSEParser()

    func feedLine(_ line: String) -> NativeVaultEvent? {
        lock.lock()
        defer { lock.unlock() }
        return parser.feedLine(line)
    }

    func flush() -> NativeVaultEvent? {
        lock.lock()
        defer { lock.unlock() }
        return parser.flush()
    }
}

// MARK: - Filtered Tree Builder Helpers

public extension NativeVaultTreeBuilder {
    /// Returns nodes matching a browser filter (`all` hierarchical tree, or flat sorted
    /// file nodes for virtual `starred` / `pinned` filters).
    static func filteredNodes(
        entries: [NativeVaultTreeEntry],
        treeNodes: [NativeVaultTreeNode],
        filter: NativeVaultTreeFilter
    ) -> [NativeVaultTreeNode] {
        switch filter {
        case .all:
            return treeNodes
        case .starred:
            return entries
                .filter { !$0.isDir && $0.starred && !NativeNotesPathPolicy.isForbiddenSystemPath($0.path) }
                .sorted(by: compareFilteredEntries)
                .map { NativeVaultTreeNode(path: $0.path, name: $0.name, isDir: false, entry: $0) }
        case .pinned:
            return entries
                .filter { !$0.isDir && $0.pinned && !NativeNotesPathPolicy.isForbiddenSystemPath($0.path) }
                .sorted(by: compareFilteredEntries)
                .map { NativeVaultTreeNode(path: $0.path, name: $0.name, isDir: false, entry: $0) }
        }
    }

    private static func compareFilteredEntries(_ lhs: NativeVaultTreeEntry, _ rhs: NativeVaultTreeEntry) -> Bool {
        if lhs.pinned != rhs.pinned {
            return lhs.pinned
        }
        let cmp = lhs.name.localizedCaseInsensitiveCompare(rhs.name)
        if cmp != .orderedSame {
            return cmp == .orderedAscending
        }
        return lhs.path < rhs.path
    }
}

// MARK: - Authenticated Request Builders (CRUD, Pin/Star, Trash, Uploads, Vault SSE)

public extension NativeNotesRequestBuilder {
    static func createNoteRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        path: String,
        content: String = "",
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath),
              content.utf8.count <= NativeNoteEditorRequestBuilder.maxEditableNoteBytes else {
            return nil
        }
        struct CreateNoteBody: Encodable {
            let path: String
            let content: String
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeLifecycleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/note",
            method: "POST",
            body: CreateNoteBody(path: cleanPath, content: content),
            cookieHeader: cookieHeader
        )
    }

    static func createFolderRequest(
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
        struct MkdirBody: Encodable {
            let path: String
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeLifecycleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/doc-workspaces/\(encVault)/files/mkdir",
            method: "POST",
            body: MkdirBody(path: cleanPath),
            cookieHeader: cookieHeader
        )
    }

    static func previewRenameRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        fromPath: String,
        toPath: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath),
              let cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath),
              cleanFrom != cleanTo else {
            return nil
        }
        struct RenamePreviewBody: Encodable {
            let fromPath: String
            let toPath: String
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeLifecycleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/rename/preview",
            method: "POST",
            body: RenamePreviewBody(fromPath: cleanFrom, toPath: cleanTo),
            cookieHeader: cookieHeader
        )
    }

    static func executeRenameRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        fromPath: String,
        toPath: String,
        updateLinks: Bool = true,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath),
              let cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath),
              cleanFrom != cleanTo else {
            return nil
        }
        struct RenameBody: Encodable {
            let fromPath: String
            let toPath: String
            let updateLinks: Bool
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeLifecycleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/rename",
            method: "POST",
            body: RenameBody(fromPath: cleanFrom, toPath: cleanTo, updateLinks: updateLinks),
            cookieHeader: cookieHeader,
            timeout: 30
        )
    }

    static func undoVaultChangeRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        changeId: String,
        confirmConflicts: Bool = false,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              OfflineNoteRequestValidator.isValidOpaqueID(changeId) else {
            return nil
        }
        struct UndoBody: Encodable {
            let confirmConflicts: Bool
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let encChange = AttentionInboxRequestBuilder.encodeSegment(changeId)
        return makeLifecycleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/changes/\(encChange)/undo",
            method: "POST",
            body: UndoBody(confirmConflicts: confirmConflicts),
            cookieHeader: cookieHeader,
            timeout: 30
        )
    }

    static func deleteFileRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        path: String,
        baseVersion: String? = nil,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        var query = "path=\(encPath)"
        if let baseVersion, !baseVersion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            query += "&baseVersion=\(AttentionInboxRequestBuilder.encodeQueryValue(baseVersion))"
        }
        return makeLifecycleSimpleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/doc-workspaces/\(encVault)/files?\(query)",
            method: "DELETE",
            cookieHeader: cookieHeader
        )
    }

    static func listTrashRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeLifecycleSimpleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/doc-workspaces/\(encVault)/trash",
            method: "GET",
            cookieHeader: cookieHeader
        )
    }

    static func restoreTrashRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        versionId: String,
        path: String? = nil,
        overwrite: Bool = false,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              OfflineNoteRequestValidator.isValidOpaqueID(versionId) else {
            return nil
        }
        let cleanPath: String?
        if let path, !path.isEmpty {
            guard let normalized = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else { return nil }
            cleanPath = normalized
        } else {
            cleanPath = nil
        }
        struct RestoreBody: Encodable {
            let versionId: String
            let path: String?
            let overwrite: Bool
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeLifecycleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/doc-workspaces/\(encVault)/trash/restore",
            method: "POST",
            body: RestoreBody(versionId: versionId, path: cleanPath, overwrite: overwrite),
            cookieHeader: cookieHeader
        )
    }

    static func purgeTrashItemRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        versionId: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              OfflineNoteRequestValidator.isValidOpaqueID(versionId) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let encVer = AttentionInboxRequestBuilder.encodeSegment(versionId)
        return makeLifecycleSimpleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/doc-workspaces/\(encVault)/trash/\(encVer)",
            method: "DELETE",
            cookieHeader: cookieHeader
        )
    }

    static func emptyTrashRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeLifecycleSimpleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/doc-workspaces/\(encVault)/trash",
            method: "DELETE",
            cookieHeader: cookieHeader
        )
    }

    static func setNotePinRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        path: String,
        pinned: Bool,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            return nil
        }
        struct PinBody: Encodable {
            let path: String
            let pinned: Bool
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeLifecycleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/pin",
            method: "POST",
            body: PinBody(path: cleanPath, pinned: pinned),
            cookieHeader: cookieHeader
        )
    }

    static func setNoteStarRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        path: String,
        starred: Bool,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            return nil
        }
        struct StarBody: Encodable {
            let path: String
            let starred: Bool
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeLifecycleRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/star",
            method: "POST",
            body: StarBody(path: cleanPath, starred: starred),
            cookieHeader: cookieHeader
        )
    }

    static func uploadAttachmentRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        fileName: String,
        mimeType: String?,
        notePath: String? = nil,
        data: Data,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              !data.isEmpty,
              data.count <= NativeNotesPathPolicy.maxAttachmentUploadBytes,
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let safeName = NativeNotesPathPolicy.sanitizeAttachmentFileName(fileName)
        guard safeName.count <= NativeNotesPathPolicy.maxAttachmentNameChars else { return nil }

        let safeNotePath: String?
        if let notePath, !notePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            guard let clean = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) else { return nil }
            safeNotePath = clean
        } else {
            safeNotePath = nil
        }

        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        var query = "name=\(AttentionInboxRequestBuilder.encodeQueryValue(safeName))"
        if let safeNotePath {
            query += "&notePath=\(AttentionInboxRequestBuilder.encodeQueryValue(safeNotePath))"
        }
        guard let url = URL(string: "\(normalized)\(prefix)/api/notes/vaults/\(encVault)/attachments?\(query)") else {
            return nil
        }

        let contentType = (mimeType?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? mimeType!.trimmingCharacters(in: .whitespacesAndNewlines)
            : "application/octet-stream"

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = data
        return req
    }

    static func vaultEventsRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        guard let url = URL(string: "\(normalized)\(prefix)/api/notes/vaults/\(encVault)/events") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 90)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    private static func makeLifecycleSimpleRequest(
        baseURLString: String,
        path: String,
        method: String,
        cookieHeader: String,
        timeout: TimeInterval = 20
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = method
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    private static func makeLifecycleRequest<T: Encodable>(
        baseURLString: String,
        path: String,
        method: String,
        body: T,
        cookieHeader: String,
        timeout: TimeInterval = 20
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)"),
              let encoded = try? JSONEncoder().encode(body) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = method
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }
}

// MARK: - Default Service Extensions (Preserves Existing Unit Test Stubs)

public extension NativeNotesService {
    func createNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        content: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func createFolder(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        hostID: String?
    ) async throws -> String {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func previewRename(
        profile: ServerProfile,
        vaultID: String,
        fromPath: String,
        toPath: String,
        hostID: String?
    ) async throws -> NativeRenamePreview {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func executeRename(
        profile: ServerProfile,
        vaultID: String,
        fromPath: String,
        toPath: String,
        updateLinks: Bool,
        hostID: String?
    ) async throws -> NativeRenameResult {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func undoVaultChange(
        profile: ServerProfile,
        vaultID: String,
        changeId: String,
        confirmConflicts: Bool,
        hostID: String?
    ) async throws -> NativeUndoChangeResult {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func deleteEntry(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        baseVersion: String?,
        hostID: String?
    ) async throws -> String {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func listTrash(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> [NativeTrashEntry] {
        []
    }

    func restoreTrash(
        profile: ServerProfile,
        vaultID: String,
        versionId: String,
        path: String?,
        overwrite: Bool,
        hostID: String?
    ) async throws -> NativeTrashRestoreResult {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func purgeTrashItem(
        profile: ServerProfile,
        vaultID: String,
        versionId: String,
        hostID: String?
    ) async throws -> NativeTrashPurgeResult {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func emptyTrash(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> NativeTrashPurgeResult {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func setNotePin(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        pinned: Bool,
        hostID: String?
    ) async throws -> Bool {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func setNoteStar(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        starred: Bool,
        hostID: String?
    ) async throws -> Bool {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func uploadAttachment(
        profile: ServerProfile,
        vaultID: String,
        fileName: String,
        mimeType: String?,
        notePath: String?,
        data: Data,
        hostID: String?
    ) async throws -> NativeNoteAttachmentUploadResult {
        throw NativeNotesError.serverError(statusCode: 501, message: "Not implemented.")
    }

    func subscribeVaultEvents(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeVaultEvent) -> Void
    ) async throws {
        // No-op default for legacy stubs that do not test SSE.
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(60))
        }
    }
}

// MARK: - Private Wire DTOs

private struct CreateNoteDocumentDTO: Decodable {
    let path: String
    let name: String?
    let content: String
    let version: String
    let size: Int?
    let mtimeMs: Double?
    let lastActor: String?
    let lastUpdatedAt: Int64?
}

private struct MkdirResponseDTO: Decodable {
    let ok: Bool
    let path: String
}

private struct RenameLinkSampleDTO: Decodable {
    let line: Int
    let before: String
    let after: String
}

private struct RenameAffectedNoteDTO: Decodable {
    let path: String
    let linkCount: Int
    let samples: [RenameLinkSampleDTO]?
}

private struct RenamePreviewResponseDTO: Decodable {
    let fromPath: String
    let toPath: String
    let isDir: Bool
    let movedFileCount: Int
    let affectedNoteCount: Int
    let totalLinkUpdates: Int
    let linkStyle: String?
    let affectedNotes: [RenameAffectedNoteDTO]?
}

private struct RenameExecuteResponseDTO: Decodable {
    let ok: Bool
    let changeId: String
    let fromPath: String
    let toPath: String
    let isDir: Bool
    let movedFileCount: Int
    let updatedNotePaths: [String]?
    let totalLinkUpdates: Int?
    let linkStyle: String?
    let commitSha: String?
}

private struct UndoConflictDTO: Decodable {
    let relPath: String
    let currentActor: String?
    let changedAt: Int64?
    let reason: String?
}

private struct UndoChangeResponseDTO: Decodable {
    let ok: Bool
    let changeId: String
    let restoredPaths: [String]?
    let skippedConflicts: [UndoConflictDTO]?
    let commitSha: String?
}

private struct DeleteFileResponseDTO: Decodable {
    let ok: Bool
    let path: String
}

private struct TrashEntryDTO: Decodable {
    let relPath: String
    let name: String?
    let size: Int?
    let deletedAt: Int64?
    let actor: String?
    let chatId: String?
    let chatTitle: String?
    let versionId: String
    let sha256: String?
    let summary: String?
}

private struct TrashListResponseDTO: Decodable {
    let entries: [TrashEntryDTO]
}

private struct TrashRestoreVersionDTO: Decodable {
    let id: String?
}

private struct TrashRestoreResponseDTO: Decodable {
    let ok: Bool
    let relPath: String
    let version: TrashRestoreVersionDTO?
}

private struct TrashPurgeResponseDTO: Decodable {
    let ok: Bool
    let deletedFiles: Int?
    let deletedVersions: Int?
    let freedBlobs: Int?
}

private struct SetPinResponseDTO: Decodable {
    let ok: Bool
    let path: String
    let pinned: Bool
}

private struct SetStarResponseDTO: Decodable {
    let ok: Bool
    let path: String
    let starred: Bool
}

private struct AttachmentUploadResponseDTO: Decodable {
    let path: String
    let name: String
    let size: Int?
    let mtimeMs: Double?
    let embedText: String?
}

// MARK: - Concrete Authenticated NativeNotesClient Methods

public extension NativeNotesClient {
    func createNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        content: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.createNoteRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            path: cleanPath,
            content: content,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(CreateNoteDocumentDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode created note.")
        }
        return NativeNoteDocument(
            vaultID: vaultID,
            vaultName: vaultName,
            hostID: hostID,
            path: dto.path,
            name: dto.name ?? NativeNotesPathPolicy.baseName(of: dto.path),
            content: dto.content,
            version: dto.version,
            size: dto.size ?? dto.content.utf8.count,
            mtimeMs: dto.mtimeMs ?? Date().timeIntervalSince1970 * 1000,
            lastActor: dto.lastActor,
            lastUpdatedAt: dto.lastUpdatedAt,
            isOfflineFallback: false,
            truncated: false
        )
    }

    func createFolder(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        hostID: String?
    ) async throws -> String {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.createFolderRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            path: cleanPath,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(MkdirResponseDTO.self, from: data), dto.ok else {
            throw NativeNotesError.decodingError("Could not decode created folder response.")
        }
        return dto.path
    }

    func previewRename(
        profile: ServerProfile,
        vaultID: String,
        fromPath: String,
        toPath: String,
        hostID: String?
    ) async throws -> NativeRenamePreview {
        guard let cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath) else {
            throw NativeNotesError.forbiddenPath(fromPath)
        }
        guard let cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath) else {
            throw NativeNotesError.forbiddenPath(toPath)
        }
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.previewRenameRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            fromPath: cleanFrom,
            toPath: cleanTo,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(toPath)
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(RenamePreviewResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode rename preview.")
        }
        return NativeRenamePreview(
            fromPath: dto.fromPath,
            toPath: dto.toPath,
            isDir: dto.isDir,
            movedFileCount: dto.movedFileCount,
            affectedNoteCount: dto.affectedNoteCount,
            totalLinkUpdates: dto.totalLinkUpdates,
            linkStyle: dto.linkStyle ?? "wikilink",
            affectedNotes: (dto.affectedNotes ?? []).map { note in
                NativeRenameAffectedNote(
                    path: note.path,
                    linkCount: note.linkCount,
                    samples: (note.samples ?? []).map {
                        NativeRenameLinkSample(line: $0.line, before: $0.before, after: $0.after)
                    }
                )
            }
        )
    }

    func executeRename(
        profile: ServerProfile,
        vaultID: String,
        fromPath: String,
        toPath: String,
        updateLinks: Bool,
        hostID: String?
    ) async throws -> NativeRenameResult {
        guard let cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath) else {
            throw NativeNotesError.forbiddenPath(fromPath)
        }
        guard let cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath) else {
            throw NativeNotesError.forbiddenPath(toPath)
        }
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.executeRenameRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            fromPath: cleanFrom,
            toPath: cleanTo,
            updateLinks: updateLinks,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(toPath)
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(RenameExecuteResponseDTO.self, from: data), dto.ok else {
            throw NativeNotesError.decodingError("Could not decode rename result.")
        }
        return NativeRenameResult(
            changeId: dto.changeId,
            fromPath: dto.fromPath,
            toPath: dto.toPath,
            isDir: dto.isDir,
            movedFileCount: dto.movedFileCount,
            updatedNotePaths: dto.updatedNotePaths ?? [],
            totalLinkUpdates: dto.totalLinkUpdates ?? 0,
            linkStyle: dto.linkStyle ?? "wikilink",
            commitSha: dto.commitSha
        )
    }

    func undoVaultChange(
        profile: ServerProfile,
        vaultID: String,
        changeId: String,
        confirmConflicts: Bool,
        hostID: String?
    ) async throws -> NativeUndoChangeResult {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.undoVaultChangeRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            changeId: changeId,
            confirmConflicts: confirmConflicts,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(UndoChangeResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode undo result.")
        }
        return NativeUndoChangeResult(
            ok: dto.ok,
            changeId: dto.changeId,
            restoredPaths: dto.restoredPaths ?? [],
            skippedConflicts: (dto.skippedConflicts ?? []).map {
                NativeUndoConflict(
                    relPath: $0.relPath,
                    currentActor: $0.currentActor ?? "another client",
                    changedAt: $0.changedAt ?? 0,
                    reason: $0.reason ?? "Modified after rename."
                )
            },
            commitSha: dto.commitSha
        )
    }

    func deleteEntry(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        baseVersion: String?,
        hostID: String?
    ) async throws -> String {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.deleteFileRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            path: cleanPath,
            baseVersion: baseVersion,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(DeleteFileResponseDTO.self, from: data), dto.ok else {
            throw NativeNotesError.decodingError("Could not decode delete response.")
        }
        return dto.path
    }

    func listTrash(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> [NativeTrashEntry] {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.listTrashRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(TrashListResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode trash list.")
        }
        return dto.entries.compactMap { item in
            guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(item.relPath) else {
                return nil
            }
            return NativeTrashEntry(
                versionId: item.versionId,
                relPath: cleanPath,
                name: item.name ?? NativeNotesPathPolicy.baseName(of: cleanPath),
                size: item.size ?? 0,
                deletedAt: item.deletedAt ?? 0,
                actor: item.actor ?? "user",
                chatId: item.chatId,
                chatTitle: item.chatTitle,
                sha256: item.sha256 ?? "",
                summary: item.summary ?? ""
            )
        }
    }

    func restoreTrash(
        profile: ServerProfile,
        vaultID: String,
        versionId: String,
        path: String?,
        overwrite: Bool,
        hostID: String?
    ) async throws -> NativeTrashRestoreResult {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.restoreTrashRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            versionId: versionId,
            path: path,
            overwrite: overwrite,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(TrashRestoreResponseDTO.self, from: data), dto.ok else {
            throw NativeNotesError.decodingError("Could not decode trash restore response.")
        }
        return NativeTrashRestoreResult(ok: dto.ok, relPath: dto.relPath, versionId: dto.version?.id)
    }

    func purgeTrashItem(
        profile: ServerProfile,
        vaultID: String,
        versionId: String,
        hostID: String?
    ) async throws -> NativeTrashPurgeResult {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.purgeTrashItemRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            versionId: versionId,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(TrashPurgeResponseDTO.self, from: data), dto.ok else {
            throw NativeNotesError.decodingError("Could not decode trash purge response.")
        }
        return NativeTrashPurgeResult(
            ok: dto.ok,
            deletedFiles: dto.deletedFiles ?? 0,
            deletedVersions: dto.deletedVersions ?? 0,
            freedBlobs: dto.freedBlobs ?? 0
        )
    }

    func emptyTrash(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> NativeTrashPurgeResult {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.emptyTrashRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(TrashPurgeResponseDTO.self, from: data), dto.ok else {
            throw NativeNotesError.decodingError("Could not decode empty-trash response.")
        }
        return NativeTrashPurgeResult(
            ok: dto.ok,
            deletedFiles: dto.deletedFiles ?? 0,
            deletedVersions: dto.deletedVersions ?? 0,
            freedBlobs: dto.freedBlobs ?? 0
        )
    }

    func setNotePin(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        pinned: Bool,
        hostID: String?
    ) async throws -> Bool {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.setNotePinRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            path: cleanPath,
            pinned: pinned,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(SetPinResponseDTO.self, from: data), dto.ok else {
            throw NativeNotesError.decodingError("Could not decode pin response.")
        }
        return dto.pinned
    }

    func setNoteStar(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        starred: Bool,
        hostID: String?
    ) async throws -> Bool {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.setNoteStarRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            path: cleanPath,
            starred: starred,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(SetStarResponseDTO.self, from: data), dto.ok else {
            throw NativeNotesError.decodingError("Could not decode star response.")
        }
        return dto.starred
    }

    func uploadAttachment(
        profile: ServerProfile,
        vaultID: String,
        fileName: String,
        mimeType: String?,
        notePath: String?,
        data: Data,
        hostID: String?
    ) async throws -> NativeNoteAttachmentUploadResult {
        guard !data.isEmpty else {
            throw NativeNotesError.serverError(statusCode: 400, message: "Selected file is empty.")
        }
        guard data.count <= NativeNotesPathPolicy.maxAttachmentUploadBytes else {
            throw NativeNotesError.serverError(
                statusCode: 413,
                message: "Attachment exceeds the 20 MB upload limit."
            )
        }
        if let notePath, !notePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) == nil {
            throw NativeNotesError.forbiddenPath(notePath)
        }
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.uploadAttachmentRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            fileName: fileName,
            mimeType: mimeType,
            notePath: notePath,
            data: data,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.serverError(statusCode: 400, message: "Invalid attachment upload request.")
        }
        let (respData, http) = try await performUploadInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: respData)
        guard let dto = try? JSONDecoder().decode(AttachmentUploadResponseDTO.self, from: respData) else {
            throw NativeNotesError.decodingError("Could not decode attachment upload response.")
        }
        return NativeNoteAttachmentUploadResult(
            path: dto.path,
            name: dto.name,
            size: dto.size ?? data.count,
            mtimeMs: dto.mtimeMs ?? Date().timeIntervalSince1970 * 1000,
            embedText: dto.embedText ?? "![[\(dto.name)]]"
        )
    }

    func subscribeVaultEvents(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?,
        onEvent: @escaping @Sendable (NativeVaultEvent) -> Void
    ) async throws {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesRequestBuilder.vaultEventsRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let parserBox = LockedVaultSSEParserBox()
        let http: HTTPURLResponse
        do {
            http = try await streamSSEInternal(
                req,
                originGuard: originGuard,
                maxBytes: 16 * 1024 * 1024,
                onLine: { line in
                    if Task.isCancelled { return false }
                    if let event = parserBox.feedLine(line) {
                        onEvent(event)
                    }
                    return !Task.isCancelled
                }
            )
        } catch is CancellationError {
            return
        }
        if let trailing = parserBox.flush() {
            onEvent(trailing)
        }
        if http.statusCode == 401 || http.statusCode == 403 {
            throw NativeNotesError.unauthorized
        }
        if http.statusCode == 404 {
            throw NativeNotesError.serverError(statusCode: 404, message: "Vault not found.")
        }
        guard (200...299).contains(http.statusCode) else {
            throw NativeNotesError.serverError(statusCode: http.statusCode, message: "SSE stream closed (HTTP \(http.statusCode)).")
        }
    }
}

// MARK: - NativeNotesBrowserStore CRUD, Pin/Star, Trash, Upload & SSE Live Reload

public extension NativeNotesBrowserStore {
    var starredCount: Int {
        guard !isLocked else { return 0 }
        return entries.reduce(0) { $0 + ((!$1.isDir && $1.starred) ? 1 : 0) }
    }

    var pinnedCount: Int {
        guard !isLocked else { return 0 }
        return entries.reduce(0) { $0 + ((!$1.isDir && $1.pinned) ? 1 : 0) }
    }

    var filteredTreeNodes: [NativeVaultTreeNode] {
        guard !isLocked else { return [] }
        return NativeVaultTreeBuilder.filteredNodes(
            entries: entries,
            treeNodes: treeNodes,
            filter: treeFilter
        )
    }

    func setTreeFilter(_ filter: NativeVaultTreeFilter) {
        guard !isLocked else { return }
        treeFilter = filter
    }

    func dismissUndoToast() {
        undoToast = nil
    }

    func dismissRemoteUpdateNotice() {
        remoteUpdateNotice = nil
    }

    /// Closes the currently open note without clearing the vault tree or SSE connection.
    func closeActiveDocument() {
        activeDocument = nil
        activeHeadingAnchor = nil
        remoteUpdateNotice = nil
    }

    // MARK: - Create Note & Create Folder

    @discardableResult
    func createNote(
        profile: ServerProfile?,
        rawPath: String,
        parentFolder: String? = nil,
        content: String = "",
        treePreferences: NativeNotesTreePreferences? = nil,
        openAfterCreate: Bool = true
    ) async -> NativeNoteDocument? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            errorMessage = NativeNotesError.appLocked.errorDescription
            return nil
        }
        guard let cleanPath = NativeNotesPathPolicy.normalizeNewNotePath(rawPath, parentFolder: parentFolder) else {
            errorMessage = NativeNotesError.forbiddenPath(rawPath).errorDescription
            return nil
        }

        let startGen = stateGeneration
        isMutatingVault = true
        errorMessage = nil
        defer { isMutatingVault = false }

        do {
            let doc = try await service.createNote(
                profile: profile,
                vaultID: vault.vaultID,
                vaultName: vault.name,
                path: cleanPath,
                content: content,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            await refreshTreeSilently(profile: profile)
            guard !isLocked, stateGeneration == startGen else { return nil }
            if openAfterCreate {
                activeDocument = doc
                remoteUpdateNotice = nil
                isOfflineMode = false
                persistToOptInCacheIfEnabledInternal(doc, profile: profile)
                treePreferences?.setLastOpenedNotePath(
                    doc.path,
                    serverID: profile.id,
                    hostID: vault.hostID,
                    vaultID: vault.vaultID,
                    isLocked: isLocked
                )
            }
            statusBannerMessage = "Created \(doc.name)."
            return doc
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func createFolder(
        profile: ServerProfile?,
        rawPath: String,
        parentFolder: String? = nil,
        treePreferences: NativeNotesTreePreferences? = nil
    ) async -> String? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            errorMessage = NativeNotesError.appLocked.errorDescription
            return nil
        }
        guard let cleanPath = NativeNotesPathPolicy.normalizeNewFolderPath(rawPath, parentFolder: parentFolder) else {
            errorMessage = NativeNotesError.forbiddenPath(rawPath).errorDescription
            return nil
        }

        let startGen = stateGeneration
        isMutatingVault = true
        errorMessage = nil
        defer { isMutatingVault = false }

        do {
            let createdPath = try await service.createFolder(
                profile: profile,
                vaultID: vault.vaultID,
                path: cleanPath,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            if let treePreferences {
                var expanded = treePreferences.load(
                    serverID: profile.id,
                    hostID: vault.hostID,
                    vaultID: vault.vaultID,
                    isLocked: isLocked
                ).expandedFolderPaths
                expanded.formUnion(NativeNotesTreePathHelper.ancestorFolders(of: createdPath))
                expanded.insert(createdPath)
                treePreferences.setExpandedFolderPaths(
                    expanded,
                    serverID: profile.id,
                    hostID: vault.hostID,
                    vaultID: vault.vaultID,
                    isLocked: isLocked
                )
            }
            await refreshTreeSilently(profile: profile)
            guard !isLocked, stateGeneration == startGen else { return nil }
            statusBannerMessage = "Created folder \(createdPath)."
            return createdPath
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // MARK: - Rename / Move with Wikilink-Rewrite Preview & 1-Tap Undo

    func previewRename(
        profile: ServerProfile?,
        fromPath: String,
        toPath: String
    ) async -> NativeRenamePreview? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            errorMessage = NativeNotesError.appLocked.errorDescription
            return nil
        }
        guard let cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath),
              let cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath),
              cleanFrom != cleanTo else {
            errorMessage = NativeNotesError.forbiddenPath(toPath).errorDescription
            return nil
        }
        let startGen = stateGeneration
        errorMessage = nil
        do {
            let preview = try await service.previewRename(
                profile: profile,
                vaultID: vault.vaultID,
                fromPath: cleanFrom,
                toPath: cleanTo,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            return preview
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func executeRename(
        profile: ServerProfile?,
        fromPath: String,
        toPath: String,
        updateLinks: Bool = true,
        treePreferences: NativeNotesTreePreferences? = nil
    ) async -> NativeRenameResult? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            errorMessage = NativeNotesError.appLocked.errorDescription
            return nil
        }
        guard let cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath),
              let cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath),
              cleanFrom != cleanTo else {
            errorMessage = NativeNotesError.forbiddenPath(toPath).errorDescription
            return nil
        }

        let startGen = stateGeneration
        isMutatingVault = true
        errorMessage = nil
        defer { isMutatingVault = false }

        do {
            let result = try await service.executeRename(
                profile: profile,
                vaultID: vault.vaultID,
                fromPath: cleanFrom,
                toPath: cleanTo,
                updateLinks: updateLinks,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }

            treePreferences?.remapPathsForRename(
                fromPath: result.fromPath,
                toPath: result.toPath,
                serverID: profile.id,
                hostID: vault.hostID,
                vaultID: vault.vaultID,
                isLocked: isLocked
            )
            remapInMemoryPathsAfterRename(fromPath: result.fromPath, toPath: result.toPath)
            onRemotePathRenamed?(vault.vaultID, vault.hostID, result.fromPath, result.toPath)

            await refreshTreeSilently(profile: profile)
            guard !isLocked, stateGeneration == startGen else { return nil }

            if let activePath = activeDocument?.path,
               NativeNotesTreePathHelper.isPathEqualOrDescendant(activePath, of: result.toPath) {
                await reloadActiveNotePreservingScroll(profile: profile, path: activePath)
            }

            let linkSuffix = result.totalLinkUpdates > 0
                ? " (\(result.totalLinkUpdates) link\(result.totalLinkUpdates == 1 ? "" : "s") updated)"
                : ""
            let toastSummary = "Moved to \(result.toPath)\(linkSuffix)"
            undoToast = NativeVaultUndoToast(
                changeId: result.changeId,
                vaultID: vault.vaultID,
                hostID: vault.hostID,
                fromPath: result.fromPath,
                toPath: result.toPath,
                isDir: result.isDir,
                movedFileCount: result.movedFileCount,
                totalLinkUpdates: result.totalLinkUpdates,
                summary: toastSummary
            )
            statusBannerMessage = toastSummary
            return result
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func undoLastChange(
        profile: ServerProfile?,
        confirmConflicts: Bool = false,
        treePreferences: NativeNotesTreePreferences? = nil
    ) async -> NativeUndoChangeResult? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault,
              let toast = undoToast,
              toast.vaultID == vault.vaultID,
              toast.hostID == vault.hostID else {
            return nil
        }

        let startGen = stateGeneration
        isMutatingVault = true
        errorMessage = nil
        defer { isMutatingVault = false }

        do {
            let result = try await service.undoVaultChange(
                profile: profile,
                vaultID: vault.vaultID,
                changeId: toast.changeId,
                confirmConflicts: confirmConflicts,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }

            if result.ok {
                treePreferences?.remapPathsForRename(
                    fromPath: toast.toPath,
                    toPath: toast.fromPath,
                    serverID: profile.id,
                    hostID: vault.hostID,
                    vaultID: vault.vaultID,
                    isLocked: isLocked
                )
                remapInMemoryPathsAfterRename(fromPath: toast.toPath, toPath: toast.fromPath)
                onRemotePathRenamed?(vault.vaultID, vault.hostID, toast.toPath, toast.fromPath)
                undoToast = nil
                await refreshTreeSilently(profile: profile)
                guard !isLocked, stateGeneration == startGen else { return nil }
                if let activePath = activeDocument?.path {
                    await reloadActiveNotePreservingScroll(profile: profile, path: activePath)
                }
                statusBannerMessage = "Undid rename — restored \(toast.fromPath)."
            } else if !result.skippedConflicts.isEmpty {
                errorMessage = "Undo skipped \(result.skippedConflicts.count) file(s) modified after rename."
            }
            return result
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // MARK: - Soft-Delete to Trash & Trash Recovery / Purge

    @discardableResult
    func deleteEntry(
        profile: ServerProfile?,
        path: String,
        baseVersion: String? = nil,
        treePreferences: NativeNotesTreePreferences? = nil
    ) async -> Bool {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            errorMessage = NativeNotesError.appLocked.errorDescription
            return false
        }
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            errorMessage = NativeNotesError.forbiddenPath(path).errorDescription
            return false
        }

        let startGen = stateGeneration
        isMutatingVault = true
        errorMessage = nil
        defer { isMutatingVault = false }

        do {
            let deletedPath = try await service.deleteEntry(
                profile: profile,
                vaultID: vault.vaultID,
                path: cleanPath,
                baseVersion: baseVersion,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return false }

            treePreferences?.removePathsUnderDeleted(
                deletedPath,
                serverID: profile.id,
                hostID: vault.hostID,
                vaultID: vault.vaultID,
                isLocked: isLocked
            )
            pruneInMemoryStateUnderDeletedPath(deletedPath)
            onRemotePathDeleted?(vault.vaultID, vault.hostID, deletedPath)

            await refreshTreeSilently(profile: profile)
            guard !isLocked, stateGeneration == startGen else { return false }
            statusBannerMessage = "Moved \(NativeNotesPathPolicy.baseName(of: deletedPath)) to Trash."
            return true
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return false
        } catch {
            guard !isLocked, stateGeneration == startGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    func loadTrash(profile: ServerProfile?) async {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            trashEntries = []
            return
        }
        let startGen = stateGeneration
        isLoadingTrash = true
        trashErrorMessage = nil
        defer { isLoadingTrash = false }

        do {
            let items = try await service.listTrash(
                profile: profile,
                vaultID: vault.vaultID,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return }
            trashEntries = items
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            trashErrorMessage = error.localizedDescription
        }
    }

    @discardableResult
    func restoreTrashEntry(
        profile: ServerProfile?,
        entry: NativeTrashEntry,
        overwrite: Bool = false
    ) async -> Result<NativeTrashRestoreResult, NativeNotesError> {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            return .failure(.appLocked)
        }
        let startGen = stateGeneration
        isMutatingVault = true
        trashErrorMessage = nil
        defer { isMutatingVault = false }

        do {
            let result = try await service.restoreTrash(
                profile: profile,
                vaultID: vault.vaultID,
                versionId: entry.versionId,
                path: entry.relPath,
                overwrite: overwrite,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return .failure(.appLocked) }
            trashEntries.removeAll { $0.versionId == entry.versionId }
            await refreshTreeSilently(profile: profile)
            guard !isLocked, stateGeneration == startGen else { return .failure(.appLocked) }
            statusBannerMessage = "Restored \(result.relPath) from Trash."
            return .success(result)
        } catch let err as NativeNotesError {
            if err == .unauthorized {
                handleUnauthorizedInternal(err)
            } else if !isLocked && stateGeneration == startGen {
                trashErrorMessage = err.errorDescription
            }
            return .failure(err)
        } catch {
            let wrapped = NativeNotesError.offline(error.localizedDescription)
            if !isLocked && stateGeneration == startGen {
                trashErrorMessage = wrapped.errorDescription
            }
            return .failure(wrapped)
        }
    }

    @discardableResult
    func purgeTrashEntry(
        profile: ServerProfile?,
        versionId: String
    ) async -> Bool {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            return false
        }
        let startGen = stateGeneration
        isMutatingVault = true
        trashErrorMessage = nil
        defer { isMutatingVault = false }

        do {
            _ = try await service.purgeTrashItem(
                profile: profile,
                vaultID: vault.vaultID,
                versionId: versionId,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return false }
            trashEntries.removeAll { $0.versionId == versionId }
            statusBannerMessage = "Permanently purged item from Trash."
            return true
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return false
        } catch {
            guard !isLocked, stateGeneration == startGen else { return false }
            trashErrorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    func emptyTrash(profile: ServerProfile?) async -> Bool {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            return false
        }
        let startGen = stateGeneration
        isMutatingVault = true
        trashErrorMessage = nil
        defer { isMutatingVault = false }

        do {
            _ = try await service.emptyTrash(
                profile: profile,
                vaultID: vault.vaultID,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return false }
            trashEntries = []
            statusBannerMessage = "Emptied Trash."
            return true
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return false
        } catch {
            guard !isLocked, stateGeneration == startGen else { return false }
            trashErrorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: - Pin & Star Toggles

    @discardableResult
    func togglePin(profile: ServerProfile?, path: String) async -> Bool {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault,
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            return false
        }
        guard let existing = entries.first(where: { !$0.isDir && $0.path == cleanPath }) else {
            return false
        }
        let nextPinned = !existing.pinned
        let startGen = stateGeneration
        errorMessage = nil

        do {
            let confirmed = try await service.setNotePin(
                profile: profile,
                vaultID: vault.vaultID,
                path: cleanPath,
                pinned: nextPinned,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return false }
            updateEntryFlag(path: cleanPath, pinned: confirmed, starred: nil)
            statusBannerMessage = confirmed
                ? "Pinned \(NativeNotesPathPolicy.displayTitle(for: cleanPath))."
                : "Unpinned \(NativeNotesPathPolicy.displayTitle(for: cleanPath))."
            return true
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return false
        } catch {
            guard !isLocked, stateGeneration == startGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    func toggleStar(profile: ServerProfile?, path: String) async -> Bool {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault,
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            return false
        }
        guard let existing = entries.first(where: { !$0.isDir && $0.path == cleanPath }) else {
            return false
        }
        let nextStarred = !existing.starred
        let startGen = stateGeneration
        errorMessage = nil

        do {
            let confirmed = try await service.setNoteStar(
                profile: profile,
                vaultID: vault.vaultID,
                path: cleanPath,
                starred: nextStarred,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return false }
            updateEntryFlag(path: cleanPath, pinned: nil, starred: confirmed)
            statusBannerMessage = confirmed
                ? "Starred \(NativeNotesPathPolicy.displayTitle(for: cleanPath))."
                : "Removed star from \(NativeNotesPathPolicy.displayTitle(for: cleanPath))."
            return true
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return false
        } catch {
            guard !isLocked, stateGeneration == startGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: - Attachment Upload (Streaming from RAM)

    @discardableResult
    func uploadAttachment(
        profile: ServerProfile?,
        fileName: String,
        mimeType: String?,
        data: Data,
        notePath: String? = nil
    ) async -> NativeNoteAttachmentUploadResult? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            errorMessage = NativeNotesError.appLocked.errorDescription
            return nil
        }
        guard !data.isEmpty else {
            errorMessage = "Selected attachment is empty."
            return nil
        }
        guard data.count <= NativeNotesPathPolicy.maxAttachmentUploadBytes else {
            errorMessage = "Attachment exceeds the 20 MB upload limit."
            return nil
        }

        let startGen = stateGeneration
        isUploadingAttachment = true
        errorMessage = nil
        defer { isUploadingAttachment = false }

        do {
            let result = try await service.uploadAttachment(
                profile: profile,
                vaultID: vault.vaultID,
                fileName: fileName,
                mimeType: mimeType,
                notePath: notePath ?? activeDocument?.path,
                data: data,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            statusBannerMessage = "Uploaded \(result.name)."
            scheduleSilentTreeRefresh(profile: profile, delayMs: 120)
            return result
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // MARK: - Vault SSE Live Reload (Step 3)

    /// Starts (or restarts) the authenticated SSE subscription for the currently active
    /// vault (`GET [/h/<hostId>]/api/notes/vaults/:id/events`) with exponential-backoff
    /// reconnect. Strictly refused while locked, unauthenticated, or offline.
    func startVaultEvents(profile: ServerProfile?, isOnline: Bool = true) {
        stopVaultEvents()
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              isOnline,
              let profile,
              let vault = activeVault else {
            sseState = .disconnected
            return
        }

        let startGen = stateGeneration
        let targetVaultID = vault.vaultID
        let targetHostID = vault.hostID
        sseGeneration &+= 1
        let mySSEGen = sseGeneration
        sseState = .connecting

        sseTask = Task { @MainActor [weak self] in
            let delaysNs: [UInt64] = [
                1_000_000_000,
                2_000_000_000,
                5_000_000_000,
                10_000_000_000,
            ]
            var attempt = 0

            while !Task.isCancelled {
                guard let self,
                      !self.isLocked,
                      self.isAuthenticated,
                      self.stateGeneration == startGen,
                      self.sseGeneration == mySSEGen,
                      self.activeVault?.vaultID == targetVaultID,
                      self.activeVault?.hostID == targetHostID else {
                    break
                }

                self.sseState = attempt == 0 ? .connecting : .reconnecting(attempt: attempt)
                var sawConnectedInStream = false

                do {
                    try await self.service.subscribeVaultEvents(
                        profile: profile,
                        vaultID: targetVaultID,
                        hostID: targetHostID,
                        onEvent: { [weak self] event in
                            Task { @MainActor [weak self] in
                                guard let self,
                                      !self.isLocked,
                                      self.stateGeneration == startGen,
                                      self.sseGeneration == mySSEGen else { return }
                                if case .connected(let eventVaultID) = event {
                                    guard eventVaultID.isEmpty || eventVaultID == targetVaultID else { return }
                                    self.sseState = .connected
                                    let vaultKey = Self.sseVaultKey(
                                        profileID: profile.id,
                                        hostID: targetHostID,
                                        vaultID: targetVaultID
                                    )
                                    let hadConnectedBefore = !self.sseConnectedVaultKeys.insert(vaultKey).inserted
                                    if hadConnectedBefore {
                                        self.handleVaultSSEReconnected(profile: profile)
                                    }
                                }
                                self.handleVaultEvent(event, profile: profile)
                            }
                        }
                    )
                    // Clean EOF (server restart / proxy idle close): reconnect with backoff.
                    sawConnectedInStream = (self.sseState == .connected)
                    if sawConnectedInStream {
                        attempt = 0
                    }
                } catch is CancellationError {
                    break
                } catch let err as NativeNotesError where err == .unauthorized {
                    if !self.isLocked && self.stateGeneration == startGen && self.sseGeneration == mySSEGen {
                        self.handleUnauthorizedInternal(err)
                    }
                    break
                } catch let err as NativeNotesError {
                    if case .serverError(let code, _) = err, code == 404 {
                        break
                    }
                } catch {
                    // Network / transient failure -> backoff and retry.
                }

                guard !Task.isCancelled,
                      !self.isLocked,
                      self.isAuthenticated,
                      self.stateGeneration == startGen,
                      self.sseGeneration == mySSEGen else {
                    break
                }

                let delay = delaysNs[min(attempt, delaysNs.count - 1)]
                attempt += 1
                self.sseState = .reconnecting(attempt: attempt)
                try? await Task.sleep(nanoseconds: delay)
            }

            if let self, self.sseGeneration == mySSEGen {
                self.sseState = .disconnected
            }
        }
    }

    /// Immediately terminates the vault SSE stream and any pending debounced tree refresh.
    /// Deliberately preserves `sseConnectedVaultKeys` so re-subscribing after backgrounding,
    /// sleep, hide, or offline gaps triggers a reconciliation resync.
    func stopVaultEvents() {
        sseGeneration &+= 1
        sseTask?.cancel()
        sseTask = nil
        sseTreeRefreshTask?.cancel()
        sseTreeRefreshTask = nil
        sseState = .disconnected
    }

    /// Resets SSE backoff and immediately reconnects when network connectivity recovers.
    func handleNetworkRecovery(profile: ServerProfile?, isOnline: Bool) {
        if !isOnline {
            stopVaultEvents()
            return
        }
        guard !isLocked, isAuthenticated, profile != nil, activeVault != nil else { return }
        startVaultEvents(profile: profile, isOnline: true)
    }

    /// Processes a single decoded `NativeVaultEvent` (exposed internally/publicly for
    /// deterministic unit testing without opening a network socket).
    func handleVaultEvent(_ event: NativeVaultEvent, profile: ServerProfile) {
        guard !isLocked, isAuthenticated, let vault = activeVault else { return }

        switch event {
        case .connected(let eventVaultID):
            guard eventVaultID.isEmpty || eventVaultID == vault.vaultID else { return }
            sseState = .connected

        case .treeChanged(let eventVaultID, _), .vaultResync(let eventVaultID, _, _):
            guard eventVaultID.isEmpty || eventVaultID == vault.vaultID else { return }
            scheduleSilentTreeRefresh(profile: profile)
            if case .vaultResync = event, let activePath = activeDocument?.path {
                handleRemoteActiveNoteModification(
                    profile: profile,
                    vault: vault,
                    path: activePath,
                    version: "",
                    actorLabel: "external sync",
                    changedAt: Int64(Date().timeIntervalSince1970 * 1000)
                )
            }

        case .fileChanged(let eventVaultID, let path, let version, _, _, _, let actorLabel, let changedAt, let created):
            guard eventVaultID.isEmpty || eventVaultID == vault.vaultID else { return }
            let knownInTree = entries.contains { !$0.isDir && $0.path == path }
            if created || !knownInTree {
                scheduleSilentTreeRefresh(profile: profile)
            }
            if embeddedNoteContents.removeValue(forKey: path) != nil || failedEmbeddedNotePaths.remove(path) != nil {
                if let active = activeDocument, active.path != path {
                    Task { @MainActor [weak self] in
                        await self?.loadEmbeddedNotes(for: active, profile: profile, isOnline: true)
                    }
                }
            }
            if let active = activeDocument, active.path == path {
                // Skip self-save echo when the incoming version matches what we already display.
                if !version.isEmpty && version == active.version {
                    return
                }
                handleRemoteActiveNoteModification(
                    profile: profile,
                    vault: vault,
                    path: path,
                    version: version,
                    actorLabel: actorLabel,
                    changedAt: changedAt
                )
            }

        case .fileDeleted(let eventVaultID, let path, _, let actorLabel, _):
            guard eventVaultID.isEmpty || eventVaultID == vault.vaultID else { return }
            scheduleSilentTreeRefresh(profile: profile)
            onRemotePathDeleted?(vault.vaultID, vault.hostID, path)
            if let active = activeDocument,
               NativeNotesTreePathHelper.isPathEqualOrDescendant(active.path, of: path) {
                let isDirty = isActiveNoteDirtyProvider?(vault.vaultID, vault.hostID, active.path) ?? false
                if isDirty {
                    conflictBannerMessage = "This note was deleted remotely by \(actorLabel). Your unsaved draft is still in memory."
                } else {
                    activeDocument = nil
                    remoteUpdateNotice = nil
                    statusBannerMessage = "\"\(active.title)\" was deleted remotely by \(actorLabel)."
                }
            }

        case .fileRenamed(let eventVaultID, let fromPath, let toPath, _, _, _, _, _, _):
            guard eventVaultID.isEmpty || eventVaultID == vault.vaultID else { return }
            remapInMemoryPathsAfterRename(fromPath: fromPath, toPath: toPath)
            onRemotePathRenamed?(vault.vaultID, vault.hostID, fromPath, toPath)
            scheduleSilentTreeRefresh(profile: profile)
            if let active = activeDocument,
               NativeNotesTreePathHelper.isPathEqualOrDescendant(active.path, of: toPath) {
                let isDirty = isActiveNoteDirtyProvider?(vault.vaultID, vault.hostID, active.path) ?? false
                if !isDirty {
                    let targetPath = active.path
                    Task { @MainActor [weak self] in
                        await self?.reloadActiveNotePreservingScroll(profile: profile, path: targetPath)
                    }
                }
            }

        case .annotationsChanged(let eventVaultID, let path, _, _):
            guard eventVaultID.isEmpty || eventVaultID == vault.vaultID else { return }
            if activeDocument?.path == path {
                onRemoteAnnotationsChanged?(vault.vaultID, vault.hostID, path)
            }

        case .syncStatus(let eventVaultID, let status):
            guard eventVaultID.isEmpty || eventVaultID == vault.vaultID else { return }
            if let status {
                applyLiveSyncStatus(status, profile: profile)
            }

        case .watcherStatus, .other:
            break
        }
    }

    /// Refreshes vault tree entries in place without resetting selection or showing a full-screen loader.
    func refreshTreeSilently(profile: ServerProfile) async {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let vault = activeVault else {
            return
        }
        let startGen = stateGeneration
        do {
            let snapshot = try await service.fetchVaultTree(
                profile: profile,
                vaultID: vault.vaultID,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID else {
                return
            }
            activeVault = snapshot.vault
            entries = snapshot.entries
            treeNodes = NativeVaultTreeBuilder.buildTree(from: snapshot.entries)
            aliasesByPath = snapshot.aliasesByPath
            if !snapshot.indexNotes.isEmpty {
                vaultIndexNotes = snapshot.indexNotes
            }
            if let snapshotSync = snapshot.vault.syncStatus {
                syncStatus = snapshotSync
            }
            isOfflineMode = false
            isTreeTruncated = snapshot.truncated
        } catch let err as NativeNotesError where err == .unauthorized {
            if !isLocked && stateGeneration == startGen {
                handleUnauthorizedInternal(err)
            }
        } catch {
            // Keep existing tree intact on transient SSE-triggered refresh errors.
        }
    }

    /// Fetches the latest server content into `remoteUpdateNotice.serverContent` strictly in
    /// memory so the user can inspect Local Draft vs Latest Server Version side-by-side.
    @discardableResult
    func fetchServerContentForRemoteCompare(profile: ServerProfile?) async -> NativeNoteDocument? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let notice = remoteUpdateNotice else {
            return nil
        }
        let startGen = stateGeneration
        isLoadingRemoteCompare = true
        defer { isLoadingRemoteCompare = false }

        do {
            let latest = try await service.readNote(
                profile: profile,
                vaultID: notice.vaultID,
                vaultName: activeVault?.name,
                path: notice.path,
                hostID: notice.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            remoteUpdateNotice = NativeRemoteNoteUpdateNotice(
                vaultID: notice.vaultID,
                hostID: notice.hostID,
                path: notice.path,
                version: latest.version,
                actorLabel: notice.actorLabel,
                changedAt: notice.changedAt,
                serverContent: latest.content
            )
            return latest
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    /// Reloads the active note from the server after the user taps **Reload** on the
    /// "Updated remotely — Reload / Compare" banner, clearing the banner on success.
    @discardableResult
    func reloadActiveNoteFromRemoteNotice(profile: ServerProfile?) async -> NativeNoteDocument? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let notice = remoteUpdateNotice else {
            return nil
        }
        let startGen = stateGeneration
        isLoadingRemoteCompare = true
        defer { isLoadingRemoteCompare = false }

        do {
            let latest = try await service.readNote(
                profile: profile,
                vaultID: notice.vaultID,
                vaultName: activeVault?.name,
                path: notice.path,
                hostID: notice.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            activeDocument = latest
            isOfflineMode = false
            remoteUpdateNotice = nil
            conflictBannerMessage = nil
            statusBannerMessage = "Reloaded latest remote version of \(latest.name)."
            persistToOptInCacheIfEnabledInternal(latest, profile: profile)
            return latest
        } catch let err as NativeNotesError where err == .unauthorized {
            handleUnauthorizedInternal(err)
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // MARK: - Private Lifecycle & SSE Helpers

    private static func sseVaultKey(profileID: UUID, hostID: String?, vaultID: String) -> String {
        "\(profileID.uuidString.lowercased())|\(hostID ?? "")|\(vaultID)"
    }

    private func handleVaultSSEReconnected(profile: ServerProfile) {
        scheduleSilentTreeRefresh(profile: profile, delayMs: 80)
        guard let active = activeDocument else { return }
        // Check both clean and dirty open notes: clean notes reload in place preserving
        // scroll position; changed dirty notes raise the non-destructive "Updated remotely"
        // banner without clobbering the user's draft.
        let activePath = active.path
        Task { @MainActor [weak self] in
            await self?.reloadActiveNotePreservingScroll(profile: profile, path: activePath)
        }
    }

    private func handleRemoteActiveNoteModification(
        profile: ServerProfile,
        vault: NativeNoteVault,
        path: String,
        version: String,
        actorLabel: String,
        changedAt: Int64
    ) {
        let isDirty = isActiveNoteDirtyProvider?(vault.vaultID, vault.hostID, path) ?? false
        if isDirty {
            remoteUpdateNotice = NativeRemoteNoteUpdateNotice(
                vaultID: vault.vaultID,
                hostID: vault.hostID,
                path: path,
                version: version,
                actorLabel: actorLabel.isEmpty ? "another client" : actorLabel,
                changedAt: changedAt,
                serverContent: nil
            )
        } else {
            Task { @MainActor [weak self] in
                await self?.reloadActiveNotePreservingScroll(profile: profile, path: path)
            }
        }
    }

    /// Reloads `activeDocument` in place WITHOUT toggling `isLoadingNote` so the
    /// mounted `ScrollView` preserves the user's current scroll position cleanly.
    private func reloadActiveNotePreservingScroll(profile: ServerProfile, path: String) async {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let vault = activeVault else {
            return
        }
        let startGen = stateGeneration
        do {
            let latest = try await service.readNote(
                profile: profile,
                vaultID: vault.vaultID,
                vaultName: vault.name,
                path: path,
                hostID: vault.hostID
            )
            guard !isLocked,
                  stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID,
                  activeDocument?.path == path else {
                return
            }
            // Re-check dirty state right before applying in case user started typing during fetch.
            if isActiveNoteDirtyProvider?(vault.vaultID, vault.hostID, path) == true {
                let currentDoc = activeDocument
                let remoteChanged = latest.version != currentDoc?.version
                    || (latest.version.isEmpty && latest.content != currentDoc?.content)
                if remoteChanged {
                    let trimmedActor = latest.lastActor?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let actorLabel = (trimmedActor?.isEmpty == false) ? trimmedActor! : "another client"
                    remoteUpdateNotice = NativeRemoteNoteUpdateNotice(
                        vaultID: vault.vaultID,
                        hostID: vault.hostID,
                        path: path,
                        version: latest.version,
                        actorLabel: actorLabel,
                        changedAt: latest.lastUpdatedAt ?? Int64(Date().timeIntervalSince1970 * 1000),
                        serverContent: latest.content
                    )
                }
                return
            }
            let needsDocumentUpdate = activeDocument?.version != latest.version
                || activeDocument?.content != latest.content
                || activeDocument?.isOfflineFallback == true
            isOfflineMode = false
            remoteUpdateNotice = nil
            if needsDocumentUpdate {
                activeDocument = latest
                persistToOptInCacheIfEnabledInternal(latest, profile: profile)
                onCleanActiveNoteReloaded?(latest)
            }
        } catch let err as NativeNotesError where err == .unauthorized {
            if !isLocked && stateGeneration == startGen {
                handleUnauthorizedInternal(err)
            }
        } catch let err as NativeNotesError {
            if case .serverError(let code, _) = err, code == 404,
               !isLocked,
               stateGeneration == startGen,
               activeVault?.vaultID == vault.vaultID,
               activeVault?.hostID == vault.hostID,
               let active = activeDocument,
               active.path == path {
                if isActiveNoteDirtyProvider?(vault.vaultID, vault.hostID, path) == true {
                    conflictBannerMessage = "This note was deleted remotely. Your unsaved draft is still in memory."
                } else {
                    activeDocument = nil
                    remoteUpdateNotice = nil
                    statusBannerMessage = "\"\(active.title)\" was deleted remotely."
                }
            }
        } catch {
            // Leave the current note visible on transient reload errors.
        }
    }

    private func scheduleSilentTreeRefresh(profile: ServerProfile, delayMs: UInt64 = 240) {
        sseTreeRefreshTask?.cancel()
        let startGen = stateGeneration
        sseTreeRefreshTask = Task { @MainActor [weak self] in
            if delayMs > 0 {
                try? await Task.sleep(nanoseconds: delayMs * 1_000_000)
            }
            guard !Task.isCancelled, let self, !self.isLocked, self.stateGeneration == startGen else { return }
            await self.refreshTreeSilently(profile: profile)
        }
    }

    private func updateEntryFlag(path: String, pinned: Bool?, starred: Bool?) {
        var changed = false
        let updated = entries.map { entry -> NativeVaultTreeEntry in
            guard !entry.isDir && entry.path == path else { return entry }
            changed = true
            return NativeVaultTreeEntry(
                path: entry.path,
                name: entry.name,
                isDir: entry.isDir,
                size: entry.size,
                mtimeMs: entry.mtimeMs,
                kind: entry.kind,
                sha256: entry.sha256,
                pinned: pinned ?? entry.pinned,
                starred: starred ?? entry.starred
            )
        }
        guard changed else { return }
        entries = updated
        treeNodes = NativeVaultTreeBuilder.buildTree(from: updated)
    }

    private func remapInMemoryPathsAfterRename(fromPath: String, toPath: String) {
        if let doc = activeDocument,
           let remapped = NativeNotesTreePathHelper.remapPathOnRename(doc.path, fromPath: fromPath, toPath: toPath),
           remapped != doc.path {
            activeDocument = NativeNoteDocument(
                vaultID: doc.vaultID,
                vaultName: doc.vaultName,
                hostID: doc.hostID,
                path: remapped,
                name: NativeNotesPathPolicy.baseName(of: remapped),
                title: doc.frontmatter.title ?? NativeNotesPathPolicy.displayTitle(for: remapped),
                content: doc.content,
                version: doc.version,
                size: doc.size,
                mtimeMs: doc.mtimeMs,
                lastActor: doc.lastActor,
                lastUpdatedAt: doc.lastUpdatedAt,
                isOfflineFallback: doc.isOfflineFallback,
                truncated: doc.truncated,
                frontmatter: doc.frontmatter,
                mastery: doc.mastery,
                lastReviewed: doc.lastReviewed,
                nextReview: doc.nextReview,
                track: doc.track,
                trackTitle: doc.trackTitle
            )
        }
        if !navHistory.isEmpty {
            navHistory = navHistory.remappingRenamed(fromPath: fromPath, toPath: toPath)
            syncLegacyNavigationStacks()
        }
        if !embeddedNoteContents.isEmpty {
            var remappedEmbeds: [String: String] = [:]
            for (k, v) in embeddedNoteContents {
                if let next = NativeNotesTreePathHelper.remapPathOnRename(k, fromPath: fromPath, toPath: toPath) {
                    remappedEmbeds[next] = v
                }
            }
            embeddedNoteContents = remappedEmbeds
        }
        if !failedEmbeddedNotePaths.isEmpty {
            failedEmbeddedNotePaths = Set(failedEmbeddedNotePaths.compactMap {
                NativeNotesTreePathHelper.remapPathOnRename($0, fromPath: fromPath, toPath: toPath)
            })
        }
        if !recentNotePaths.isEmpty {
            recentNotePaths = recentNotePaths.compactMap {
                NativeNotesTreePathHelper.remapPathOnRename($0, fromPath: fromPath, toPath: toPath)
            }
        }
        if let notice = remoteUpdateNotice,
           let remapped = NativeNotesTreePathHelper.remapPathOnRename(notice.path, fromPath: fromPath, toPath: toPath),
           remapped != notice.path {
            remoteUpdateNotice = NativeRemoteNoteUpdateNotice(
                vaultID: notice.vaultID,
                hostID: notice.hostID,
                path: remapped,
                version: notice.version,
                actorLabel: notice.actorLabel,
                changedAt: notice.changedAt,
                serverContent: notice.serverContent
            )
        }
    }

    private func pruneInMemoryStateUnderDeletedPath(_ deletedPath: String) {
        if let doc = activeDocument,
           NativeNotesTreePathHelper.isPathEqualOrDescendant(doc.path, of: deletedPath) {
            activeDocument = nil
            remoteUpdateNotice = nil
        }
        if !navHistory.isEmpty {
            navHistory = navHistory.removingDeleted(deletedPath)
            syncLegacyNavigationStacks()
        }
        if !embeddedNoteContents.isEmpty {
            embeddedNoteContents = embeddedNoteContents.filter { key, _ in
                !NativeNotesTreePathHelper.isPathEqualOrDescendant(key, of: deletedPath)
            }
        }
        if !failedEmbeddedNotePaths.isEmpty {
            failedEmbeddedNotePaths = failedEmbeddedNotePaths.filter {
                !NativeNotesTreePathHelper.isPathEqualOrDescendant($0, of: deletedPath)
            }
        }
        if !recentNotePaths.isEmpty {
            recentNotePaths.removeAll {
                NativeNotesTreePathHelper.isPathEqualOrDescendant($0, of: deletedPath)
            }
        }
    }

    private func handleUnauthorizedInternal(_ err: NativeNotesError) {
        clearAll()
        isAuthenticated = false
        errorMessage = err.errorDescription
        onUnauthorized?()
    }
}
