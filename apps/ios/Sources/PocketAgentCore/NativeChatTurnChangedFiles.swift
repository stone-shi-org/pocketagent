import Foundation

// MARK: - Per-Turn Changed Files & Undo Models (PA-441 Part 1)
//
// Foundation-only (`PocketAgentCore`, reusable across macOS, iOS, and iPadOS).
// Mirrors `DocTurnChangedFile` (`packages/protocol/src/agent-events.ts`),
// `UndoTurnRequest` / `UndoTurnResponse` (`packages/protocol/src/planner.ts`),
// `extractCodingTurnChangedFiles` (`apps/web/src/notes/turn-changed-files.ts`),
// `diffFromToolInput` (`apps/web/src/agent/diff.ts`), and `ChangedFilesBox`
// (`apps/web/src/components/Transcript.tsx`).

/// Summary of one document-workspace file changed during a Pocket Agent turn
/// (`DocTurnChangedFile` on `turn_complete`).
public struct NativeDocTurnChangedFile: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { "\(workspaceId):\(relPath):\(versionId ?? "")" }
    public let workspaceId: String
    public let relPath: String
    public let summary: String
    public let tombstone: Bool
    public let fromRelPath: String?
    public let versionId: String?
    public let action: String?

    public init(
        workspaceId: String,
        relPath: String,
        summary: String,
        tombstone: Bool = false,
        fromRelPath: String? = nil,
        versionId: String? = nil,
        action: String? = nil
    ) {
        self.workspaceId = workspaceId
        self.relPath = relPath
        self.summary = summary
        self.tombstone = tombstone
        self.fromRelPath = fromRelPath
        self.versionId = versionId
        self.action = action
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeDocTurnChangedFile? {
        guard let workspaceId = raw["workspaceId"] as? String, !workspaceId.isEmpty,
              let relPath = raw["relPath"] as? String, !relPath.isEmpty else {
            return nil
        }
        let summary = (raw["summary"] as? String) ?? ""
        let tombstone = (raw["tombstone"] as? Bool) ?? false
        let fromRelPath = (raw["fromRelPath"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let versionId = (raw["versionId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let action = (raw["action"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        return NativeDocTurnChangedFile(
            workspaceId: workspaceId,
            relPath: relPath,
            summary: summary,
            tombstone: tombstone,
            fromRelPath: fromRelPath,
            versionId: versionId,
            action: action
        )
    }
}

/// Lightweight per-file mutation extracted from a mutating `tool_use` event at parse time
/// (keeps only normalized path metadata and line counts — never retains full file bodies).
public struct NativeToolFileMutation: Equatable, Hashable, Sendable {
    public let rawPath: String
    public let toolName: String
    public let addedLines: Int?
    public let removedLines: Int?
    public let hasFullWrite: Bool

    public init(
        rawPath: String,
        toolName: String,
        addedLines: Int? = nil,
        removedLines: Int? = nil,
        hasFullWrite: Bool = false
    ) {
        self.rawPath = rawPath
        self.toolName = toolName
        self.addedLines = addedLines
        self.removedLines = removedLines
        self.hasFullWrite = hasFullWrite
    }
}

/// Persisted-in-RAM record attached to a `turnFooter` timeline item when `turn_complete`
/// reported Pocket Agent `changedFiles` / `turnId` / `undone`.
public struct NativeTurnChangedFileRecord: Equatable, Hashable, Sendable {
    public let turnID: String?
    public let docFiles: [NativeDocTurnChangedFile]
    public var undone: Bool

    public init(
        turnID: String?,
        docFiles: [NativeDocTurnChangedFile],
        undone: Bool = false
    ) {
        self.turnID = turnID
        self.docFiles = docFiles
        self.undone = undone
    }
}

/// One display row inside a finished turn's expanded changed-files list.
public struct NativeTurnChangedFileEntry: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let relPath: String
    public let summary: String?
    public let addedLines: Int?
    public let removedLines: Int?
    public let workspaceID: String?
    public let versionID: String?
    public let tombstone: Bool
    public let action: String?
    public let inWorktree: Bool
    public let worktreeBranch: String?
    public let isFromDocWorkspace: Bool

    public init(
        id: String,
        relPath: String,
        summary: String? = nil,
        addedLines: Int? = nil,
        removedLines: Int? = nil,
        workspaceID: String? = nil,
        versionID: String? = nil,
        tombstone: Bool = false,
        action: String? = nil,
        inWorktree: Bool = false,
        worktreeBranch: String? = nil,
        isFromDocWorkspace: Bool = false
    ) {
        self.id = id
        self.relPath = relPath
        self.summary = summary
        self.addedLines = addedLines
        self.removedLines = removedLines
        self.workspaceID = workspaceID
        self.versionID = versionID
        self.tombstone = tombstone
        self.action = action
        self.inWorktree = inWorktree
        self.worktreeBranch = worktreeBranch
        self.isFromDocWorkspace = isFromDocWorkspace
    }

    /// Compact `"+N -M"` line-stat text when line counts are known, else `nil`.
    public var lineStatText: String? {
        let added = addedLines ?? 0
        let removed = removedLines ?? 0
        guard added > 0 || removed > 0 else { return nil }
        if added > 0 && removed > 0 {
            return "+\(added) -\(removed)"
        }
        if added > 0 {
            return "+\(added)"
        }
        return "-\(removed)"
    }
}

/// Aggregated per-turn changed-files presentation model for one finished turn.
public struct NativeTurnChangedFilesSummary: Equatable, Hashable, Sendable {
    public let files: [NativeTurnChangedFileEntry]
    public let turnID: String?
    public let undone: Bool
    public let hasDocWorkspaceFiles: Bool
    public let totalAddedLines: Int
    public let totalRemovedLines: Int
    public let hasLineCounts: Bool

    public init(
        files: [NativeTurnChangedFileEntry],
        turnID: String? = nil,
        undone: Bool = false,
        hasDocWorkspaceFiles: Bool = false,
        totalAddedLines: Int = 0,
        totalRemovedLines: Int = 0,
        hasLineCounts: Bool = false
    ) {
        self.files = files
        self.turnID = turnID
        self.undone = undone
        self.hasDocWorkspaceFiles = hasDocWorkspaceFiles
        self.totalAddedLines = max(0, totalAddedLines)
        self.totalRemovedLines = max(0, totalRemovedLines)
        self.hasLineCounts = hasLineCounts
    }

    /// Quiet single-line summary shown under a finished turn:
    /// e.g. `"3 files changed, +24 -6"`, `"1 file changed, +12"`, or `"2 files changed"`.
    public var collapsedSummaryText: String {
        let count = files.count
        let noun = count == 1 ? "file" : "files"
        let base = "\(count) \(noun) changed"
        guard hasLineCounts && (totalAddedLines > 0 || totalRemovedLines > 0) else {
            return base
        }
        if totalAddedLines > 0 && totalRemovedLines > 0 {
            return "\(base), +\(totalAddedLines) -\(totalRemovedLines)"
        }
        if totalAddedLines > 0 {
            return "\(base), +\(totalAddedLines)"
        }
        return "\(base), -\(totalRemovedLines)"
    }

    public func accessibilitySummaryLabel(isExpanded: Bool) -> String {
        let disclosure = isExpanded ? "expanded" : "collapsed"
        if undone {
            return "\(collapsedSummaryText), undone, \(disclosure)"
        }
        return "\(collapsedSummaryText), \(disclosure)"
    }
}

// MARK: - Pocket Agent Turn Undo Wire Models & Single-Flight Policy

/// Conflict entry returned by `POST /api/planner/chats/:id/turns/:turnId/undo`
/// when a file was modified after the turn (`UndoTurnConflict` in protocol).
public struct NativeTurnUndoConflict: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { "\(relPath):\(changedAt)" }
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

    public static func parse(dictionary raw: [String: Any]) -> NativeTurnUndoConflict? {
        guard let relPath = raw["relPath"] as? String, !relPath.isEmpty else { return nil }
        let currentActor = (raw["currentActor"] as? String) ?? "unknown"
        let changedAt: Int64
        if let n = raw["changedAt"] as? Int64 { changedAt = n }
        else if let n = raw["changedAt"] as? Int { changedAt = Int64(n) }
        else if let n = raw["changedAt"] as? NSNumber { changedAt = n.int64Value }
        else { changedAt = 0 }
        let reason = (raw["reason"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            ?? "\(relPath) was modified after this turn"
        return NativeTurnUndoConflict(
            relPath: relPath,
            currentActor: currentActor,
            changedAt: changedAt,
            reason: reason
        )
    }
}

/// Decoded response from `POST [/h/<hostId>]/api/planner/chats/:id/turns/:turnId/undo`.
public struct NativeTurnUndoResponse: Equatable, Sendable {
    public let ok: Bool
    public let turnID: String
    public let restoredPaths: [String]
    public let skippedConflicts: [NativeTurnUndoConflict]

    public init(
        ok: Bool,
        turnID: String,
        restoredPaths: [String],
        skippedConflicts: [NativeTurnUndoConflict]
    ) {
        self.ok = ok
        self.turnID = turnID
        self.restoredPaths = restoredPaths
        self.skippedConflicts = skippedConflicts
    }

    public static func parse(data: Data) throws -> NativeTurnUndoResponse {
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            throw NativeChatError.serverError(statusCode: 200, message: "Invalid undo response payload.")
        }
        let ok = (raw["ok"] as? Bool) ?? false
        let turnID = (raw["turnId"] as? String) ?? ""
        let restoredPaths = (raw["restoredPaths"] as? [String]) ?? []
        let conflictDicts = (raw["skippedConflicts"] as? [[String: Any]]) ?? []
        let conflicts = conflictDicts.compactMap(NativeTurnUndoConflict.parse(dictionary:))
        return NativeTurnUndoResponse(
            ok: ok,
            turnID: turnID,
            restoredPaths: restoredPaths,
            skippedConflicts: conflicts
        )
    }
}

/// Pending conflict prompt awaiting explicit user confirmation to overwrite post-turn edits.
public struct NativePendingTurnUndoConflict: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { turnID }
    public let turnID: String
    public let conflicts: [NativeTurnUndoConflict]

    public init(turnID: String, conflicts: [NativeTurnUndoConflict]) {
        self.turnID = turnID
        self.conflicts = conflicts
    }

    public var dialogMessage: String {
        let bullets = conflicts.map { "• \($0.reason)" }.joined(separator: "\n")
        return "The following file(s) were modified after this turn and were skipped:\n\(bullets)\n\nOverwrite them with their pre-turn versions anyway?"
    }
}

/// Synchronous single-flight guard preventing duplicate undo requests per click.
public struct NativeTurnUndoSingleFlightGuard: Equatable, Sendable {
    public private(set) var inFlightTurnID: String?

    public init() {}

    public var isInFlight: Bool {
        inFlightTurnID != nil
    }

    @discardableResult
    public mutating func tryBegin(turnID: String) -> Bool {
        let trimmed = turnID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, inFlightTurnID == nil else {
            return false
        }
        inFlightTurnID = trimmed
        return true
    }

    public mutating func finish() {
        inFlightTurnID = nil
    }
}

/// Pure rules matching web `ChangedFilesBox` (`apps/web/src/components/Transcript.tsx`)
/// for when "Undo this turn" is shown and enabled.
public enum NativeTurnUndoPolicy {
    /// "Undo this turn" is shown strictly when:
    /// 1. Target is a Pocket Agent chat (the only target backed by
    ///    `POST /api/planner/chats/:id/turns/:turnId/undo`),
    /// 2. The turn reported document-workspace `changedFiles` (`hasDocFiles == true`),
    /// 3. The turn carries a non-empty `turnID`, and
    /// 4. The turn has not already been marked `undone`.
    public static func canShowUndoButton(
        isPlannerChat: Bool,
        hasDocFiles: Bool,
        turnID: String?,
        undone: Bool
    ) -> Bool {
        guard isPlannerChat, hasDocFiles, !undone else { return false }
        guard let trimmed = turnID?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return false
        }
        return true
    }

    public static func canShowUndoneBadge(
        isPlannerChat: Bool,
        hasDocFiles: Bool,
        undone: Bool
    ) -> Bool {
        isPlannerChat && hasDocFiles && undone
    }

    public static func isUndoActionEnabled(
        isPlannerChat: Bool,
        hasDocFiles: Bool,
        turnID: String?,
        undone: Bool,
        isBusy: Bool,
        isLocked: Bool,
        inFlightTurnID: String?
    ) -> Bool {
        guard canShowUndoButton(
            isPlannerChat: isPlannerChat,
            hasDocFiles: hasDocFiles,
            turnID: turnID,
            undone: undone
        ) else {
            return false
        }
        return !isBusy && !isLocked && inFlightTurnID == nil
    }
}

// MARK: - Mutating Tool Extraction, LCS Diff Stat & Path Normalization

public enum NativeTurnChangedFilesExtractor {
    /// Tool names that mutate files across Claude Code, Codex, Agy, Pi, OpenCode, and Pocket Agent
    /// (matches `MUTATING_FILE_TOOLS` in `apps/web/src/notes/turn-changed-files.ts`).
    public static let mutatingFileTools: Set<String> = [
        // Claude Code
        "Edit",
        "Write",
        "MultiEdit",
        "NotebookEdit",
        // Antigravity (agy) & Pocket Agent / Pi / OpenCode
        "write_to_file",
        "write_file",
        "replace_file_content",
        "multi_replace_file_content",
        "edit_file",
        "sed_file",
        "write",
        "edit",
        // Codex
        "fileChange",
        "apply_patch",
    ]

    private static let fullWriteTools: Set<String> = [
        "Write", "write_file", "write_to_file", "write",
    ]

    private static let ignoredTopSegments: Set<String> = [
        ".git", ".obsidian", ".pocketagent", ".worktrees",
    ]

    /// Upper bound for exact DP LCS line diff so huge writes never stall parsing.
    private static let maxExactLCSLinesPerSide = 400

    /// Extracts file paths and line delta stats from a `tool_use` event's raw JSON input.
    public static func extractToolMutations(
        toolName: String,
        filePath: String?,
        rawInput: [String: Any]?
    ) -> [NativeToolFileMutation] {
        guard mutatingFileTools.contains(toolName) else { return [] }
        let input = rawInput ?? [:]

        if toolName == "apply_patch" {
            for key in ["patch", "input", "patchText", "diff", "raw_patch"] {
                if let patchText = input[key] as? String,
                   !patchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    let parsed = parseApplyPatchMutations(patchText, toolName: toolName)
                    if !parsed.isEmpty { return parsed }
                }
            }
        }

        if toolName == "fileChange" {
            if let changes = input["changes"] as? [[String: Any]], !changes.isEmpty {
                var results: [NativeToolFileMutation] = []
                for rec in changes {
                    guard let path = (rec["path"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                          !path.isEmpty else {
                        continue
                    }
                    let kind = (rec["kind"] as? String)?.lowercased() ?? ""
                    let isAdd = (kind == "add" || kind == "create")
                    let stat: (added: Int, removed: Int)?
                    if let diffText = rec["diff"] as? String {
                        stat = countUnifiedHunkLines(
                            diffText.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n"),
                            mode: isAdd ? .add : ((kind == "delete" || kind == "remove") ? .delete : .update)
                        )
                    } else {
                        stat = nil
                    }
                    results.append(NativeToolFileMutation(
                        rawPath: path,
                        toolName: toolName,
                        addedLines: stat?.added,
                        removedLines: stat?.removed,
                        hasFullWrite: isAdd
                    ))
                }
                if !results.isEmpty { return results }
            }
            for key in ["patch", "diff", "input"] {
                if let patchText = input[key] as? String,
                   !patchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    let parsed = parseApplyPatchMutations(patchText, toolName: toolName)
                    if !parsed.isEmpty { return parsed }
                }
            }
        }

        guard let singlePath = candidateFilePath(explicitFilePath: filePath, input: input) else {
            return []
        }
        let stat = extractBeforeAfterLineStat(toolName: toolName, input: input)
        return [
            NativeToolFileMutation(
                rawPath: singlePath,
                toolName: toolName,
                addedLines: stat?.added,
                removedLines: stat?.removed,
                hasFullWrite: fullWriteTools.contains(toolName)
            ),
        ]
    }

    private enum PatchSectionMode {
        case update
        case add
        case delete
    }

    /// Parses Codex `apply_patch` (`*** Update File:`, `*** Add File:`, `*** Delete File:`,
    /// `*** Move to:`) and standard unified diffs (`--- a/...` / `+++ b/...`) into per-file mutations.
    public static func parseApplyPatchMutations(
        _ patchText: String,
        toolName: String = "apply_patch"
    ) -> [NativeToolFileMutation] {
        let lines = patchText.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var codexResults: [NativeToolFileMutation] = []

        var activePath: String?
        var activeMode: PatchSectionMode = .update
        var activeBody: [String] = []
        var sawCodexHeader = false

        func commitCodex() {
            guard let path = activePath, !path.isEmpty else { return }
            let stat = countUnifiedHunkLines(activeBody, mode: activeMode)
            codexResults.append(NativeToolFileMutation(
                rawPath: path,
                toolName: toolName,
                addedLines: stat?.added,
                removedLines: stat?.removed,
                hasFullWrite: activeMode == .add
            ))
            activePath = nil
            activeMode = .update
            activeBody.removeAll(keepingCapacity: true)
        }

        for line in lines {
            if line == "*** Begin Patch" { continue }
            if line == "*** End Patch" {
                commitCodex()
                break
            }
            if let rest = stripPrefix(line, "*** Update File:") {
                sawCodexHeader = true
                commitCodex()
                activePath = rest
                activeMode = .update
                continue
            }
            if let rest = stripPrefix(line, "*** Add File:") {
                sawCodexHeader = true
                commitCodex()
                activePath = rest
                activeMode = .add
                continue
            }
            if let rest = stripPrefix(line, "*** Delete File:") {
                sawCodexHeader = true
                commitCodex()
                activePath = rest
                activeMode = .delete
                continue
            }
            if let rest = stripPrefix(line, "*** Move to:"), activePath != nil {
                activePath = rest
                continue
            }
            if activePath != nil {
                activeBody.append(line)
            }
        }
        commitCodex()

        if sawCodexHeader {
            return codexResults
        }

        // Fallback: standard unified diff (`--- a/path` / `+++ b/path`).
        var unifiedResults: [NativeToolFileMutation] = []
        var uPath: String?
        var uMode: PatchSectionMode = .update
        var uBody: [String] = []

        func stripABPrefix(_ raw: String) -> String {
            if raw.hasPrefix("a/") || raw.hasPrefix("b/") {
                return String(raw.dropFirst(2)).trimmingCharacters(in: .whitespaces)
            }
            return raw.trimmingCharacters(in: .whitespaces)
        }

        func commitUnified() {
            guard let path = uPath, !path.isEmpty else { return }
            let stat = countUnifiedHunkLines(uBody, mode: uMode)
            unifiedResults.append(NativeToolFileMutation(
                rawPath: path,
                toolName: toolName,
                addedLines: stat?.added,
                removedLines: stat?.removed,
                hasFullWrite: uMode == .add
            ))
            uPath = nil
            uMode = .update
            uBody.removeAll(keepingCapacity: true)
        }

        var idx = 0
        while idx < lines.count {
            let line = lines[idx]
            if line.hasPrefix("--- "), idx + 1 < lines.count, lines[idx + 1].hasPrefix("+++ ") {
                commitUnified()
                let fromRaw = String(line.dropFirst(4)).split(separator: "\t", maxSplits: 1).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
                let toRaw = String(lines[idx + 1].dropFirst(4)).split(separator: "\t", maxSplits: 1).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
                if fromRaw == "/dev/null" && toRaw != "/dev/null" {
                    uPath = stripABPrefix(toRaw)
                    uMode = .add
                } else if toRaw == "/dev/null" && fromRaw != "/dev/null" {
                    uPath = stripABPrefix(fromRaw)
                    uMode = .delete
                } else if toRaw != "/dev/null" {
                    uPath = stripABPrefix(toRaw)
                    uMode = .update
                }
                idx += 2
                continue
            }
            if uPath != nil {
                uBody.append(line)
            }
            idx += 1
        }
        commitUnified()
        return unifiedResults
    }

    /// Computes added/removed line counts between `before` and `after` using LCS
    /// (matching `diffLines` + `diffStat` in `apps/web/src/agent/diff.ts`, bounded for speed).
    public static func computeLineDiffStat(before: String, after: String) -> (added: Int, removed: Int) {
        let a = before.isEmpty ? [] : before.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        let b = after.isEmpty ? [] : after.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        if a.isEmpty { return (b.count, 0) }
        if b.isEmpty { return (0, a.count) }

        // Trim shared prefix and suffix first to shrink DP work on large edits.
        var prefix = 0
        let minLen = min(a.count, b.count)
        while prefix < minLen && a[prefix] == b[prefix] {
            prefix += 1
        }
        var suffix = 0
        while suffix < (minLen - prefix) && a[a.count - 1 - suffix] == b[b.count - 1 - suffix] {
            suffix += 1
        }

        let midA = Array(a[prefix..<(a.count - suffix)])
        let midB = Array(b[prefix..<(b.count - suffix)])
        if midA.isEmpty && midB.isEmpty {
            return (0, 0)
        }
        if midA.isEmpty {
            return (midB.count, 0)
        }
        if midB.isEmpty {
            return (0, midA.count)
        }

        guard midA.count <= maxExactLCSLinesPerSide && midB.count <= maxExactLCSLinesPerSide else {
            // Bounded O(N) fallback when an edit touches > 400 non-matching lines on a side.
            var countsA: [String: Int] = [:]
            for line in midA { countsA[line, default: 0] += 1 }
            var shared = 0
            for line in midB {
                if let remaining = countsA[line], remaining > 0 {
                    countsA[line] = remaining - 1
                    shared += 1
                }
            }
            return (max(0, midB.count - shared), max(0, midA.count - shared))
        }

        // O(min(N, M)) space LCS length calculation.
        var prev = Array(repeating: 0, count: midB.count + 1)
        var curr = Array(repeating: 0, count: midB.count + 1)
        for i in (0..<midA.count).reversed() {
            for j in (0..<midB.count).reversed() {
                if midA[i] == midB[j] {
                    curr[j] = prev[j + 1] + 1
                } else {
                    curr[j] = max(prev[j], curr[j + 1])
                }
            }
            swap(&prev, &curr)
        }
        let lcsLen = prev[0]
        return (midB.count - lcsLen, midA.count - lcsLen)
    }

    /// Normalizes a raw file path relative to the session's known workspace roots.
    /// Rejects `..` path traversal and internal metadata directories
    /// (`.git/`, `.obsidian/`, `.pocketagent/`, `.worktrees/`).
    public static func normalizeRelativePath(
        _ rawPath: String,
        rootPaths: [String]
    ) -> (relPath: String, inWorktree: Bool, worktreeBranch: String?)? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.unicodeScalars.contains(where: { $0.value <= 0x1F || $0.value == 0x7F }) else {
            return nil
        }

        let normPath = stripMacPrivatePrefix(trimmed.replacingOccurrences(of: "\\", with: "/"))
        let cleanedRoots = rootPaths
            .map { normalizeRoot($0) }
            .filter { !$0.isEmpty }

        // Detect linked worktree roots (`.../.worktrees/<branch>`) before main roots.
        var worktreeRoots: [(root: String, branch: String)] = []
        var mainRoots: [String] = []
        for root in cleanedRoots {
            if let branch = detectWorktreeBranch(in: root) {
                if !worktreeRoots.contains(where: { $0.root == root }) {
                    worktreeRoots.append((root: root, branch: branch))
                }
            } else if !mainRoots.contains(root) {
                mainRoots.append(root)
            }
        }
        // Longer roots first so nested worktrees/subdirectories match before parent roots.
        worktreeRoots.sort { $0.root.count > $1.root.count }
        mainRoots.sort { $0.count > $1.count }

        let sessionInWorktree = !worktreeRoots.isEmpty
        let primaryWorktreeBranch = worktreeRoots.first?.branch

        if !isAbsolute(normPath) {
            let strippedDot = normPath.hasPrefix("./") ? String(normPath.dropFirst(2)) : normPath
            guard let clean = cleanRelativeSegments(strippedDot) else { return nil }
            return (clean, sessionInWorktree, primaryWorktreeBranch)
        }

        for wt in worktreeRoots {
            let prefix = "\(wt.root)/"
            if normPath.hasPrefix(prefix) {
                guard let clean = cleanRelativeSegments(String(normPath.dropFirst(prefix.count))) else {
                    return nil
                }
                return (clean, true, wt.branch)
            }
        }

        for root in mainRoots {
            let prefix = "\(root)/"
            if normPath.hasPrefix(prefix) {
                guard let clean = cleanRelativeSegments(String(normPath.dropFirst(prefix.count))) else {
                    return nil
                }
                return (clean, false, nil)
            }
        }

        // If no workspace root was known yet, fall back to a safe relative display path
        // only when no root paths were provided (never allow paths escaping a known root).
        if cleanedRoots.isEmpty {
            let withoutLeadingSlash = String(normPath.drop(while: { $0 == "/" }))
            guard let clean = cleanRelativeSegments(withoutLeadingSlash) else { return nil }
            return (clean, false, nil)
        }

        return nil
    }

    /// Builds the per-turn changed-files summary for a finished turn.
    ///
    /// - For Pocket Agent turns carrying server-authoritative `docFiles` (`turn_complete.changedFiles`),
    ///   those files are always used (preserving `workspaceId`, `versionId`, `tombstone`, `summary`,
    ///   `turnID`, and `undone` for "Undo this turn"), optionally enriched with line counts from
    ///   completed `edit_file`/`write_file` tool calls in the same turn.
    /// - For coding-agent turns (live or replayed conversations), derives changed files from
    ///   completed (`.ok`) mutating tool calls in the turn, skipping `.error`, `.denied`, and
    ///   `.running` calls and deduplicating by normalized path in first-seen order.
    public static func buildTurnSummary(
        docFiles: [NativeDocTurnChangedFile],
        turnID: String?,
        undone: Bool,
        tools: [NativeChatToolCallItem],
        toolMutationsByToolID: [String: [NativeToolFileMutation]],
        rootPaths: [String]
    ) -> NativeTurnChangedFilesSummary? {
        // Compute completed tool line stats indexed by normalized relative path.
        var toolStatsByRelPath: [String: (added: Int, removed: Int, hasStat: Bool)] = [:]
        var derivedOrder: [String] = []
        var derivedMap: [String: DerivedAccumulator] = [:]

        for tool in tools {
            guard tool.status == .ok, mutatingFileTools.contains(tool.name) else { continue }
            let mutations: [NativeToolFileMutation]
            if let recorded = toolMutationsByToolID[tool.id], !recorded.isEmpty {
                mutations = recorded
            } else if let path = tool.filePath, !path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                mutations = [
                    NativeToolFileMutation(
                        rawPath: path,
                        toolName: tool.name,
                        addedLines: nil,
                        removedLines: nil,
                        hasFullWrite: fullWriteTools.contains(tool.name)
                    ),
                ]
            } else {
                mutations = []
            }

            for mutation in mutations {
                guard let resolved = normalizeRelativePath(mutation.rawPath, rootPaths: rootPaths) else {
                    continue
                }
                if let add = mutation.addedLines, let rem = mutation.removedLines {
                    var existingStat = toolStatsByRelPath[resolved.relPath] ?? (0, 0, false)
                    existingStat.added += add
                    existingStat.removed += rem
                    existingStat.hasStat = true
                    toolStatsByRelPath[resolved.relPath] = existingStat
                }

                let key = "\(resolved.inWorktree ? "wt:" : "main:")\(resolved.relPath)"
                if derivedMap[key] == nil {
                    derivedOrder.append(key)
                    derivedMap[key] = DerivedAccumulator(
                        id: key,
                        relPath: resolved.relPath,
                        inWorktree: resolved.inWorktree,
                        worktreeBranch: resolved.worktreeBranch
                    )
                }
                derivedMap[key]?.toolNames.append(mutation.toolName)
                if mutation.hasFullWrite {
                    derivedMap[key]?.hasFullWrite = true
                }
                if let add = mutation.addedLines, let rem = mutation.removedLines {
                    derivedMap[key]?.addedLines += add
                    derivedMap[key]?.removedLines += rem
                    derivedMap[key]?.hasLineStat = true
                }
            }
        }

        // Source A: Pocket Agent server-authoritative `turn_complete.changedFiles`.
        if !docFiles.isEmpty {
            var entries: [NativeTurnChangedFileEntry] = []
            var totalAdded = 0
            var totalRemoved = 0
            var anyLineCount = false

            for f in docFiles {
                let stat = toolStatsByRelPath[f.relPath]
                if let stat, stat.hasStat {
                    totalAdded += stat.added
                    totalRemoved += stat.removed
                    anyLineCount = true
                }
                entries.append(NativeTurnChangedFileEntry(
                    id: f.id,
                    relPath: f.relPath,
                    summary: f.summary.isEmpty ? nil : f.summary,
                    addedLines: stat?.hasStat == true ? stat?.added : nil,
                    removedLines: stat?.hasStat == true ? stat?.removed : nil,
                    workspaceID: f.workspaceId,
                    versionID: f.versionId,
                    tombstone: f.tombstone,
                    action: f.action,
                    inWorktree: false,
                    worktreeBranch: nil,
                    isFromDocWorkspace: true
                ))
            }

            return NativeTurnChangedFilesSummary(
                files: entries,
                turnID: turnID,
                undone: undone,
                hasDocWorkspaceFiles: true,
                totalAddedLines: totalAdded,
                totalRemovedLines: totalRemoved,
                hasLineCounts: anyLineCount
            )
        }

        // Source B: Coding-agent derived changed files from completed mutating tools.
        guard !derivedOrder.isEmpty else { return nil }
        var entries: [NativeTurnChangedFileEntry] = []
        var totalAdded = 0
        var totalRemoved = 0
        var anyLineCount = false

        for key in derivedOrder {
            guard let acc = derivedMap[key] else { continue }
            var uniqueTools: [String] = []
            for name in acc.toolNames where !uniqueTools.contains(name) {
                uniqueTools.append(name)
            }
            let verb = (acc.hasFullWrite && uniqueTools.count == 1) ? "Wrote" : "Edited"
            let summary = "\(verb) via \(uniqueTools.joined(separator: ", "))"
            if acc.hasLineStat {
                totalAdded += acc.addedLines
                totalRemoved += acc.removedLines
                anyLineCount = true
            }
            entries.append(NativeTurnChangedFileEntry(
                id: acc.id,
                relPath: acc.relPath,
                summary: summary,
                addedLines: acc.hasLineStat ? acc.addedLines : nil,
                removedLines: acc.hasLineStat ? acc.removedLines : nil,
                workspaceID: nil,
                versionID: nil,
                tombstone: false,
                action: acc.hasFullWrite ? "created" : "modified",
                inWorktree: acc.inWorktree,
                worktreeBranch: acc.worktreeBranch,
                isFromDocWorkspace: false
            ))
        }

        return NativeTurnChangedFilesSummary(
            files: entries,
            turnID: turnID,
            undone: false,
            hasDocWorkspaceFiles: false,
            totalAddedLines: totalAdded,
            totalRemovedLines: totalRemoved,
            hasLineCounts: anyLineCount
        )
    }

    /// Matches a clicked changed file path against `GitDiffDocument.files` in the Inspector's Changes tab.
    public static func matchDiffFilePath(
        requestedRelPath: String,
        in diffFiles: [GitDiffFile]
    ) -> String? {
        let needle = requestedRelPath
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        guard !needle.isEmpty else { return nil }
        if let exact = diffFiles.first(where: { $0.newPath == needle || $0.oldPath == needle }) {
            return exact.newPath
        }
        let suffix = "/\(needle)"
        if let bySuffix = diffFiles.first(where: { $0.newPath.hasSuffix(suffix) || ($0.oldPath?.hasSuffix(suffix) == true) }) {
            return bySuffix.newPath
        }
        return nil
    }

    // MARK: - Private Helpers

    private struct DerivedAccumulator {
        let id: String
        let relPath: String
        let inWorktree: Bool
        let worktreeBranch: String?
        var toolNames: [String] = []
        var hasFullWrite: Bool = false
        var addedLines: Int = 0
        var removedLines: Int = 0
        var hasLineStat: Bool = false
    }

    private static func candidateFilePath(explicitFilePath: String?, input: [String: Any]) -> String? {
        if let explicitFilePath, !explicitFilePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return explicitFilePath
        }
        for key in ["file_path", "path", "TargetFile", "target_file", "notebook_path"] {
            if let value = input[key] as? String, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return value
            }
        }
        return nil
    }

    private static func extractBeforeAfterLineStat(
        toolName: String,
        input: [String: Any]
    ) -> (added: Int, removed: Int)? {
        if toolName == "Edit" {
            if let before = input["old_string"] as? String, let after = input["new_string"] as? String {
                return computeLineDiffStat(before: before, after: after)
            }
        }
        if toolName == "Write" {
            if let after = (input["content"] as? String) ?? (input["file_text"] as? String) {
                return computeLineDiffStat(before: "", after: after)
            }
        }
        if toolName == "write_file" {
            if let after = input["content"] as? String {
                return computeLineDiffStat(before: "", after: after)
            }
        }
        if toolName == "write_to_file" || toolName == "write" {
            if let after = (input["CodeContent"] as? String) ?? (input["content"] as? String) ?? (input["file_text"] as? String) {
                return computeLineDiffStat(before: "", after: after)
            }
        }
        if toolName == "replace_file_content" || toolName == "edit" {
            let before = (input["TargetContent"] as? String) ?? (input["old_string"] as? String) ?? (input["oldText"] as? String)
            let after = (input["ReplacementContent"] as? String) ?? (input["new_string"] as? String) ?? (input["newText"] as? String)
            if let before, let after {
                return computeLineDiffStat(before: before, after: after)
            }
        }
        if toolName == "edit_file", let edits = input["edits"] as? [[String: Any]] {
            var totalAdd = 0
            var totalRem = 0
            var matched = false
            for e in edits {
                if let oldText = e["oldText"] as? String, let newText = e["newText"] as? String {
                    let s = computeLineDiffStat(before: oldText, after: newText)
                    totalAdd += s.added
                    totalRem += s.removed
                    matched = true
                }
            }
            if matched { return (totalAdd, totalRem) }
        }
        if toolName == "MultiEdit", let edits = input["edits"] as? [[String: Any]] {
            var totalAdd = 0
            var totalRem = 0
            var matched = false
            for e in edits {
                if let oldText = e["old_string"] as? String, let newText = e["new_string"] as? String {
                    let s = computeLineDiffStat(before: oldText, after: newText)
                    totalAdd += s.added
                    totalRem += s.removed
                    matched = true
                }
            }
            if matched { return (totalAdd, totalRem) }
        }
        if toolName == "multi_replace_file_content", let chunks = input["ReplacementChunks"] as? [[String: Any]] {
            var totalAdd = 0
            var totalRem = 0
            var matched = false
            for c in chunks {
                if let oldText = c["TargetContent"] as? String, let newText = c["ReplacementContent"] as? String {
                    let s = computeLineDiffStat(before: oldText, after: newText)
                    totalAdd += s.added
                    totalRem += s.removed
                    matched = true
                }
            }
            if matched { return (totalAdd, totalRem) }
        }
        if toolName == "NotebookEdit", let after = input["new_source"] as? String {
            let before = (input["old_source"] as? String) ?? ""
            return computeLineDiffStat(before: before, after: after)
        }
        if let rawDiff = input["_diff"] as? [String: Any],
           let before = rawDiff["before"] as? String,
           let after = rawDiff["after"] as? String {
            return computeLineDiffStat(before: before, after: after)
        }
        return nil
    }

    private static func countUnifiedHunkLines(
        _ bodyLines: [String],
        mode: PatchSectionMode
    ) -> (added: Int, removed: Int)? {
        var added = 0
        var removed = 0
        var sawLine = false
        for line in bodyLines {
            if line.hasPrefix("@@")
                || line == "*** End of File"
                || line.hasPrefix("\\ No newline")
                || line.hasPrefix("+++ ")
                || line.hasPrefix("--- ") {
                continue
            }
            if line.hasPrefix("+") {
                sawLine = true
                added += 1
            } else if line.hasPrefix("-") {
                sawLine = true
                removed += 1
            } else if line.hasPrefix(" ") {
                sawLine = true
            } else if mode == .add {
                sawLine = true
                added += 1
            }
        }
        guard sawLine else { return nil }
        return (mode == .delete ? 0 : added, mode == .add ? 0 : removed)
    }

    private static func stripPrefix(_ line: String, _ prefix: String) -> String? {
        guard line.hasPrefix(prefix) else { return nil }
        let rest = String(line.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
        return rest.isEmpty ? nil : rest
    }

    private static func stripMacPrivatePrefix(_ path: String) -> String {
        for sub in ["/var", "/tmp", "/etc"] {
            let priv = "/private\(sub)"
            if path == priv { return sub }
            if path.hasPrefix("\(priv)/") {
                return String(path.dropFirst("/private".count))
            }
        }
        return path
    }

    private static func normalizeRoot(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        var norm = stripMacPrivatePrefix(trimmed.replacingOccurrences(of: "\\", with: "/"))
        while norm.count > 1 && norm.hasSuffix("/") {
            norm.removeLast()
        }
        return norm
    }

    private static func isAbsolute(_ path: String) -> Bool {
        if path.hasPrefix("/") { return true }
        // Windows drive prefix (e.g. C:/...)
        if path.count >= 3 {
            let chars = Array(path.prefix(3))
            if chars[0].isLetter && chars[1] == ":" && chars[2] == "/" {
                return true
            }
        }
        return false
    }

    private static func detectWorktreeBranch(in normRoot: String) -> String? {
        let marker = "/.worktrees/"
        guard let range = normRoot.range(of: marker, options: .backwards) else { return nil }
        let tail = normRoot[range.upperBound...]
        let branch = tail.split(separator: "/").first.map(String.init)
        return (branch?.isEmpty == false) ? branch : nil
    }

    private static func cleanRelativeSegments(_ raw: String) -> String? {
        var segments: [String] = []
        for part in raw.split(separator: "/", omittingEmptySubsequences: false) {
            if part.isEmpty || part == "." { continue }
            if part == ".." { return nil }
            segments.append(String(part))
        }
        guard !segments.isEmpty else { return nil }
        if ignoredTopSegments.contains(segments[0]) {
            return nil
        }
        return segments.joined(separator: "/")
    }
}
