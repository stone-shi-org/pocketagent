import Foundation

// MARK: - Composer `@` File Mentions Engine (PA-441 Part 2)
//
// Foundation-only (`PocketAgentCore`, reusable across macOS, iOS, and iPadOS).
// Exact parity with `mentionFragment`, `formatMentionInsertion`, `applyMentionPick`,
// and `filterWorkspaceFiles` in `apps/web/src/components/PromptBox.tsx`, reusing
// PA-395 (`WorkspaceFilePathValidator`) and PA-402 (`NativeDocWorkspacePathPolicy`)
// containment rules.

public enum NativeFileMentionLimits {
    /// Cap `@mention` suggestions so large repos/vaults stay compact (`MAX_MENTION_RESULTS = 8` in PromptBox.tsx).
    public static let maxResults = 8
    /// Maximum workspace files fetched per session for in-memory `@` filtering.
    public static let maxWorkspaceFilesFetched = 500
}

public enum NativeFileMentionEngine {
    /// Returns the trailing `@<fragment>` (with optional opening quote `@"<fragment>`)
    /// when the composer text is at a file-mention trigger (`(?:^|\s)@"?([^\s@"]*)$`),
    /// or `nil` when not mentioning a file (e.g. email addresses like `a@b.com` or after
    /// trailing whitespace).
    public static func mentionFragment(in text: String) -> String? {
        guard !text.isEmpty else { return nil }
        guard let match = trailingMentionRange(in: text) else { return nil }
        return String(text[match.fragmentRange])
    }

    /// Formats a picked workspace file path for insertion into the composer
    /// (exact match with `formatMentionInsertion` in `PromptBox.tsx`):
    /// - Paths without whitespace stay bare: `@Sources/App.swift `
    /// - Paths containing whitespace are quoted: `@"Meeting Notes/Q4 Plan.md" `
    public static func formatMentionInsertion(filePath: String) -> String {
        if filePath.rangeOfCharacter(from: .whitespacesAndNewlines) != nil {
            return "@\"\(filePath)\" "
        }
        return "@\(filePath) "
    }

    /// Replaces the trailing `@<fragment>` in `composerText` with the formatted mention,
    /// preserving any leading whitespace (exact match with `applyMentionPick` in `PromptBox.tsx`).
    public static func applyMentionPick(composerText: String, filePath: String) -> String {
        guard let match = trailingMentionRange(in: composerText) else {
            return composerText
        }
        let formatted = formatMentionInsertion(filePath: filePath)
        var result = composerText
        result.replaceSubrange(match.atRange, with: formatted)
        return result
    }

    /// Filters workspace file paths against `@<fragment>` (exact match with
    /// `filterWorkspaceFiles` in `PromptBox.tsx`):
    /// 1. Empty fragment returns the first `maxResults` entries.
    /// 2. Case-insensitive prefix matches (full path or basename) sort ahead of
    ///    substring matches, preserving server order within each bucket.
    public static func filterWorkspaceFiles(
        _ files: [String],
        fragment: String,
        maxResults: Int = NativeFileMentionLimits.maxResults
    ) -> [String] {
        let cap = max(0, maxResults)
        guard cap > 0, !files.isEmpty else { return [] }
        let needle = fragment.lowercased()
        if needle.isEmpty {
            return Array(files.prefix(cap))
        }

        var starts: [String] = []
        var contains: [String] = []
        for file in files {
            let lower = file.lowercased()
            let base: String
            if let slash = lower.lastIndex(of: "/") {
                base = String(lower[lower.index(after: slash)...])
            } else {
                base = lower
            }
            if lower.hasPrefix(needle) || base.hasPrefix(needle) {
                starts.append(file)
            } else if lower.contains(needle) {
                contains.append(file)
            }
        }
        return Array((starts + contains).prefix(cap))
    }

    /// Filters and validates recursive workspace entries returned by
    /// `GET /api/sessions/:id/files` or `GET /api/workspaces/files` using
    /// `WorkspaceFilePathValidator` containment rules. Files only; deduplicated.
    public static func sanitizeWorkspaceFileList(
        _ entries: [WorkspaceFileEntryDTO],
        limit: Int = NativeFileMentionLimits.maxWorkspaceFilesFetched
    ) -> [String] {
        var seen: Set<String> = []
        var out: [String] = []
        out.reserveCapacity(min(entries.count, limit))
        for entry in entries {
            guard entry.kind == .file else { continue }
            guard let clean = WorkspaceFilePathValidator.validateRelativePath(entry.path, allowEmpty: false) else {
                continue
            }
            if seen.insert(clean).inserted {
                out.append(clean)
                if out.count >= limit { break }
            }
        }
        return out
    }

    /// Filters and validates file entries returned by `GET /api/doc-workspaces/:id/files`
    /// using `NativeDocWorkspacePathPolicy` containment rules. Files only; deduplicated.
    public static func sanitizeDocWorkspaceFilePaths(
        _ rawEntries: [[String: Any]],
        limit: Int = NativeFileMentionLimits.maxWorkspaceFilesFetched
    ) -> [String] {
        var seen: Set<String> = []
        var out: [String] = []
        out.reserveCapacity(min(rawEntries.count, limit))
        for raw in rawEntries {
            if (raw["isDir"] as? Bool) == true { continue }
            guard let rawPath = raw["path"] as? String,
                  let clean = NativeDocWorkspacePathPolicy.sanitizeRelativePath(rawPath) else {
                continue
            }
            if seen.insert(clean).inserted {
                out.append(clean)
                if out.count >= limit { break }
            }
        }
        return out
    }

    // MARK: - Private Trigger Scanner

    private struct TrailingMentionMatch {
        /// Range starting at the `@` character through the end of `text`.
        let atRange: Range<String.Index>
        /// Range of the fragment after `@` (and optional opening `"`) through the end of `text`.
        let fragmentRange: Range<String.Index>
    }

    /// Matches `(?:^|\s)@"?([^\s@"]*)$` without regex backtracking.
    private static func trailingMentionRange(in text: String) -> TrailingMentionMatch? {
        var cursor = text.endIndex
        while cursor > text.startIndex {
            let prev = text.index(before: cursor)
            let ch = text[prev]
            if ch == "@" {
                // `@` must be at the start of text or immediately preceded by whitespace.
                if prev > text.startIndex {
                    let beforeAt = text[text.index(before: prev)]
                    guard isWhitespace(beforeAt) else { return nil }
                }
                var fragStart = text.index(after: prev)
                if fragStart < text.endIndex && text[fragStart] == "\"" {
                    fragStart = text.index(after: fragStart)
                }
                // Verify no quote or whitespace exists inside the fragment.
                var scan = fragStart
                while scan < text.endIndex {
                    let c = text[scan]
                    if c == "\"" || c == "@" || isWhitespace(c) {
                        return nil
                    }
                    scan = text.index(after: scan)
                }
                return TrailingMentionMatch(
                    atRange: prev..<text.endIndex,
                    fragmentRange: fragStart..<text.endIndex
                )
            }
            if isWhitespace(ch) {
                return nil
            }
            if ch == "\"" {
                // Allow ONLY a single opening quote immediately following `@`.
                if prev > text.startIndex, text[text.index(before: prev)] == "@" {
                    cursor = prev
                    continue
                }
                return nil
            }
            cursor = prev
        }
        return nil
    }

    private static func isWhitespace(_ ch: Character) -> Bool {
        ch.unicodeScalars.allSatisfy { CharacterSet.whitespacesAndNewlines.contains($0) }
    }
}
