import Foundation

// MARK: - Native Notes PKM Navigation & Git Sync Models (PA-458)

/// Sidebar switcher mode for the Native Notes browser (`Files | Tags`).
public enum NativeNotesSidebarMode: String, CaseIterable, Identifiable, Equatable, Hashable, Sendable {
    case files
    case tags

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .files: return "Files"
        case .tags: return "Tags"
        }
    }
}

// MARK: - Backlinks & Local Links (`GET .../backlinks`, `GET .../links`)

public enum NativeNoteBacklinkSyntax: String, Codable, Equatable, Hashable, Sendable {
    case wikilink
    case markdown
}

public struct NativeNoteBacklinkMatch: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let line: Int
    public let context: String
    public let matchStart: Int
    public let matchEnd: Int
    public let rawText: String
    public let syntax: NativeNoteBacklinkSyntax
    public let isEmbed: Bool
    public let heading: String?
    public let blockRef: String?
    public let displayText: String?

    public init(
        line: Int,
        context: String,
        matchStart: Int,
        matchEnd: Int,
        rawText: String,
        syntax: NativeNoteBacklinkSyntax = .wikilink,
        isEmbed: Bool = false,
        heading: String? = nil,
        blockRef: String? = nil,
        displayText: String? = nil,
        occurrenceIndex: Int = 0
    ) {
        self.id = "L\(line):\(matchStart)-\(matchEnd):\(occurrenceIndex)"
        self.line = max(1, line)
        self.context = context
        self.matchStart = max(0, matchStart)
        self.matchEnd = max(self.matchStart, matchEnd)
        self.rawText = rawText
        self.syntax = syntax
        self.isEmbed = isEmbed
        self.heading = heading
        self.blockRef = blockRef
        self.displayText = displayText
    }
}

public struct NativeNoteBacklinkFileGroup: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { sourcePath }
    public let sourcePath: String
    public let sourceTitle: String
    public let sourceVersion: String
    public let matches: [NativeNoteBacklinkMatch]

    public init(
        sourcePath: String,
        sourceTitle: String,
        sourceVersion: String = "",
        matches: [NativeNoteBacklinkMatch]
    ) {
        self.sourcePath = sourcePath
        self.sourceTitle = sourceTitle
        self.sourceVersion = sourceVersion
        self.matches = matches
    }
}

public struct NativeNoteUnlinkedMentionMatch: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let line: Int
    public let context: String
    public let matchStart: Int
    public let matchEnd: Int
    public let matchedText: String
    public let matchedTerm: String

    public init(
        line: Int,
        context: String,
        matchStart: Int,
        matchEnd: Int,
        matchedText: String,
        matchedTerm: String,
        occurrenceIndex: Int = 0
    ) {
        self.id = "U\(line):\(matchStart)-\(matchEnd):\(occurrenceIndex)"
        self.line = max(1, line)
        self.context = context
        self.matchStart = max(0, matchStart)
        self.matchEnd = max(self.matchStart, matchEnd)
        self.matchedText = matchedText
        self.matchedTerm = matchedTerm
    }
}

public struct NativeNoteUnlinkedMentionFileGroup: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { sourcePath }
    public let sourcePath: String
    public let sourceTitle: String
    public let sourceVersion: String
    public let matches: [NativeNoteUnlinkedMentionMatch]

    public init(
        sourcePath: String,
        sourceTitle: String,
        sourceVersion: String = "",
        matches: [NativeNoteUnlinkedMentionMatch]
    ) {
        self.sourcePath = sourcePath
        self.sourceTitle = sourceTitle
        self.sourceVersion = sourceVersion
        self.matches = matches
    }
}

public struct NativeNoteBacklinksSnapshot: Equatable, Sendable {
    public let vaultID: String
    public let targetPath: String
    public let targetTitle: String
    public let aliases: [String]
    public let linkedCount: Int
    public let linkedFileCount: Int
    public let unlinkedCount: Int
    public let unlinkedFileCount: Int
    public let linked: [NativeNoteBacklinkFileGroup]
    public let unlinked: [NativeNoteUnlinkedMentionFileGroup]

    public init(
        vaultID: String,
        targetPath: String,
        targetTitle: String,
        aliases: [String] = [],
        linkedCount: Int,
        linkedFileCount: Int,
        unlinkedCount: Int,
        unlinkedFileCount: Int,
        linked: [NativeNoteBacklinkFileGroup],
        unlinked: [NativeNoteUnlinkedMentionFileGroup]
    ) {
        self.vaultID = vaultID
        self.targetPath = targetPath
        self.targetTitle = targetTitle
        self.aliases = aliases
        self.linkedCount = max(0, linkedCount)
        self.linkedFileCount = max(0, linkedFileCount)
        self.unlinkedCount = max(0, unlinkedCount)
        self.unlinkedFileCount = max(0, unlinkedFileCount)
        self.linked = linked
        self.unlinked = unlinked
    }

    public var totalMentionCount: Int {
        linkedCount + unlinkedCount
    }
}

public struct NativeNoteLocalLinkNode: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public let path: String
    public let title: String
    public let count: Int

    public init(path: String, title: String, count: Int) {
        self.path = path
        self.title = title
        self.count = max(1, count)
    }
}

public struct NativeNoteLocalLinksSnapshot: Equatable, Sendable {
    public let vaultID: String
    public let targetPath: String
    public let targetTitle: String
    public let incoming: [NativeNoteLocalLinkNode]
    public let outgoing: [NativeNoteLocalLinkNode]

    public init(
        vaultID: String,
        targetPath: String,
        targetTitle: String,
        incoming: [NativeNoteLocalLinkNode],
        outgoing: [NativeNoteLocalLinkNode]
    ) {
        self.vaultID = vaultID
        self.targetPath = targetPath
        self.targetTitle = targetTitle
        self.incoming = incoming
        self.outgoing = outgoing
    }

    public var outgoingCount: Int { outgoing.count }
    public var incomingCount: Int { incoming.count }
}

// MARK: - Tags Tree (`GET .../tags`, mirrors `apps/web/src/notes/tag-tree.ts`)

public struct NativeVaultTagItem: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { tag }
    public let tag: String
    public let count: Int
    public let directCount: Int
    public let occurrenceCount: Int

    public init(tag: String, count: Int, directCount: Int = 0, occurrenceCount: Int = 0) {
        self.tag = tag
        self.count = max(0, count)
        self.directCount = max(0, directCount)
        self.occurrenceCount = max(0, occurrenceCount)
    }
}

public struct NativeVaultTagsSnapshot: Equatable, Sendable {
    public let vaultID: String
    public let tags: [NativeVaultTagItem]
    public let filteredTag: String?
    public let matchingPaths: [String]

    public init(
        vaultID: String,
        tags: [NativeVaultTagItem],
        filteredTag: String? = nil,
        matchingPaths: [String] = []
    ) {
        self.vaultID = vaultID
        self.tags = tags
        self.filteredTag = filteredTag
        self.matchingPaths = matchingPaths
    }
}

public struct NativeTagTreeNode: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { fullTag }
    public let segment: String
    public let fullTag: String
    public let count: Int
    public let directCount: Int
    public let occurrenceCount: Int
    public let children: [NativeTagTreeNode]

    public init(
        segment: String,
        fullTag: String,
        count: Int,
        directCount: Int = 0,
        occurrenceCount: Int = 0,
        children: [NativeTagTreeNode] = []
    ) {
        self.segment = segment
        self.fullTag = fullTag
        self.count = max(0, count)
        self.directCount = max(0, directCount)
        self.occurrenceCount = max(0, occurrenceCount)
        self.children = children
    }
}

public enum NativeTagSortMode: String, CaseIterable, Identifiable, Equatable, Hashable, Sendable {
    case count
    case name

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .count: return "Count"
        case .name: return "A–Z"
        }
    }
}

/// Pure Swift port of `apps/web/src/notes/tag-tree.ts`.
public enum NativeTagTreeBuilder {
    public static func normalizeTag(_ raw: String) -> String? {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasPrefix("#") {
            cleaned.removeFirst()
        }
        cleaned = cleaned.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
        guard !cleaned.isEmpty,
              cleaned.utf8.count <= 256,
              cleaned.rangeOfCharacter(from: .controlCharacters) == nil,
              cleaned.rangeOfCharacter(from: .newlines) == nil else {
            return nil
        }
        let segments = cleaned.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard !segments.isEmpty else { return nil }
        return segments.joined(separator: "/")
    }

    public static func buildTree(
        from tags: [NativeVaultTagItem],
        sortBy: NativeTagSortMode = .count
    ) -> [NativeTagTreeNode] {
        final class MutableTagNode {
            let segment: String
            let fullTag: String
            var count: Int
            var directCount: Int
            var occurrenceCount: Int
            var children: [MutableTagNode] = []

            init(
                segment: String,
                fullTag: String,
                count: Int = 0,
                directCount: Int = 0,
                occurrenceCount: Int = 0
            ) {
                self.segment = segment
                self.fullTag = fullTag
                self.count = count
                self.directCount = directCount
                self.occurrenceCount = occurrenceCount
            }

            func freeze(sortBy: NativeTagSortMode) -> NativeTagTreeNode {
                let sortedChildren = children
                    .map { $0.freeze(sortBy: sortBy) }
                    .sorted { lhs, rhs in
                        if sortBy == .count && lhs.count != rhs.count {
                            return lhs.count > rhs.count
                        }
                        return lhs.segment.localizedStandardCompare(rhs.segment) == .orderedAscending
                    }
                return NativeTagTreeNode(
                    segment: segment,
                    fullTag: fullTag,
                    count: count,
                    directCount: directCount,
                    occurrenceCount: occurrenceCount,
                    children: sortedChildren
                )
            }
        }

        var byFull: [String: MutableTagNode] = [:]
        var roots: [MutableTagNode] = []

        let ordered = tags.compactMap { item -> NativeVaultTagItem? in
            guard let normalized = normalizeTag(item.tag) else { return nil }
            return NativeVaultTagItem(
                tag: normalized,
                count: item.count,
                directCount: item.directCount,
                occurrenceCount: item.occurrenceCount
            )
        }.sorted { lhs, rhs in
            let dl = lhs.tag.split(separator: "/").count
            let dr = rhs.tag.split(separator: "/").count
            if dl != dr { return dl < dr }
            return lhs.tag < rhs.tag
        }

        func ensureNode(_ fullTag: String, item: NativeVaultTagItem? = nil) -> MutableTagNode {
            if let existing = byFull[fullTag] {
                if let item {
                    existing.count = item.count
                    existing.directCount = item.directCount
                    existing.occurrenceCount = item.occurrenceCount
                }
                return existing
            }
            let slash = fullTag.lastIndex(of: "/")
            let segment = slash.map { String(fullTag[fullTag.index(after: $0)...]) } ?? fullTag
            let node = MutableTagNode(
                segment: segment,
                fullTag: fullTag,
                count: item?.count ?? 0,
                directCount: item?.directCount ?? 0,
                occurrenceCount: item?.occurrenceCount ?? 0
            )
            byFull[fullTag] = node
            if let slash {
                let parentTag = String(fullTag[..<slash])
                let parent = ensureNode(parentTag)
                parent.children.append(node)
            } else {
                roots.append(node)
            }
            return node
        }

        for item in ordered {
            _ = ensureNode(item.tag, item: item)
        }

        return roots
            .map { $0.freeze(sortBy: sortBy) }
            .sorted { lhs, rhs in
                if sortBy == .count && lhs.count != rhs.count {
                    return lhs.count > rhs.count
                }
                return lhs.segment.localizedStandardCompare(rhs.segment) == .orderedAscending
            }
    }

    public static func filterTree(
        _ nodes: [NativeTagTreeNode],
        query rawQuery: String
    ) -> [NativeTagTreeNode] {
        var needle = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        while needle.hasPrefix("#") {
            needle.removeFirst()
        }
        needle = needle.lowercased()
        guard !needle.isEmpty else { return nodes }

        func visit(_ list: [NativeTagTreeNode]) -> [NativeTagTreeNode] {
            var out: [NativeTagTreeNode] = []
            for node in list {
                let selfMatches = node.fullTag.lowercased().contains(needle)
                let matchingChildren = visit(node.children)
                if selfMatches || !matchingChildren.isEmpty {
                    out.append(NativeTagTreeNode(
                        segment: node.segment,
                        fullTag: node.fullTag,
                        count: node.count,
                        directCount: node.directCount,
                        occurrenceCount: node.occurrenceCount,
                        children: (selfMatches && matchingChildren.isEmpty) ? node.children : matchingChildren
                    ))
                }
            }
            return out
        }

        return visit(nodes)
    }
}

// MARK: - Vault Index & Fuzzy Quick Switcher (`GET .../index/notes`, mirrors `apps/web/src/notes/fuzzy-match.ts`)

public struct NativeVaultIndexNote: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public let path: String
    public let title: String
    public let aliases: [String]
    public let tags: [String]
    public let isMarkdown: Bool
    public let mtimeMs: Double

    public init(
        path: String,
        title: String,
        aliases: [String] = [],
        tags: [String] = [],
        isMarkdown: Bool = true,
        mtimeMs: Double = 0
    ) {
        self.path = path
        self.title = title
        self.aliases = aliases
        self.tags = tags
        self.isMarkdown = isMarkdown
        self.mtimeMs = mtimeMs
    }
}

public struct NativeFuzzyScoreResult: Equatable, Hashable, Sendable {
    public let score: Double
    public let indices: [Int]

    public init(score: Double, indices: [Int]) {
        self.score = score
        self.indices = indices
    }
}

public enum NativeQuickSwitcherMatchedField: String, Equatable, Hashable, Sendable {
    case title
    case alias
    case path
    case recent
}

public struct NativeQuickSwitcherMatch: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { note.path }
    public let note: NativeVaultIndexNote
    public let score: Double
    public let matchedField: NativeQuickSwitcherMatchedField
    public let matchedAlias: String?
    public let titleIndices: [Int]
    public let aliasIndices: [Int]
    public let pathIndices: [Int]

    public init(
        note: NativeVaultIndexNote,
        score: Double,
        matchedField: NativeQuickSwitcherMatchedField,
        matchedAlias: String? = nil,
        titleIndices: [Int] = [],
        aliasIndices: [Int] = [],
        pathIndices: [Int] = []
    ) {
        self.note = note
        self.score = score
        self.matchedField = matchedField
        self.matchedAlias = matchedAlias
        self.titleIndices = titleIndices
        self.aliasIndices = aliasIndices
        self.pathIndices = pathIndices
    }
}

/// Pure Swift port of `apps/web/src/notes/fuzzy-match.ts` for Vault Quick Switcher (`⌘O`).
public enum NativeNotesFuzzyMatcher {
    private static func isBoundaryChar(_ ch: Character) -> Bool {
        ch == "/" || ch == "\\" || ch == "-" || ch == "_" || ch == " " || ch == "."
    }

    private static func isASCIIUpper(_ ch: Character) -> Bool {
        guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
        return scalar.value >= 65 && scalar.value <= 90
    }

    private static func isASCIILower(_ ch: Character) -> Bool {
        guard let scalar = ch.unicodeScalars.first, ch.unicodeScalars.count == 1 else { return false }
        return scalar.value >= 97 && scalar.value <= 122
    }

    /// Computes a fuzzy subsequence match of `needleRaw` inside `haystack`.
    /// Returns `nil` when `needle` is not a subsequence of `haystack`.
    public static func fuzzyMatchString(_ needleRaw: String, in haystack: String) -> NativeFuzzyScoreResult? {
        let needleChars = Array(needleRaw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
        if needleChars.isEmpty {
            return NativeFuzzyScoreResult(score: 0, indices: [])
        }
        guard !haystack.isEmpty else { return nil }

        let hayChars = Array(haystack)
        let hayLowerChars = hayChars.map { Character(String($0).lowercased()) }
        let nLen = needleChars.count
        let hLen = hayLowerChars.count
        guard nLen <= hLen else { return nil }

        // Fast exact / prefix / contiguous substring check.
        if let exactSubIdx = findContiguousIndex(needleChars, in: hayLowerChars) {
            let indices = Array(exactSubIdx..<(exactSubIdx + nLen))
            var score = Double(nLen) * 16.0
            if exactSubIdx == 0 && nLen == hLen {
                score += 120.0
            } else if exactSubIdx == 0 {
                score += 75.0
            } else if isBoundaryChar(hayChars[exactSubIdx - 1]) {
                score += 55.0
            } else {
                score += 25.0
            }
            score -= min(30.0, Double(hLen - nLen) * 0.5)
            return NativeFuzzyScoreResult(score: score, indices: indices)
        }

        // Greedy best-boundary subsequence DP.
        var indices: [Int] = []
        indices.reserveCapacity(nLen)
        var qi = 0
        var score = 0.0
        var prevIdx = -1
        var consecutive = 0

        var hi = 0
        while hi < hLen && qi < nLen {
            if hayLowerChars[hi] != needleChars[qi] {
                hi += 1
                continue
            }

            var chosen = hi
            if hi > 0 && !isBoundaryChar(hayChars[hi - 1]) && prevIdx != hi - 1 {
                let alt = findNextBoundaryMatch(
                    hayChars: hayChars,
                    hayLowerChars: hayLowerChars,
                    needleChars: needleChars,
                    qi: qi,
                    fromIdx: hi + 1
                )
                if alt != -1 {
                    chosen = alt
                    hi = alt
                }
            }

            indices.append(chosen)
            var charScore = 8.0
            if chosen == 0 {
                charScore += 18.0
            } else if isBoundaryChar(hayChars[chosen - 1]) {
                charScore += 14.0
            } else if isASCIIUpper(hayChars[chosen]) && isASCIILower(hayChars[chosen - 1]) {
                charScore += 10.0
            }

            if prevIdx != -1 && chosen == prevIdx + 1 {
                consecutive += 1
                charScore += min(18.0, Double(consecutive) * 6.0)
            } else {
                consecutive = 0
                if prevIdx != -1 {
                    charScore -= min(8.0, Double(chosen - prevIdx - 1) * 0.6)
                }
            }

            score += charScore
            prevIdx = chosen
            qi += 1
            hi += 1
        }

        guard qi == nLen else { return nil }
        score -= min(25.0, Double(hLen - nLen) * 0.35)
        return NativeFuzzyScoreResult(score: score, indices: indices)
    }

    /// Ranks vault notes by fuzzy match across title, frontmatter aliases, and path.
    /// On an empty query, recent notes appear first followed by Markdown notes sorted by mtime desc.
    public static func rankNotes(
        _ notes: [NativeVaultIndexNote],
        query queryRaw: String,
        recentPaths: [String] = [],
        limit: Int = 60
    ) -> [NativeQuickSwitcherMatch] {
        let clampedLimit = max(1, limit)
        let query = queryRaw.trimmingCharacters(in: .whitespacesAndNewlines)
        var recentRank: [String: Int] = [:]
        for (idx, path) in recentPaths.enumerated() where recentRank[path] == nil {
            recentRank[path] = idx
        }

        if query.isEmpty {
            let ordered = notes.sorted { a, b in
                let ra = recentRank[a.path]
                let rb = recentRank[b.path]
                if let ra, let rb { return ra < rb }
                if ra != nil { return true }
                if rb != nil { return false }
                if a.isMarkdown != b.isMarkdown { return a.isMarkdown }
                if a.mtimeMs != b.mtimeMs { return a.mtimeMs > b.mtimeMs }
                return a.path.localizedStandardCompare(b.path) == .orderedAscending
            }
            return ordered.prefix(clampedLimit).map { note in
                NativeQuickSwitcherMatch(
                    note: note,
                    score: 0,
                    matchedField: .recent
                )
            }
        }

        let tokens = query.split(whereSeparator: { $0.isWhitespace }).map(String.init).filter { !$0.isEmpty }
        var scored: [NativeQuickSwitcherMatch] = []

        for note in notes {
            let fullTitle = fuzzyMatchString(query, in: note.title)
            var bestAlias: (alias: String, res: NativeFuzzyScoreResult)?
            for alias in note.aliases {
                if let r = fuzzyMatchString(query, in: alias),
                   bestAlias == nil || r.score > bestAlias!.res.score {
                    bestAlias = (alias, r)
                }
            }
            let fullPath = fuzzyMatchString(query, in: note.path)

            var bestScore = -Double.infinity
            var matchedField: NativeQuickSwitcherMatchedField = .path
            var matchedAlias: String?
            var titleIndices: [Int] = []
            var aliasIndices: [Int] = []
            var pathIndices: [Int] = []

            if let fullTitle {
                let s = fullTitle.score * 1.35 + (note.isMarkdown ? 15.0 : 0.0)
                if s > bestScore {
                    bestScore = s
                    matchedField = .title
                    matchedAlias = nil
                    titleIndices = fullTitle.indices
                    aliasIndices = []
                    pathIndices = []
                }
            }
            if let bestAlias {
                let s = bestAlias.res.score * 1.25 + (note.isMarkdown ? 12.0 : 0.0)
                if s > bestScore {
                    bestScore = s
                    matchedField = .alias
                    matchedAlias = bestAlias.alias
                    titleIndices = []
                    aliasIndices = bestAlias.res.indices
                    pathIndices = []
                }
            }
            if let fullPath {
                let s = fullPath.score + (note.isMarkdown ? 10.0 : 0.0)
                if s > bestScore {
                    bestScore = s
                    matchedField = .path
                    matchedAlias = nil
                    titleIndices = []
                    aliasIndices = []
                    pathIndices = fullPath.indices
                }
            }

            // Multi-token fallback across title, alias, and path.
            if bestScore == -Double.infinity && tokens.count > 1 {
                var tokenSum = 0.0
                var allMatched = true
                var tTitle: [[Int]] = []
                var tAlias: [[Int]] = []
                var tPath: [[Int]] = []
                var pickedAlias: String?

                for tok in tokens {
                    let tm = fuzzyMatchString(tok, in: note.title)
                    var am: (alias: String, res: NativeFuzzyScoreResult)?
                    for alias in note.aliases {
                        if let r = fuzzyMatchString(tok, in: alias),
                           am == nil || r.score > am!.res.score {
                            am = (alias, r)
                        }
                    }
                    let pm = fuzzyMatchString(tok, in: note.path)
                    if tm == nil && am == nil && pm == nil {
                        allMatched = false
                        break
                    }
                    let ts = tm.map { $0.score * 1.3 } ?? -Double.infinity
                    let asScore = am.map { $0.res.score * 1.2 } ?? -Double.infinity
                    let ps = pm?.score ?? -Double.infinity
                    if ts >= asScore && ts >= ps, let tm {
                        tokenSum += ts
                        tTitle.append(tm.indices)
                    } else if asScore >= ps, let am {
                        tokenSum += asScore
                        if pickedAlias == nil { pickedAlias = am.alias }
                        if pickedAlias == am.alias { tAlias.append(am.res.indices) }
                    } else if let pm {
                        tokenSum += ps
                        tPath.append(pm.indices)
                    }
                }

                if allMatched {
                    bestScore = tokenSum + (note.isMarkdown ? 8.0 : 0.0)
                    titleIndices = mergeHighlightIndices(tTitle)
                    aliasIndices = mergeHighlightIndices(tAlias)
                    pathIndices = mergeHighlightIndices(tPath)
                    matchedAlias = pickedAlias
                    matchedField = !titleIndices.isEmpty ? .title : (pickedAlias != nil ? .alias : .path)
                }
            }

            guard bestScore != -Double.infinity else { continue }
            if let rIdx = recentRank[note.path] {
                bestScore += max(0.0, 8.0 - Double(rIdx) * 0.5)
            }

            scored.append(NativeQuickSwitcherMatch(
                note: note,
                score: bestScore,
                matchedField: matchedField,
                matchedAlias: matchedAlias,
                titleIndices: titleIndices,
                aliasIndices: aliasIndices,
                pathIndices: pathIndices
            ))
        }

        scored.sort { a, b in
            if a.score != b.score { return a.score > b.score }
            return a.note.path.localizedStandardCompare(b.note.path) == .orderedAscending
        }

        return Array(scored.prefix(clampedLimit))
    }

    public static func syntheticIndexNotes(
        from entries: [NativeVaultTreeEntry],
        aliasesByPath: [String: [String]] = [:]
    ) -> [NativeVaultIndexNote] {
        entries.compactMap { entry in
            guard !entry.isDir,
                  let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(entry.path) else {
                return nil
            }
            return NativeVaultIndexNote(
                path: cleanPath,
                title: NativeNotesPathPolicy.displayTitle(for: cleanPath),
                aliases: aliasesByPath[cleanPath] ?? [],
                tags: [],
                isMarkdown: NativeNotesPathPolicy.isMarkdownPath(cleanPath),
                mtimeMs: entry.mtimeMs
            )
        }
    }

    private static func findContiguousIndex(_ needle: [Character], in haystack: [Character]) -> Int? {
        let n = needle.count
        let h = haystack.count
        guard n > 0, n <= h else { return nil }
        for start in 0...(h - n) {
            var matched = true
            for k in 0..<n where haystack[start + k] != needle[k] {
                matched = false
                break
            }
            if matched { return start }
        }
        return nil
    }

    private static func findNextBoundaryMatch(
        hayChars: [Character],
        hayLowerChars: [Character],
        needleChars: [Character],
        qi: Int,
        fromIdx: Int
    ) -> Int {
        let ch = needleChars[qi]
        guard fromIdx < hayLowerChars.count else { return -1 }
        for i in fromIdx..<hayLowerChars.count {
            if hayLowerChars[i] != ch { continue }
            let atBoundary = isBoundaryChar(hayChars[i - 1])
                || (isASCIIUpper(hayChars[i]) && isASCIILower(hayChars[i - 1]))
            if !atBoundary { continue }
            var rem = qi + 1
            var j = i + 1
            while j < hayLowerChars.count && rem < needleChars.count {
                if hayLowerChars[j] == needleChars[rem] { rem += 1 }
                j += 1
            }
            if rem == needleChars.count { return i }
        }
        return -1
    }

    private static func mergeHighlightIndices(_ lists: [[Int]]) -> [Int] {
        var set: Set<Int> = []
        for list in lists {
            for idx in list { set.insert(idx) }
        }
        return set.sorted()
    }
}

// MARK: - 1-Tap Daily Note & Native Deep-Link Routing (`POST .../calendar/periodic-note`)

public enum NativePeriodicNoteKind: String, Codable, Equatable, Hashable, Sendable {
    case daily
    case weekly
    case monthly
    case yearly
}

public struct NativePeriodicNoteResult: Equatable, Hashable, Sendable {
    public let kind: NativePeriodicNoteKind
    public let date: String
    public let path: String
    public let exists: Bool
    public let created: Bool
    public let createdFromTemplate: Bool
    public let version: String?

    public init(
        kind: NativePeriodicNoteKind,
        date: String,
        path: String,
        exists: Bool,
        created: Bool,
        createdFromTemplate: Bool = false,
        version: String? = nil
    ) {
        self.kind = kind
        self.date = date
        self.path = path
        self.exists = exists
        self.created = created
        self.createdFromTemplate = createdFromTemplate
        self.version = version
    }
}

public enum NativeDailyNoteDateFormatter {
    /// Formats a `Date` as `YYYY-MM-DD` strictly in the Gregorian calendar for the supplied timezone.
    public static func isoDateString(for date: Date = Date(), timeZone: TimeZone = .current) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let comps = calendar.dateComponents([.year, .month, .day], from: date)
        let y = comps.year ?? 1970
        let m = comps.month ?? 1
        let d = comps.day ?? 1
        return String(format: "%04d-%02d-%02d", y, m, d)
    }

    public static func isValidIsoDate(_ raw: String) -> Bool {
        let chars = Array(raw)
        guard chars.count == 10, chars[4] == "-", chars[7] == "-" else { return false }
        let parts = raw.split(separator: "-")
        guard parts.count == 3,
              let y = Int(parts[0]), y >= 1900 && y <= 9999,
              let m = Int(parts[1]), (1...12).contains(m),
              let d = Int(parts[2]), (1...31).contains(d) else {
            return false
        }
        return true
    }
}

public struct NativeDailyNoteRouteTarget: Equatable, Hashable, Sendable {
    public let vaultID: String
    public let hostID: String?
    public let vaultName: String

    public init(vaultID: String, hostID: String?, vaultName: String) {
        self.vaultID = vaultID
        self.hostID = hostID
        self.vaultName = vaultName
    }
}

/// Pure routing policy determining whether `pocketagent://daily-note` (or `#/notes/<id>?date=today`)
/// should open today's daily note natively inside Fast-Path Notes rather than forcing WebView.
public enum NativeDailyNoteRoutingPolicy {
    public static func resolveNativeTarget(
        isFastPathEnabled: Bool,
        isLocked: Bool,
        requestedVaultID: String? = nil,
        requestedHostID: String? = nil,
        activeVault: NativeNoteVault? = nil,
        availableVaults: [FleetVaultItem] = [],
        hints: SharedCaptureHints? = nil,
        isHub: Bool = false
    ) -> NativeDailyNoteRouteTarget? {
        guard isFastPathEnabled,
              AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked) else {
            return nil
        }

        let cleanHost = requestedHostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveHost = (cleanHost?.isEmpty == false) ? cleanHost : (isHub ? (activeVault?.hostID ?? hints?.lastHostID) : nil)

        if let rawVault = requestedVaultID?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawVault.isEmpty,
           OfflineNoteRequestValidator.isValidOpaqueID(rawVault) {
            let matchingOnline = availableVaults.first {
                $0.vaultID == rawVault && (effectiveHost == nil || $0.hostID == effectiveHost)
            }
            if let matchingOnline {
                return NativeDailyNoteRouteTarget(
                    vaultID: matchingOnline.vaultID,
                    hostID: matchingOnline.hostID,
                    vaultName: matchingOnline.name
                )
            }
            let hintVaults = hints?.vaults(forHostID: isHub ? effectiveHost : nil) ?? []
            if let matchingHint = hintVaults.first(where: { $0.id == rawVault }) {
                return NativeDailyNoteRouteTarget(
                    vaultID: matchingHint.id,
                    hostID: isHub ? effectiveHost : nil,
                    vaultName: matchingHint.name
                )
            }
            return NativeDailyNoteRouteTarget(
                vaultID: rawVault,
                hostID: isHub ? effectiveHost : nil,
                vaultName: (activeVault?.vaultID == rawVault ? activeVault?.name : nil) ?? "Notes"
            )
        }

        if let activeVault,
           effectiveHost == nil || activeVault.hostID == effectiveHost {
            return NativeDailyNoteRouteTarget(
                vaultID: activeVault.vaultID,
                hostID: activeVault.hostID,
                vaultName: activeVault.name
            )
        }

        let hostScopedVaults: [FleetVaultItem]
        if let effectiveHost {
            let matching = availableVaults.filter { $0.hostID == effectiveHost }
            hostScopedVaults = matching.isEmpty ? availableVaults : matching
        } else {
            hostScopedVaults = availableVaults
        }

        if let lastHintVaultID = hints?.lastVaultID,
           let matched = hostScopedVaults.first(where: { $0.vaultID == lastHintVaultID }) {
            return NativeDailyNoteRouteTarget(
                vaultID: matched.vaultID,
                hostID: matched.hostID,
                vaultName: matched.name
            )
        }

        if let firstOnline = hostScopedVaults.first {
            return NativeDailyNoteRouteTarget(
                vaultID: firstOnline.vaultID,
                hostID: firstOnline.hostID,
                vaultName: firstOnline.name
            )
        }

        let hintVaults = hints?.vaults(forHostID: isHub ? effectiveHost : nil) ?? []
        if let lastHintVaultID = hints?.lastVaultID,
           let matchedHint = hintVaults.first(where: { $0.id == lastHintVaultID }) {
            return NativeDailyNoteRouteTarget(
                vaultID: matchedHint.id,
                hostID: isHub ? effectiveHost : nil,
                vaultName: matchedHint.name
            )
        }
        if let firstHint = hintVaults.first {
            return NativeDailyNoteRouteTarget(
                vaultID: firstHint.id,
                hostID: isHub ? effectiveHost : nil,
                vaultName: firstHint.name
            )
        }

        return nil
    }

    public struct NativeDailyNoteDispatchResult {
        public let target: NativeDailyNoteRouteTarget
        public let vaultSelection: FastPathTargetSelection
        public let notesStore: NativeNotesBrowserStore
        public let usedSessionTabPool: Bool

        public init(
            target: NativeDailyNoteRouteTarget,
            vaultSelection: FastPathTargetSelection,
            notesStore: NativeNotesBrowserStore,
            usedSessionTabPool: Bool
        ) {
            self.target = target
            self.vaultSelection = vaultSelection
            self.notesStore = notesStore
            self.usedSessionTabPool = usedSessionTabPool
        }
    }

    /// Dispatches `pocketagent://daily-note` (or `#/notes/<id>?date=today`) directly into
    /// Fast-Path Native Notes (`PA-458`). When `useSessionTabPool` is `true` (iPad wide/compact
    /// & macOS), reads `activeVault` from the active pooled notes store, opens/selects the
    /// vault's permanent Notes tab in `sessionTabStore`, and queues `requestDailyNoteOnAppear`
    /// on the exact pooled store that `IPadWideShellView` / `MacShellWindowView` renders.
    /// On iPhone (`useSessionTabPool == false`), falls back to `sessionTabStore.fallbackNotesStore`.
    @MainActor
    @discardableResult
    public static func dispatchNativeDailyNote(
        isFastPathEnabled: Bool,
        isLocked: Bool,
        requestedVaultID: String? = nil,
        requestedHostID: String? = nil,
        useSessionTabPool: Bool,
        sessionTabStore: MacSessionTabStore,
        fastPathRouter: FastPathRouter,
        availableVaults: [FleetVaultItem] = [],
        hints: SharedCaptureHints? = nil,
        isHub: Bool = false
    ) -> NativeDailyNoteDispatchResult? {
        let activeTarget = useSessionTabPool
            ? (sessionTabStore.activeTarget ?? fastPathRouter.selectedTarget)
            : fastPathRouter.selectedTarget
        let activeNotesStore = sessionTabStore.resolveNotesStore(
            for: activeTarget,
            useTabPool: useSessionTabPool
        )
        let activeVault: NativeNoteVault?
        if let loadedVault = activeNotesStore.activeVault {
            activeVault = loadedVault
        } else if case .notesVault(let vaultID, let hostID, let name, _) = activeTarget {
            activeVault = NativeNoteVault(vaultID: vaultID, name: name, hostID: hostID)
        } else {
            activeVault = nil
        }

        guard let target = resolveNativeTarget(
            isFastPathEnabled: isFastPathEnabled,
            isLocked: isLocked,
            requestedVaultID: requestedVaultID,
            requestedHostID: requestedHostID,
            activeVault: activeVault,
            availableVaults: availableVaults,
            hints: hints,
            isHub: isHub
        ) else {
            return nil
        }

        let vaultSelection = FastPathTargetSelection.notesVault(
            vaultID: target.vaultID,
            hostID: target.hostID,
            name: target.vaultName
        )

        if useSessionTabPool {
            _ = sessionTabStore.openPermanent(vaultSelection)
        }
        let targetStore = sessionTabStore.resolveNotesStore(
            for: vaultSelection,
            useTabPool: useSessionTabPool
        )
        targetStore.requestDailyNoteOnAppear(vaultID: target.vaultID, hostID: target.hostID)
        fastPathRouter.selectNativeTarget(vaultSelection)

        return NativeDailyNoteDispatchResult(
            target: target,
            vaultSelection: vaultSelection,
            notesStore: targetStore,
            usedSessionTabPool: useSessionTabPool
        )
    }
}

// MARK: - Git Sync Status & Conflicts (`GET/POST .../sync`, `PATCH .../vaults/:id`, `GET .../sync/conflicts`)

public enum NativeVaultSyncState: String, Codable, Equatable, Hashable, Sendable {
    case idle
    case syncing
    case paused
    case conflict
    case error
    case noRemote = "no_remote"
}

public enum NativeVaultSyncConflictFileStatus: String, Codable, Equatable, Hashable, Sendable {
    case modified
    case added
    case deleted
}

public struct NativeVaultSyncConflictFileSummary: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public let path: String
    public let localStatus: NativeVaultSyncConflictFileStatus
    public let remoteStatus: NativeVaultSyncConflictFileStatus
    public let isBinary: Bool

    public init(
        path: String,
        localStatus: NativeVaultSyncConflictFileStatus,
        remoteStatus: NativeVaultSyncConflictFileStatus,
        isBinary: Bool = false
    ) {
        self.path = path
        self.localStatus = localStatus
        self.remoteStatus = remoteStatus
        self.isBinary = isBinary
    }
}

public struct NativeVaultSyncConflictSummary: Equatable, Hashable, Sendable {
    public let detectedAt: Int64
    public let branch: String
    public let upstream: String
    public let localHeadSha: String
    public let remoteSha: String
    public let baseSha: String?
    public let files: [NativeVaultSyncConflictFileSummary]

    public init(
        detectedAt: Int64,
        branch: String,
        upstream: String,
        localHeadSha: String,
        remoteSha: String,
        baseSha: String? = nil,
        files: [NativeVaultSyncConflictFileSummary]
    ) {
        self.detectedAt = detectedAt
        self.branch = branch
        self.upstream = upstream
        self.localHeadSha = localHeadSha
        self.remoteSha = remoteSha
        self.baseSha = baseSha
        self.files = files
    }
}

public struct NativeVaultSyncStatus: Equatable, Hashable, Sendable {
    public let state: NativeVaultSyncState
    public let paused: Bool
    public let intervalSeconds: Int
    public let hasRemote: Bool
    public let remoteName: String?
    public let upstreamRef: String?
    public let ahead: Int
    public let behind: Int
    public let dirtyCount: Int
    public let lastSyncAt: Int64?
    public let lastAttemptAt: Int64?
    public let lastError: String?
    public let waitingForTurn: Bool
    public let conflict: NativeVaultSyncConflictSummary?

    public init(
        state: NativeVaultSyncState,
        paused: Bool = false,
        intervalSeconds: Int = 300,
        hasRemote: Bool = true,
        remoteName: String? = nil,
        upstreamRef: String? = nil,
        ahead: Int = 0,
        behind: Int = 0,
        dirtyCount: Int = 0,
        lastSyncAt: Int64? = nil,
        lastAttemptAt: Int64? = nil,
        lastError: String? = nil,
        waitingForTurn: Bool = false,
        conflict: NativeVaultSyncConflictSummary? = nil
    ) {
        self.state = state
        self.paused = paused
        self.intervalSeconds = max(0, intervalSeconds)
        self.hasRemote = hasRemote
        self.remoteName = remoteName
        self.upstreamRef = upstreamRef
        self.ahead = max(0, ahead)
        self.behind = max(0, behind)
        self.dirtyCount = max(0, dirtyCount)
        self.lastSyncAt = lastSyncAt
        self.lastAttemptAt = lastAttemptAt
        self.lastError = lastError
        self.waitingForTurn = waitingForTurn
        self.conflict = conflict
    }

    public var isEffectivelyPaused: Bool {
        paused || state == .paused
    }

    public var hasConflicts: Bool {
        state == .conflict || conflict != nil
    }
}

public struct NativeVaultSyncConflictFileDetail: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public let path: String
    public let localStatus: NativeVaultSyncConflictFileStatus
    public let remoteStatus: NativeVaultSyncConflictFileStatus
    public let isBinary: Bool
    public let truncated: Bool

    public init(
        path: String,
        localStatus: NativeVaultSyncConflictFileStatus,
        remoteStatus: NativeVaultSyncConflictFileStatus,
        isBinary: Bool = false,
        truncated: Bool = false
    ) {
        self.path = path
        self.localStatus = localStatus
        self.remoteStatus = remoteStatus
        self.isBinary = isBinary
        self.truncated = truncated
    }
}

public struct NativeVaultSyncConflictsSnapshot: Equatable, Sendable {
    public let vaultID: String
    public let conflict: NativeVaultSyncConflictSummary?
    public let files: [NativeVaultSyncConflictFileDetail]

    public init(
        vaultID: String,
        conflict: NativeVaultSyncConflictSummary?,
        files: [NativeVaultSyncConflictFileDetail]
    ) {
        self.vaultID = vaultID
        self.conflict = conflict
        self.files = files
    }
}

public enum NativeVaultSyncBadgeTone: String, Equatable, Hashable, Sendable {
    case ok
    case info
    case warn
    case danger
    case muted
}

public struct NativeVaultSyncBadge: Equatable, Hashable, Sendable {
    public let label: String
    public let tone: NativeVaultSyncBadgeTone
    public let title: String
    public let aheadBehind: String?

    public init(label: String, tone: NativeVaultSyncBadgeTone, title: String, aheadBehind: String? = nil) {
        self.label = label
        self.tone = tone
        self.title = title
        self.aheadBehind = aheadBehind
    }
}

/// Pure Swift port of `apps/web/src/notes/sync-format.ts`.
public enum NativeVaultSyncFormatter {
    public static func formatRelativeSyncTime(
        epochMs: Int64?,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> String {
        guard let epochMs else { return "Never synced" }
        let diffSec = max(0, (nowMs - epochMs) / 1000)
        if diffSec < 15 { return "just now" }
        if diffSec < 60 { return "\(diffSec)s ago" }
        let diffMin = diffSec / 60
        if diffMin < 60 { return "\(diffMin)m ago" }
        let diffHr = diffMin / 60
        if diffHr < 24 { return "\(diffHr)h ago" }
        let diffDays = diffHr / 24
        return "\(diffDays)d ago"
    }

    public static func formatAheadBehind(ahead: Int, behind: Int) -> String? {
        var parts: [String] = []
        if ahead > 0 { parts.append("↑\(ahead)") }
        if behind > 0 { parts.append("↓\(behind)") }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    public static func describeBadge(
        status: NativeVaultSyncStatus?,
        isSyncingLocally: Bool = false,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> NativeVaultSyncBadge? {
        guard let status else { return nil }
        let aheadBehind = formatAheadBehind(ahead: status.ahead, behind: status.behind)
        let lastSyncLabel = formatRelativeSyncTime(epochMs: status.lastSyncAt, nowMs: nowMs)

        if isSyncingLocally || status.state == .syncing {
            return NativeVaultSyncBadge(
                label: "Syncing…",
                tone: .info,
                title: "Git sync in progress…",
                aheadBehind: aheadBehind
            )
        }

        if status.waitingForTurn {
            return NativeVaultSyncBadge(
                label: "Waiting for turn…",
                tone: .info,
                title: "Sync deferred until the active agent turn in this vault finishes.",
                aheadBehind: aheadBehind
            )
        }

        if status.state == .conflict {
            let count = status.conflict?.files.count ?? 0
            return NativeVaultSyncBadge(
                label: count > 0 ? "Conflict (\(count))" : "Conflict",
                tone: .danger,
                title: status.lastError
                    ?? "Sync conflict in \(count) \(count == 1 ? "file" : "files"). Sync is paused until resolved.",
                aheadBehind: aheadBehind
            )
        }

        if status.state == .error {
            return NativeVaultSyncBadge(
                label: "Sync error",
                tone: .danger,
                title: status.lastError ?? "Last git sync failed.",
                aheadBehind: aheadBehind
            )
        }

        if status.state == .noRemote || !status.hasRemote {
            return NativeVaultSyncBadge(
                label: "Local only",
                tone: .muted,
                title: "No git remote configured for this vault.",
                aheadBehind: nil
            )
        }

        if status.paused || status.state == .paused {
            return NativeVaultSyncBadge(
                label: "Paused",
                tone: .warn,
                title: "Automatic git sync is paused. Last sync: \(lastSyncLabel).",
                aheadBehind: aheadBehind
            )
        }

        let label = status.lastSyncAt != nil ? "Synced \(lastSyncLabel)" : "Sync ready"
        var parts: [String] = [status.lastSyncAt != nil ? "Last synced \(lastSyncLabel)" : "Not synced yet"]
        if let upstream = status.upstreamRef, !upstream.isEmpty {
            parts.append("Upstream: \(upstream)")
        }
        if let aheadBehind {
            parts.append("Diff: \(aheadBehind)")
        }
        if status.dirtyCount > 0 {
            parts.append("\(status.dirtyCount) uncommitted")
        }
        return NativeVaultSyncBadge(
            label: label,
            tone: aheadBehind != nil ? .info : .ok,
            title: parts.joined(separator: " · "),
            aheadBehind: aheadBehind
        )
    }

    public static func branchDisplayLabel(vault: NativeNoteVault?, status: NativeVaultSyncStatus?) -> String? {
        if let branch = vault?.gitBranch, !branch.isEmpty {
            return branch
        }
        if let conflictBranch = status?.conflict?.branch, !conflictBranch.isEmpty {
            return conflictBranch
        }
        if let upstream = status?.upstreamRef, !upstream.isEmpty {
            if let slash = upstream.firstIndex(of: "/") {
                let tail = String(upstream[upstream.index(after: slash)...])
                if !tail.isEmpty { return tail }
            }
            return upstream
        }
        return nil
    }

    public static func canTriggerSyncNow(
        status: NativeVaultSyncStatus?,
        isSyncingLocally: Bool,
        isOnline: Bool,
        isLocked: Bool
    ) -> Bool {
        guard !isLocked, isOnline, !isSyncingLocally else { return false }
        guard let status else { return true }
        return status.state != .syncing && status.state != .noRemote && status.hasRemote
    }
}

// MARK: - Authenticated Request Builders (Standalone & Hub `/h/<hostId>`)

public enum NativeNotesPKMRequestBuilder {
    public static func backlinksRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        notePath: String,
        includeUnlinked: Bool = true,
        limit: Int? = nil,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = encodeSegment(vaultID)
        var query = "path=\(encodeQueryValue(cleanPath))"
        if !includeUnlinked {
            query += "&includeUnlinked=false"
        }
        if let limit, limit > 0 {
            query += "&limit=\(min(limit, 500))"
        }
        return makeRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/backlinks?\(query)",
            method: "GET",
            cookieHeader: cookieHeader
        )
    }

    public static func localLinksRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        notePath: String,
        limit: Int? = nil,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = encodeSegment(vaultID)
        var query = "path=\(encodeQueryValue(cleanPath))"
        if let limit, limit > 0 {
            query += "&limit=\(min(limit, 500))"
        }
        return makeRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/links?\(query)",
            method: "GET",
            cookieHeader: cookieHeader
        )
    }

    public static func tagsRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        filterTag: String? = nil,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = encodeSegment(vaultID)
        let query: String
        if let rawTag = filterTag, !rawTag.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            guard let cleanTag = NativeTagTreeBuilder.normalizeTag(rawTag) else { return nil }
            query = "?tag=\(encodeQueryValue(cleanTag))"
        } else {
            query = ""
        }
        return makeRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/tags\(query)",
            method: "GET",
            cookieHeader: cookieHeader
        )
    }

    public static func indexNotesRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        cookieHeader: String
    ) -> URLRequest? {
        NativeNotesRequestBuilder.vaultIndexNotesRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookieHeader
        )
    }

    public static func openPeriodicNoteRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        kind: NativePeriodicNoteKind = .daily,
        date: String,
        createIfMissing: Bool = true,
        timeZone: String? = TimeZone.current.identifier,
        timezoneOffsetMinutes: Int? = TimeZone.current.secondsFromGMT() / 60,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              NativeDailyNoteDateFormatter.isValidIsoDate(date) else {
            return nil
        }
        struct Body: Encodable {
            let kind: String
            let date: String
            let createIfMissing: Bool
            let timeZone: String?
            let timezoneOffsetMinutes: Int?
        }
        let clampedOffset = timezoneOffsetMinutes.map { max(-840, min(840, $0)) }
        let cleanTZ = timeZone?.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = Body(
            kind: kind.rawValue,
            date: date,
            createIfMissing: createIfMissing,
            timeZone: (cleanTZ?.isEmpty == false) ? String(cleanTZ!.prefix(120)) : nil,
            timezoneOffsetMinutes: clampedOffset
        )
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = encodeSegment(vaultID)
        return makeJSONRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/calendar/periodic-note",
            method: "POST",
            body: payload,
            cookieHeader: cookieHeader
        )
    }

    public static func syncStatusRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = encodeSegment(vaultID)
        return makeRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/sync",
            method: "GET",
            cookieHeader: cookieHeader
        )
    }

    public static func triggerSyncRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }
        struct EmptyBody: Encodable {}
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = encodeSegment(vaultID)
        return makeJSONRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/sync",
            method: "POST",
            body: EmptyBody(),
            cookieHeader: cookieHeader,
            timeout: 45
        )
    }

    public static func updateSyncPausedRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        syncPaused: Bool,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }
        struct Body: Encodable {
            let syncPaused: Bool
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = encodeSegment(vaultID)
        return makeJSONRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)",
            method: "PATCH",
            body: Body(syncPaused: syncPaused),
            cookieHeader: cookieHeader
        )
    }

    public static func syncConflictsRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = encodeSegment(vaultID)
        return makeRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/sync/conflicts",
            method: "GET",
            cookieHeader: cookieHeader
        )
    }

    private static func makeRequest(
        baseURLString: String,
        path: String,
        method: String,
        cookieHeader: String,
        timeout: TimeInterval = 20
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let url = URL(string: "\(normalized)\(path)"),
              originGuard.isSameOriginNavigation(url: url) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = method
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    private static func makeJSONRequest<T: Encodable>(
        baseURLString: String,
        path: String,
        method: String,
        body: T,
        cookieHeader: String,
        timeout: TimeInterval = 20
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let url = URL(string: "\(normalized)\(path)"),
              originGuard.isSameOriginNavigation(url: url),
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

    private static func encodeSegment(_ raw: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?&#%")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }

    private static func encodeQueryValue(_ raw: String) -> String {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&=+#%")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }
}

// MARK: - Wire DTOs (Shared across NativeNotesClient & SSE Parser)

struct NativeVaultSyncConflictFileSummaryDTO: Decodable {
    let path: String
    let localStatus: String?
    let remoteStatus: String?
    let isBinary: Bool?

    func toDomain() -> NativeVaultSyncConflictFileSummary? {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else { return nil }
        return NativeVaultSyncConflictFileSummary(
            path: cleanPath,
            localStatus: NativeVaultSyncConflictFileStatus(rawValue: localStatus ?? "modified") ?? .modified,
            remoteStatus: NativeVaultSyncConflictFileStatus(rawValue: remoteStatus ?? "modified") ?? .modified,
            isBinary: isBinary ?? false
        )
    }
}

struct NativeVaultSyncConflictSummaryDTO: Decodable {
    let detectedAt: Int64?
    let branch: String?
    let upstream: String?
    let localHeadSha: String?
    let remoteSha: String?
    let baseSha: String?
    let files: [NativeVaultSyncConflictFileSummaryDTO]?

    func toDomain() -> NativeVaultSyncConflictSummary {
        NativeVaultSyncConflictSummary(
            detectedAt: detectedAt ?? 0,
            branch: branch ?? "",
            upstream: upstream ?? "",
            localHeadSha: localHeadSha ?? "",
            remoteSha: remoteSha ?? "",
            baseSha: baseSha,
            files: (files ?? []).compactMap { $0.toDomain() }
        )
    }
}

struct NativeVaultSyncStatusDTO: Decodable {
    let state: String?
    let paused: Bool?
    let intervalSeconds: Int?
    let hasRemote: Bool?
    let remoteName: String?
    let upstreamRef: String?
    let ahead: Int?
    let behind: Int?
    let dirtyCount: Int?
    let lastSyncAt: Int64?
    let lastAttemptAt: Int64?
    let lastError: String?
    let waitingForTurn: Bool?
    let conflict: NativeVaultSyncConflictSummaryDTO?

    func toDomain() -> NativeVaultSyncStatus {
        NativeVaultSyncStatus(
            state: NativeVaultSyncState(rawValue: state ?? "idle") ?? .idle,
            paused: paused ?? false,
            intervalSeconds: intervalSeconds ?? 300,
            hasRemote: hasRemote ?? false,
            remoteName: remoteName,
            upstreamRef: upstreamRef,
            ahead: ahead ?? 0,
            behind: behind ?? 0,
            dirtyCount: dirtyCount ?? 0,
            lastSyncAt: lastSyncAt,
            lastAttemptAt: lastAttemptAt,
            lastError: lastError,
            waitingForTurn: waitingForTurn ?? false,
            conflict: conflict?.toDomain()
        )
    }

    static func decode(from jsonObject: Any?) -> NativeVaultSyncStatus? {
        guard let dict = jsonObject as? [String: Any],
              JSONSerialization.isValidJSONObject(dict),
              let data = try? JSONSerialization.data(withJSONObject: dict),
              let dto = try? JSONDecoder().decode(NativeVaultSyncStatusDTO.self, from: data) else {
            return nil
        }
        return dto.toDomain()
    }
}

private struct NativeBacklinkMatchDTO: Decodable {
    let line: Int?
    let context: String?
    let matchStart: Int?
    let matchEnd: Int?
    let rawText: String?
    let syntax: String?
    let isEmbed: Bool?
    let heading: String?
    let blockRef: String?
    let displayText: String?
}

private struct NativeBacklinkFileGroupDTO: Decodable {
    let sourcePath: String
    let sourceTitle: String?
    let sourceVersion: String?
    let matches: [NativeBacklinkMatchDTO]?
}

private struct NativeUnlinkedMentionMatchDTO: Decodable {
    let line: Int?
    let context: String?
    let matchStart: Int?
    let matchEnd: Int?
    let matchedText: String?
    let matchedTerm: String?
}

private struct NativeUnlinkedMentionFileGroupDTO: Decodable {
    let sourcePath: String
    let sourceTitle: String?
    let sourceVersion: String?
    let matches: [NativeUnlinkedMentionMatchDTO]?
}

private struct NativeBacklinksResponseDTO: Decodable {
    let vaultId: String?
    let targetPath: String?
    let targetTitle: String?
    let aliases: [String]?
    let linkedCount: Int?
    let linkedFileCount: Int?
    let unlinkedCount: Int?
    let unlinkedFileCount: Int?
    let linked: [NativeBacklinkFileGroupDTO]?
    let unlinked: [NativeUnlinkedMentionFileGroupDTO]?
}

private struct NativeLocalLinkNodeDTO: Decodable {
    let path: String
    let title: String?
    let count: Int?
}

private struct NativeLocalLinksResponseDTO: Decodable {
    let vaultId: String?
    let targetPath: String?
    let targetTitle: String?
    let incoming: [NativeLocalLinkNodeDTO]?
    let outgoing: [NativeLocalLinkNodeDTO]?
}

private struct NativeVaultTagItemDTO: Decodable {
    let tag: String
    let count: Int?
    let directCount: Int?
    let occurrenceCount: Int?
}

private struct NativeVaultTagsResponseDTO: Decodable {
    let vaultId: String?
    let tags: [NativeVaultTagItemDTO]?
    let filteredTag: String?
    let matchingPaths: [String]?
}

private struct NativeFullIndexNoteItemDTO: Decodable {
    let path: String
    let title: String?
    let aliases: [String]?
    let tags: [String]?
    let isMarkdown: Bool?
    let mtimeMs: Double?
}

private struct NativeFullIndexNotesResponseDTO: Decodable {
    let vaultId: String?
    let notes: [NativeFullIndexNoteItemDTO]?
}

private struct NativePeriodicNoteResponseDTO: Decodable {
    let ok: Bool?
    let kind: String?
    let date: String?
    let path: String
    let exists: Bool?
    let created: Bool?
    let createdFromTemplate: Bool?
    let version: String?
}

private struct NativeTriggerSyncResponseDTO: Decodable {
    let ok: Bool?
    let syncStatus: NativeVaultSyncStatusDTO
}

private struct NativeVaultSyncConflictFileDetailDTO: Decodable {
    let path: String
    let localStatus: String?
    let remoteStatus: String?
    let isBinary: Bool?
    let truncated: Bool?
}

private struct NativeVaultSyncConflictsResponseDTO: Decodable {
    let vaultId: String?
    let conflict: NativeVaultSyncConflictSummaryDTO?
    let files: [NativeVaultSyncConflictFileDetailDTO]?
}

private struct NativePatchedVaultDTO: Decodable {
    let id: String
    let name: String
    let inboxDir: String?
    let pinned: Bool?
    let isGitRepo: Bool?
    let gitBranch: String?
    let syncStatus: NativeVaultSyncStatusDTO?
}

// MARK: - Default NativeNotesService Implementations (Preserves Legacy Test Stubs)

public extension NativeNotesService {
    func fetchBacklinks(
        profile: ServerProfile,
        vaultID: String,
        notePath: String,
        includeUnlinked: Bool,
        hostID: String?
    ) async throws -> NativeNoteBacklinksSnapshot {
        NativeNoteBacklinksSnapshot(
            vaultID: vaultID,
            targetPath: notePath,
            targetTitle: NativeNotesPathPolicy.displayTitle(for: notePath),
            linkedCount: 0,
            linkedFileCount: 0,
            unlinkedCount: 0,
            unlinkedFileCount: 0,
            linked: [],
            unlinked: []
        )
    }

    func fetchLocalLinks(
        profile: ServerProfile,
        vaultID: String,
        notePath: String,
        hostID: String?
    ) async throws -> NativeNoteLocalLinksSnapshot {
        NativeNoteLocalLinksSnapshot(
            vaultID: vaultID,
            targetPath: notePath,
            targetTitle: NativeNotesPathPolicy.displayTitle(for: notePath),
            incoming: [],
            outgoing: []
        )
    }

    func fetchVaultTags(
        profile: ServerProfile,
        vaultID: String,
        filterTag: String?,
        hostID: String?
    ) async throws -> NativeVaultTagsSnapshot {
        NativeVaultTagsSnapshot(vaultID: vaultID, tags: [], filteredTag: filterTag, matchingPaths: [])
    }

    func fetchVaultIndexNotes(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> [NativeVaultIndexNote] {
        []
    }

    func openPeriodicNote(
        profile: ServerProfile,
        vaultID: String,
        kind: NativePeriodicNoteKind,
        date: String,
        createIfMissing: Bool,
        timeZone: String?,
        timezoneOffsetMinutes: Int?,
        hostID: String?
    ) async throws -> NativePeriodicNoteResult {
        throw NativeNotesError.serverError(statusCode: 501, message: "Periodic notes not implemented.")
    }

    func fetchVaultSyncStatus(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> NativeVaultSyncStatus {
        throw NativeNotesError.serverError(statusCode: 501, message: "Git sync not implemented.")
    }

    func triggerVaultSyncNow(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> NativeVaultSyncStatus {
        throw NativeNotesError.serverError(statusCode: 501, message: "Git sync trigger not implemented.")
    }

    func setVaultSyncPaused(
        profile: ServerProfile,
        vaultID: String,
        paused: Bool,
        hostID: String?
    ) async throws -> NativeNoteVault {
        throw NativeNotesError.serverError(statusCode: 501, message: "Git sync pause toggle not implemented.")
    }

    func fetchVaultSyncConflicts(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> NativeVaultSyncConflictsSnapshot {
        NativeVaultSyncConflictsSnapshot(vaultID: vaultID, conflict: nil, files: [])
    }
}

// MARK: - NativeNotesClient Concrete PKM & Sync Implementation

public extension NativeNotesClient {
    func fetchBacklinks(
        profile: ServerProfile,
        vaultID: String,
        notePath: String,
        includeUnlinked: Bool = true,
        hostID: String?
    ) async throws -> NativeNoteBacklinksSnapshot {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) else {
            throw NativeNotesError.forbiddenPath(notePath)
        }
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesPKMRequestBuilder.backlinksRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            notePath: cleanPath,
            includeUnlinked: includeUnlinked,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(notePath)
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(NativeBacklinksResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode backlinks response.")
        }

        let linkedGroups: [NativeNoteBacklinkFileGroup] = (dto.linked ?? []).compactMap { group in
            guard let safeSource = NativeNotesPathPolicy.normalizeSafeVaultPath(group.sourcePath) else {
                return nil
            }
            let matches = (group.matches ?? []).enumerated().map { idx, m in
                NativeNoteBacklinkMatch(
                    line: m.line ?? 1,
                    context: m.context ?? "",
                    matchStart: m.matchStart ?? 0,
                    matchEnd: m.matchEnd ?? 0,
                    rawText: m.rawText ?? "",
                    syntax: NativeNoteBacklinkSyntax(rawValue: m.syntax ?? "wikilink") ?? .wikilink,
                    isEmbed: m.isEmbed ?? false,
                    heading: m.heading,
                    blockRef: m.blockRef,
                    displayText: m.displayText,
                    occurrenceIndex: idx
                )
            }
            return NativeNoteBacklinkFileGroup(
                sourcePath: safeSource,
                sourceTitle: (group.sourceTitle?.isEmpty == false)
                    ? group.sourceTitle!
                    : NativeNotesPathPolicy.displayTitle(for: safeSource),
                sourceVersion: group.sourceVersion ?? "",
                matches: matches
            )
        }

        let unlinkedGroups: [NativeNoteUnlinkedMentionFileGroup] = (dto.unlinked ?? []).compactMap { group in
            guard let safeSource = NativeNotesPathPolicy.normalizeSafeVaultPath(group.sourcePath) else {
                return nil
            }
            let matches = (group.matches ?? []).enumerated().map { idx, m in
                NativeNoteUnlinkedMentionMatch(
                    line: m.line ?? 1,
                    context: m.context ?? "",
                    matchStart: m.matchStart ?? 0,
                    matchEnd: m.matchEnd ?? 0,
                    matchedText: m.matchedText ?? "",
                    matchedTerm: m.matchedTerm ?? "",
                    occurrenceIndex: idx
                )
            }
            return NativeNoteUnlinkedMentionFileGroup(
                sourcePath: safeSource,
                sourceTitle: (group.sourceTitle?.isEmpty == false)
                    ? group.sourceTitle!
                    : NativeNotesPathPolicy.displayTitle(for: safeSource),
                sourceVersion: group.sourceVersion ?? "",
                matches: matches
            )
        }

        return NativeNoteBacklinksSnapshot(
            vaultID: dto.vaultId ?? vaultID,
            targetPath: dto.targetPath ?? cleanPath,
            targetTitle: dto.targetTitle ?? NativeNotesPathPolicy.displayTitle(for: cleanPath),
            aliases: dto.aliases ?? [],
            linkedCount: dto.linkedCount ?? linkedGroups.reduce(0) { $0 + $1.matches.count },
            linkedFileCount: dto.linkedFileCount ?? linkedGroups.count,
            unlinkedCount: dto.unlinkedCount ?? unlinkedGroups.reduce(0) { $0 + $1.matches.count },
            unlinkedFileCount: dto.unlinkedFileCount ?? unlinkedGroups.count,
            linked: linkedGroups,
            unlinked: unlinkedGroups
        )
    }

    func fetchLocalLinks(
        profile: ServerProfile,
        vaultID: String,
        notePath: String,
        hostID: String?
    ) async throws -> NativeNoteLocalLinksSnapshot {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) else {
            throw NativeNotesError.forbiddenPath(notePath)
        }
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesPKMRequestBuilder.localLinksRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            notePath: cleanPath,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(notePath)
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(NativeLocalLinksResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode local links response.")
        }

        let incoming: [NativeNoteLocalLinkNode] = (dto.incoming ?? []).compactMap { node in
            guard let safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(node.path) else { return nil }
            return NativeNoteLocalLinkNode(
                path: safePath,
                title: (node.title?.isEmpty == false) ? node.title! : NativeNotesPathPolicy.displayTitle(for: safePath),
                count: node.count ?? 1
            )
        }
        let outgoing: [NativeNoteLocalLinkNode] = (dto.outgoing ?? []).compactMap { node in
            guard let safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(node.path) else { return nil }
            return NativeNoteLocalLinkNode(
                path: safePath,
                title: (node.title?.isEmpty == false) ? node.title! : NativeNotesPathPolicy.displayTitle(for: safePath),
                count: node.count ?? 1
            )
        }

        return NativeNoteLocalLinksSnapshot(
            vaultID: dto.vaultId ?? vaultID,
            targetPath: dto.targetPath ?? cleanPath,
            targetTitle: dto.targetTitle ?? NativeNotesPathPolicy.displayTitle(for: cleanPath),
            incoming: incoming,
            outgoing: outgoing
        )
    }

    func fetchVaultTags(
        profile: ServerProfile,
        vaultID: String,
        filterTag: String? = nil,
        hostID: String?
    ) async throws -> NativeVaultTagsSnapshot {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesPKMRequestBuilder.tagsRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            filterTag: filterTag,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(NativeVaultTagsResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode vault tags response.")
        }
        let items: [NativeVaultTagItem] = (dto.tags ?? []).compactMap { item in
            guard let clean = NativeTagTreeBuilder.normalizeTag(item.tag) else { return nil }
            return NativeVaultTagItem(
                tag: clean,
                count: item.count ?? 0,
                directCount: item.directCount ?? 0,
                occurrenceCount: item.occurrenceCount ?? 0
            )
        }
        let matchingPaths = (dto.matchingPaths ?? []).compactMap {
            NativeNotesPathPolicy.normalizeSafeVaultPath($0)
        }
        return NativeVaultTagsSnapshot(
            vaultID: dto.vaultId ?? vaultID,
            tags: items,
            filteredTag: dto.filteredTag.flatMap(NativeTagTreeBuilder.normalizeTag),
            matchingPaths: matchingPaths
        )
    }

    func fetchVaultIndexNotes(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> [NativeVaultIndexNote] {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesPKMRequestBuilder.indexNotesRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(NativeFullIndexNotesResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode vault index notes.")
        }
        return (dto.notes ?? []).compactMap { item in
            guard let safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(item.path) else { return nil }
            let cleanTitle = (item.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                ? item.title!
                : NativeNotesPathPolicy.displayTitle(for: safePath)
            let cleanAliases = (item.aliases ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            let cleanTags = (item.tags ?? []).compactMap(NativeTagTreeBuilder.normalizeTag)
            return NativeVaultIndexNote(
                path: safePath,
                title: cleanTitle,
                aliases: cleanAliases,
                tags: cleanTags,
                isMarkdown: item.isMarkdown ?? NativeNotesPathPolicy.isMarkdownPath(safePath),
                mtimeMs: item.mtimeMs ?? 0
            )
        }
    }

    func openPeriodicNote(
        profile: ServerProfile,
        vaultID: String,
        kind: NativePeriodicNoteKind = .daily,
        date: String,
        createIfMissing: Bool = true,
        timeZone: String? = TimeZone.current.identifier,
        timezoneOffsetMinutes: Int? = TimeZone.current.secondsFromGMT() / 60,
        hostID: String?
    ) async throws -> NativePeriodicNoteResult {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesPKMRequestBuilder.openPeriodicNoteRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            kind: kind,
            date: date,
            createIfMissing: createIfMissing,
            timeZone: timeZone,
            timezoneOffsetMinutes: timezoneOffsetMinutes,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(NativePeriodicNoteResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode periodic note response.")
        }
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(dto.path) else {
            throw NativeNotesError.forbiddenPath(dto.path)
        }
        return NativePeriodicNoteResult(
            kind: NativePeriodicNoteKind(rawValue: dto.kind ?? kind.rawValue) ?? kind,
            date: dto.date ?? date,
            path: cleanPath,
            exists: dto.exists ?? true,
            created: dto.created ?? false,
            createdFromTemplate: dto.createdFromTemplate ?? false,
            version: dto.version
        )
    }

    func fetchVaultSyncStatus(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> NativeVaultSyncStatus {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesPKMRequestBuilder.syncStatusRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(NativeVaultSyncStatusDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode git sync status.")
        }
        return dto.toDomain()
    }

    func triggerVaultSyncNow(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> NativeVaultSyncStatus {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesPKMRequestBuilder.triggerSyncRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(NativeTriggerSyncResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode git sync trigger response.")
        }
        return dto.syncStatus.toDomain()
    }

    func setVaultSyncPaused(
        profile: ServerProfile,
        vaultID: String,
        paused: Bool,
        hostID: String?
    ) async throws -> NativeNoteVault {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesPKMRequestBuilder.updateSyncPausedRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            syncPaused: paused,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(NativePatchedVaultDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode updated vault info.")
        }
        return NativeNoteVault(
            vaultID: dto.id,
            name: dto.name,
            hostID: hostID,
            inboxDir: dto.inboxDir ?? "inbox",
            pinned: dto.pinned ?? false,
            isGitRepo: dto.isGitRepo ?? false,
            gitBranch: dto.gitBranch,
            syncStatus: dto.syncStatus?.toDomain(),
            isOfflineFallback: false
        )
    }

    func fetchVaultSyncConflicts(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> NativeVaultSyncConflictsSnapshot {
        let (originGuard, cookie) = try await authContextInternal(for: profile)
        guard let req = NativeNotesPKMRequestBuilder.syncConflictsRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await performInternal(req, originGuard: originGuard)
        try checkStatusInternal(http.statusCode, data: data)
        guard let dto = try? JSONDecoder().decode(NativeVaultSyncConflictsResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode git sync conflicts.")
        }
        let files: [NativeVaultSyncConflictFileDetail] = (dto.files ?? []).compactMap { f in
            guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(f.path) else { return nil }
            return NativeVaultSyncConflictFileDetail(
                path: cleanPath,
                localStatus: NativeVaultSyncConflictFileStatus(rawValue: f.localStatus ?? "modified") ?? .modified,
                remoteStatus: NativeVaultSyncConflictFileStatus(rawValue: f.remoteStatus ?? "modified") ?? .modified,
                isBinary: f.isBinary ?? false,
                truncated: f.truncated ?? false
            )
        }
        return NativeVaultSyncConflictsSnapshot(
            vaultID: dto.vaultId ?? vaultID,
            conflict: dto.conflict?.toDomain(),
            files: files
        )
    }
}

// MARK: - NativeNotesBrowserStore PKM & Git Sync Operations (Strictly Memory-Only)

@MainActor
public extension NativeNotesBrowserStore {
    // MARK: - Sidebar Mode & Tags Tree

    func setSidebarMode(_ mode: NativeNotesSidebarMode) {
        guard !isLocked else { return }
        sidebarMode = mode
    }

    func setTagSortMode(_ mode: NativeTagSortMode) {
        guard !isLocked else { return }
        tagSortMode = mode
    }

    var builtTagTree: [NativeTagTreeNode] {
        guard !isLocked else { return [] }
        return NativeTagTreeBuilder.buildTree(from: vaultTags, sortBy: tagSortMode)
    }

    var filteredTagTree: [NativeTagTreeNode] {
        guard !isLocked else { return [] }
        return NativeTagTreeBuilder.filterTree(builtTagTree, query: tagFilterQuery)
    }

    func loadVaultTags(profile: ServerProfile?, isOnline: Bool = true) async {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              isOnline,
              !isOfflineMode,
              let profile,
              let vault = activeVault else {
            return
        }
        let startGen = stateGeneration
        isLoadingTags = true
        tagsErrorMessage = nil

        do {
            let snapshot = try await service.fetchVaultTags(
                profile: profile,
                vaultID: vault.vaultID,
                filterTag: selectedTagFilter,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID else { return }
            vaultTags = snapshot.tags
            if selectedTagFilter != nil {
                selectedTagMatchingPaths = snapshot.matchingPaths
            }
            isLoadingTags = false
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingTags = false
            tagsErrorMessage = error.localizedDescription
        }
    }

    func selectTagFilter(
        _ rawTag: String?,
        profile: ServerProfile?,
        isOnline: Bool = true
    ) async {
        guard !isLocked else { return }
        guard let rawTag, let cleanTag = NativeTagTreeBuilder.normalizeTag(rawTag) else {
            clearTagFilter()
            return
        }
        selectedTagFilter = cleanTag
        tagsErrorMessage = nil

        // Immediate local fallback from in-memory indexNotes so tapping a tag feels instant.
        selectedTagMatchingPaths = localTagMatchingPaths(for: cleanTag)

        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              isOnline,
              !isOfflineMode,
              let profile,
              let vault = activeVault else {
            return
        }

        let startGen = stateGeneration
        isLoadingTagMatches = true
        do {
            let snapshot = try await service.fetchVaultTags(
                profile: profile,
                vaultID: vault.vaultID,
                filterTag: cleanTag,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID,
                  selectedTagFilter == cleanTag else { return }
            if !snapshot.tags.isEmpty || vaultTags.isEmpty {
                vaultTags = snapshot.tags
            }
            selectedTagMatchingPaths = snapshot.matchingPaths
            isLoadingTagMatches = false
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingTagMatches = false
            tagsErrorMessage = error.localizedDescription
        }
    }

    func clearTagFilter() {
        selectedTagFilter = nil
        selectedTagMatchingPaths = []
        isLoadingTagMatches = false
        tagsErrorMessage = nil
    }

    func jumpToTagFilter(_ rawTag: String, profile: ServerProfile?, isOnline: Bool = true) async {
        guard !isLocked, let clean = NativeTagTreeBuilder.normalizeTag(rawTag) else { return }
        sidebarMode = .tags
        await selectTagFilter(clean, profile: profile, isOnline: isOnline)
    }

    private func localTagMatchingPaths(for normalizedTag: String) -> [String] {
        let prefix = "\(normalizedTag)/"
        return vaultIndexNotes
            .filter { note in
                note.tags.contains { t in
                    t == normalizedTag || t.hasPrefix(prefix)
                }
            }
            .map(\.path)
            .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }

    // MARK: - Backlinks & Local Outgoing Links

    func loadBacklinksAndLinks(
        profile: ServerProfile?,
        notePath: String,
        isOnline: Bool = true
    ) async {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              isOnline,
              !isOfflineMode,
              let profile,
              let vault = activeVault,
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            backlinksSnapshot = nil
            localLinksSnapshot = nil
            backlinksErrorMessage = nil
            isLoadingBacklinks = false
            return
        }

        let startGen = stateGeneration
        isLoadingBacklinks = true
        backlinksErrorMessage = nil

        do {
            async let bl = service.fetchBacklinks(
                profile: profile,
                vaultID: vault.vaultID,
                notePath: cleanPath,
                includeUnlinked: true,
                hostID: vault.hostID
            )
            async let ll: NativeNoteLocalLinksSnapshot? = try? await service.fetchLocalLinks(
                profile: profile,
                vaultID: vault.vaultID,
                notePath: cleanPath,
                hostID: vault.hostID
            )
            let resolvedBacklinks = try await bl
            let resolvedLocalLinks = await ll
            guard !isLocked,
                  stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID,
                  activeDocument?.path == cleanPath else {
                return
            }
            backlinksSnapshot = resolvedBacklinks
            localLinksSnapshot = resolvedLocalLinks
            isLoadingBacklinks = false
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingBacklinks = false
            backlinksErrorMessage = error.localizedDescription
        }
    }

    /// Opens a note and targets a specific 1-based line number so the reader scrolls straight
    /// to the matching backlink / unlinked mention block.
    func openNoteAtLine(
        profile: ServerProfile?,
        path: String,
        line: Int?,
        pushHistory: Bool = true,
        isOnline: Bool = true
    ) async {
        guard !isLocked else { return }
        let normalizedLine = line.flatMap { $0 >= 1 ? $0 : nil }
        if activeDocument?.path == path, let normalizedLine {
            activeScrollTargetLine = normalizedLine
            scrollTargetNonce &+= 1
            return
        }
        await openNote(
            profile: profile,
            path: path,
            headingAnchor: nil,
            pushHistory: pushHistory,
            isOnline: isOnline
        )
        if !isLocked, let normalizedLine, activeDocument?.path == path {
            activeScrollTargetLine = normalizedLine
            scrollTargetNonce &+= 1
        }
    }

    func clearScrollTargetLine() {
        activeScrollTargetLine = nil
    }

    // MARK: - Vault Quick Switcher (`GET .../index/notes`)

    func recordRecentNotePath(_ rawPath: String) {
        guard !isLocked, let clean = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPath) else { return }
        var updated = recentNotePaths.filter { $0 != clean }
        updated.insert(clean, at: 0)
        if updated.count > 50 {
            updated = Array(updated.prefix(50))
        }
        recentNotePaths = updated
    }

    var effectiveQuickSwitcherNotes: [NativeVaultIndexNote] {
        guard !isLocked else { return [] }
        if !vaultIndexNotes.isEmpty {
            return vaultIndexNotes
        }
        return NativeNotesFuzzyMatcher.syntheticIndexNotes(from: entries, aliasesByPath: aliasesByPath)
    }

    func rankedQuickSwitcherMatches(query: String, limit: Int = 60) -> [NativeQuickSwitcherMatch] {
        guard !isLocked else { return [] }
        return NativeNotesFuzzyMatcher.rankNotes(
            effectiveQuickSwitcherNotes,
            query: query,
            recentPaths: recentNotePaths,
            limit: limit
        )
    }

    func loadVaultIndexNotes(profile: ServerProfile?, isOnline: Bool = true) async {
        guard !isLocked else { return }
        if !isOnline || isOfflineMode {
            if vaultIndexNotes.isEmpty {
                vaultIndexNotes = NativeNotesFuzzyMatcher.syntheticIndexNotes(from: entries, aliasesByPath: aliasesByPath)
            }
            return
        }
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vault = activeVault else {
            return
        }
        let startGen = stateGeneration
        isLoadingIndexNotes = true
        do {
            let notes = try await service.fetchVaultIndexNotes(
                profile: profile,
                vaultID: vault.vaultID,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID else { return }
            vaultIndexNotes = notes
            var nextAliases: [String: [String]] = [:]
            for item in notes where !item.aliases.isEmpty {
                nextAliases[item.path] = item.aliases
            }
            if !nextAliases.isEmpty {
                aliasesByPath = nextAliases
            }
            isLoadingIndexNotes = false
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingIndexNotes = false
            if vaultIndexNotes.isEmpty {
                vaultIndexNotes = NativeNotesFuzzyMatcher.syntheticIndexNotes(from: entries, aliasesByPath: aliasesByPath)
            }
        }
    }

    // MARK: - 1-Tap Daily Note (`POST .../calendar/periodic-note`)

    /// Queues a memory-only request to open today's daily note once the specified vault
    /// finishes appearing (used by `pocketagent://daily-note` native routing).
    func requestDailyNoteOnAppear(vaultID: String, hostID: String?) {
        guard !isLocked else { return }
        pendingDailyNoteVaultKey = "\(hostID ?? "local"):\(vaultID)"
        openNoteRequestNonce &+= 1
    }

    func consumePendingDailyNote(vaultID: String, hostID: String?) -> Bool {
        let key = "\(hostID ?? "local"):\(vaultID)"
        guard pendingDailyNoteVaultKey == key else { return false }
        pendingDailyNoteVaultKey = nil
        return true
    }

    @discardableResult
    func openTodayDailyNote(
        profile: ServerProfile?,
        date: Date = Date(),
        timeZone: TimeZone = .current,
        isOnline: Bool = true,
        treePreferences: NativeNotesTreePreferences? = nil
    ) async -> NativePeriodicNoteResult? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked) else {
            errorMessage = NativeNotesError.appLocked.errorDescription
            return nil
        }
        guard isAuthenticated, let profile, let vault = activeVault else { return nil }
        guard isOnline && !isOfflineMode else {
            statusBannerMessage = "Offline — reconnect to create or open today's Daily Note."
            return nil
        }

        let startGen = stateGeneration
        let isoDate = NativeDailyNoteDateFormatter.isoDateString(for: date, timeZone: timeZone)
        isOpeningDailyNote = true
        errorMessage = nil

        do {
            let result = try await service.openPeriodicNote(
                profile: profile,
                vaultID: vault.vaultID,
                kind: .daily,
                date: isoDate,
                createIfMissing: true,
                timeZone: timeZone.identifier,
                timezoneOffsetMinutes: timeZone.secondsFromGMT() / 60,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID else {
                return nil
            }
            isOpeningDailyNote = false

            if result.created {
                await refreshTreeSilently(profile: profile)
            }
            await openNote(
                profile: profile,
                path: result.path,
                headingAnchor: nil,
                pushHistory: true,
                isOnline: true
            )
            if !isLocked, stateGeneration == startGen {
                treePreferences?.setLastOpenedNotePath(
                    result.path,
                    serverID: profile.id,
                    hostID: vault.hostID,
                    vaultID: vault.vaultID,
                    isLocked: isLocked
                )
                if result.created {
                    statusBannerMessage = result.createdFromTemplate
                        ? "Created today's Daily Note from template."
                        : "Created today's Daily Note (\(isoDate))."
                }
            }
            return result
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            isOpeningDailyNote = false
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // MARK: - Git Sync Status, Sync Now, Pause/Resume & Conflicts

    func refreshSyncStatus(profile: ServerProfile?, isOnline: Bool = true) async {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              isOnline,
              !isOfflineMode,
              let profile,
              let vault = activeVault,
              vault.isGitRepo else {
            return
        }
        let startGen = stateGeneration
        isLoadingSyncStatus = true
        syncActionError = nil

        do {
            let status = try await service.fetchVaultSyncStatus(
                profile: profile,
                vaultID: vault.vaultID,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID else { return }
            syncStatus = status
            isLoadingSyncStatus = false
            if status.hasConflicts {
                await loadSyncConflicts(profile: profile, isOnline: isOnline)
            } else {
                syncConflicts = nil
            }
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingSyncStatus = false
            syncActionError = error.localizedDescription
        }
    }

    @discardableResult
    func triggerSyncNow(profile: ServerProfile?, isOnline: Bool = true) async -> NativeVaultSyncStatus? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              isOnline,
              !isOfflineMode,
              let profile,
              let vault = activeVault,
              vault.isGitRepo,
              !isSyncingVault else {
            return nil
        }
        let startGen = stateGeneration
        isSyncingVault = true
        syncActionError = nil

        do {
            let updated = try await service.triggerVaultSyncNow(
                profile: profile,
                vaultID: vault.vaultID,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID else { return nil }
            syncStatus = updated
            isSyncingVault = false
            if updated.hasConflicts {
                await loadSyncConflicts(profile: profile, isOnline: true)
            } else {
                syncConflicts = nil
                await refreshTreeSilently(profile: profile)
            }
            return updated
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            isSyncingVault = false
            syncActionError = error.localizedDescription
            return nil
        }
    }

    @discardableResult
    func toggleSyncPaused(profile: ServerProfile?, isOnline: Bool = true) async -> NativeVaultSyncStatus? {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              isOnline,
              !isOfflineMode,
              let profile,
              let vault = activeVault,
              vault.isGitRepo,
              !isUpdatingSyncPause else {
            return nil
        }
        let nextPaused = !(syncStatus?.paused ?? false)
        let startGen = stateGeneration
        isUpdatingSyncPause = true
        syncActionError = nil

        do {
            let updatedVault = try await service.setVaultSyncPaused(
                profile: profile,
                vaultID: vault.vaultID,
                paused: nextPaused,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID else { return nil }
            activeVault = updatedVault
            if let nextStatus = updatedVault.syncStatus {
                syncStatus = nextStatus
            } else if let prev = syncStatus {
                syncStatus = NativeVaultSyncStatus(
                    state: nextPaused ? .paused : (prev.hasConflicts ? .conflict : .idle),
                    paused: nextPaused,
                    intervalSeconds: prev.intervalSeconds,
                    hasRemote: prev.hasRemote,
                    remoteName: prev.remoteName,
                    upstreamRef: prev.upstreamRef,
                    ahead: prev.ahead,
                    behind: prev.behind,
                    dirtyCount: prev.dirtyCount,
                    lastSyncAt: prev.lastSyncAt,
                    lastAttemptAt: prev.lastAttemptAt,
                    lastError: prev.lastError,
                    waitingForTurn: prev.waitingForTurn,
                    conflict: prev.conflict
                )
            }
            isUpdatingSyncPause = false
            return syncStatus
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            isUpdatingSyncPause = false
            syncActionError = error.localizedDescription
            return nil
        }
    }

    func loadSyncConflicts(profile: ServerProfile?, isOnline: Bool = true) async {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              isOnline,
              !isOfflineMode,
              let profile,
              let vault = activeVault,
              vault.isGitRepo else {
            return
        }
        let startGen = stateGeneration
        isLoadingSyncConflicts = true
        do {
            let snapshot = try await service.fetchVaultSyncConflicts(
                profile: profile,
                vaultID: vault.vaultID,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen,
                  activeVault?.vaultID == vault.vaultID,
                  activeVault?.hostID == vault.hostID else { return }
            syncConflicts = snapshot
            isLoadingSyncConflicts = false
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingSyncConflicts = false
        }
    }

    /// Applies an incoming Vault SSE `sync_status` update strictly in memory.
    func applyLiveSyncStatus(_ status: NativeVaultSyncStatus, profile: ServerProfile?) {
        guard !isLocked else { return }
        syncStatus = status
        if status.hasConflicts {
            if let profile {
                Task { @MainActor [weak self] in
                    await self?.loadSyncConflicts(profile: profile, isOnline: true)
                }
            }
        } else {
            syncConflicts = nil
        }
    }
}
