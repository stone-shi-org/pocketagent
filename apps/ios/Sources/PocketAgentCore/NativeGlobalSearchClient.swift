import Foundation

// MARK: - Native Global Search Models & Filters (PA-399, Strictly In-Memory)

/// Top-level scope chip in the unified 120 Hz Global Search sheet (`PA-399`).
public enum NativeGlobalSearchScope: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case all
    case chats
    case notes

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .all: return "All"
        case .chats: return "Chats"
        case .notes: return "Notes"
        }
    }

    public var includesTranscripts: Bool {
        self == .all || self == .chats
    }

    public var includesNotes: Bool {
        self == .all || self == .notes
    }
}

/// Date window filter chip for chat transcript search (`dateFrom` epoch ms).
public enum NativeGlobalSearchDateWindow: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case any
    case days7
    case days30
    case days90

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .any: return "Any time"
        case .days7: return "7d"
        case .days30: return "30d"
        case .days90: return "90d"
        }
    }

    private static let dayMs: Int64 = 24 * 60 * 60 * 1_000

    public func dateFromEpochMs(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)) -> Int64? {
        switch self {
        case .any:
            return nil
        case .days7:
            return max(0, nowMs - 7 * Self.dayMs)
        case .days30:
            return max(0, nowMs - 30 * Self.dayMs)
        case .days90:
            return max(0, nowMs - 90 * Self.dayMs)
        }
    }
}

/// Sort mode for transcript search hits (`packages/protocol/src/transcript-search.ts`).
public enum NativeGlobalSearchSort: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case relevance
    case recent

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .relevance: return "Relevance"
        case .recent: return "Newest"
        }
    }
}

/// Agent / source filter chip for chat transcript search.
public enum NativeGlobalSearchAgentFilter: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case all
    case claude
    case codex
    case gemini
    case planner
    case opencode
    case pi

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .all: return "All Agents"
        case .claude: return "Claude"
        case .codex: return "Codex"
        case .gemini: return "Gemini"
        case .planner: return "Pocket Agent"
        case .opencode: return "Opencode"
        case .pi: return "Pi"
        }
    }

    /// Maps this chip to `TranscriptSearchRequest.kind`.
    public var transcriptKindWireValue: String? {
        switch self {
        case .all:
            return nil
        case .planner:
            return "planner"
        case .claude, .codex, .gemini, .opencode, .pi:
            return "coding"
        }
    }

    /// Maps this chip to `TranscriptSearchRequest.agents` (nil when not applicable).
    public var transcriptAgentsWireValues: [String]? {
        switch self {
        case .all, .planner:
            return nil
        case .claude:
            return ["claude"]
        case .codex:
            return ["codex"]
        case .gemini:
            // Antigravity/Gemini CLI uses `agy` in PocketAgent; include `gemini` for forward compatibility.
            return ["agy", "gemini"]
        case .opencode:
            return ["opencode"]
        case .pi:
            return ["pi"]
        }
    }
}

/// Structured query options passed to `NativeGlobalSearchRequestBuilder` and `NativeGlobalSearchService`.
public struct NativeGlobalSearchQueryOptions: Equatable, Hashable, Sendable {
    public var scope: NativeGlobalSearchScope
    public var hostID: String?
    public var agentFilter: NativeGlobalSearchAgentFilter
    public var vaultFilter: String?
    public var dateWindow: NativeGlobalSearchDateWindow
    public var sort: NativeGlobalSearchSort
    public var includeHidden: Bool
    public var limit: Int

    public init(
        scope: NativeGlobalSearchScope = .all,
        hostID: String? = nil,
        agentFilter: NativeGlobalSearchAgentFilter = .all,
        vaultFilter: String? = nil,
        dateWindow: NativeGlobalSearchDateWindow = .any,
        sort: NativeGlobalSearchSort = .relevance,
        includeHidden: Bool = false,
        limit: Int = 30
    ) {
        self.scope = scope
        self.hostID = hostID
        self.agentFilter = agentFilter
        self.vaultFilter = vaultFilter
        self.dateWindow = dateWindow
        self.sort = sort
        self.includeHidden = includeHidden
        self.limit = max(1, min(50, limit))
    }

    public var hasActiveFilters: Bool {
        scope != .all
            || (hostID?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            || agentFilter != .all
            || (vaultFilter?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            || dateWindow != .any
            || sort != .relevance
            || includeHidden
    }
}

// MARK: - Safe Highlighted Snippet Parser (Zero HTML Parsing)

/// One plain-text or highlighted segment extracted from a backend search snippet.
public struct GlobalSearchSnippetSegment: Equatable, Hashable, Sendable {
    public let text: String
    public let isHighlighted: Bool

    public init(text: String, isHighlighted: Bool) {
        self.text = text
        self.isHighlighted = isHighlighted
    }
}

/// Safely splits `<mark>…</mark>` snippet markers into plain text segments without
/// ever interpreting HTML, scripts, or entities. When a snippet carries no `<mark>`
/// tags (such as plain Notes excerpts), optionally highlights case-insensitive
/// query terms safely.
public enum GlobalSearchSnippetParser {
    private static let openTag = "<mark>"
    private static let closeTag = "</mark>"

    public static func parse(
        _ snippet: String,
        fallbackHighlightQuery: String? = nil
    ) -> [GlobalSearchSnippetSegment] {
        guard !snippet.isEmpty else { return [] }

        var segments: [GlobalSearchSnippetSegment] = []
        var cursor = snippet.startIndex
        var foundMark = false

        while cursor < snippet.endIndex {
            guard let openRange = snippet.range(
                of: openTag,
                options: [.caseInsensitive],
                range: cursor..<snippet.endIndex
            ),
            let closeRange = snippet.range(
                of: closeTag,
                options: [.caseInsensitive],
                range: openRange.upperBound..<snippet.endIndex
            ) else {
                let tail = String(snippet[cursor...])
                if !tail.isEmpty {
                    segments.append(GlobalSearchSnippetSegment(text: tail, isHighlighted: false))
                }
                break
            }

            foundMark = true
            if openRange.lowerBound > cursor {
                segments.append(GlobalSearchSnippetSegment(
                    text: String(snippet[cursor..<openRange.lowerBound]),
                    isHighlighted: false
                ))
            }
            let inner = String(snippet[openRange.upperBound..<closeRange.lowerBound])
            if !inner.isEmpty {
                segments.append(GlobalSearchSnippetSegment(text: inner, isHighlighted: true))
            }
            cursor = closeRange.upperBound
        }

        if foundMark {
            return coalesce(segments)
        }

        if let query = fallbackHighlightQuery {
            return highlightFallbackTerms(in: snippet, query: query)
        }
        return [GlobalSearchSnippetSegment(text: snippet, isHighlighted: false)]
    }

    public static func plainText(_ snippet: String) -> String {
        parse(snippet, fallbackHighlightQuery: nil).map(\.text).joined()
    }

    private static func highlightFallbackTerms(
        in text: String,
        query: String
    ) -> [GlobalSearchSnippetSegment] {
        let terms = query
            .split(whereSeparator: { $0.isWhitespace })
            .map { String($0).trimmingCharacters(in: .punctuationCharacters) }
            .filter { $0.count >= 2 }
        guard !terms.isEmpty else {
            return [GlobalSearchSnippetSegment(text: text, isHighlighted: false)]
        }

        // Collect all case-insensitive match ranges and merge overlapping ones.
        var ranges: [Range<String.Index>] = []
        for term in terms {
            var searchStart = text.startIndex
            while searchStart < text.endIndex,
                  let found = text.range(
                      of: term,
                      options: [.caseInsensitive, .diacriticInsensitive],
                      range: searchStart..<text.endIndex
                  ) {
                ranges.append(found)
                searchStart = found.upperBound
            }
        }
        guard !ranges.isEmpty else {
            return [GlobalSearchSnippetSegment(text: text, isHighlighted: false)]
        }

        ranges.sort { lhs, rhs in
            if lhs.lowerBound != rhs.lowerBound {
                return lhs.lowerBound < rhs.lowerBound
            }
            return lhs.upperBound > rhs.upperBound
        }

        var merged: [Range<String.Index>] = []
        for range in ranges {
            if let last = merged.last, range.lowerBound <= last.upperBound {
                let newUpper = max(last.upperBound, range.upperBound)
                merged[merged.count - 1] = last.lowerBound..<newUpper
            } else {
                merged.append(range)
            }
        }

        var out: [GlobalSearchSnippetSegment] = []
        var cursor = text.startIndex
        for range in merged {
            if range.lowerBound > cursor {
                out.append(GlobalSearchSnippetSegment(
                    text: String(text[cursor..<range.lowerBound]),
                    isHighlighted: false
                ))
            }
            out.append(GlobalSearchSnippetSegment(
                text: String(text[range]),
                isHighlighted: true
            ))
            cursor = range.upperBound
        }
        if cursor < text.endIndex {
            out.append(GlobalSearchSnippetSegment(
                text: String(text[cursor...]),
                isHighlighted: false
            ))
        }
        return coalesce(out)
    }

    private static func coalesce(_ segments: [GlobalSearchSnippetSegment]) -> [GlobalSearchSnippetSegment] {
        var out: [GlobalSearchSnippetSegment] = []
        for segment in segments where !segment.text.isEmpty {
            if let last = out.last, last.isHighlighted == segment.isHighlighted {
                out[out.count - 1] = GlobalSearchSnippetSegment(
                    text: last.text + segment.text,
                    isHighlighted: last.isHighlighted
                )
            } else {
                out.append(segment)
            }
        }
        return out
    }
}

// MARK: - Protocol DTOs & Normalized Domain Models

public enum NativeTranscriptSearchIndexMode: String, Codable, Equatable, Hashable, Sendable {
    case off
    case keyword
    case embeddings
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = NativeTranscriptSearchIndexMode(rawValue: raw) ?? .unknown
    }
}

public enum NativeTranscriptSearchState: String, Codable, Equatable, Hashable, Sendable {
    case disabled
    case indexing
    case backfilling
    case idle
    case degraded
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = NativeTranscriptSearchState(rawValue: raw) ?? .unknown
    }
}

public enum NativeTranscriptSearchExecutionMode: String, Codable, Equatable, Hashable, Sendable {
    case disabled
    case keyword
    case hybrid
    case degraded
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = NativeTranscriptSearchExecutionMode(rawValue: raw) ?? .unknown
    }
}

public enum NativeTranscriptSearchMatchType: String, Codable, Equatable, Hashable, Sendable {
    case keyword
    case semantic
    case hybrid
    case unknown

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = NativeTranscriptSearchMatchType(rawValue: raw) ?? .unknown
    }

    public var badgeLabel: String? {
        switch self {
        case .hybrid: return "Hybrid"
        case .semantic: return "Semantic"
        case .keyword: return "Keyword"
        case .unknown: return nil
        }
    }
}

public struct NativeTranscriptSearchBackfillStatus: Codable, Equatable, Hashable, Sendable {
    public let pending: Int
    public let completed: Int
    public let failed: Int
    public let running: Bool
    public let lastError: String?

    public init(
        pending: Int = 0,
        completed: Int = 0,
        failed: Int = 0,
        running: Bool = false,
        lastError: String? = nil
    ) {
        self.pending = max(0, pending)
        self.completed = max(0, completed)
        self.failed = max(0, failed)
        self.running = running
        self.lastError = lastError
    }
}

/// Decoded `GET [/h/<hostId>]/api/transcripts/search/status` response.
public struct NativeTranscriptSearchStatus: Codable, Equatable, Hashable, Sendable {
    public let mode: NativeTranscriptSearchIndexMode
    public let state: NativeTranscriptSearchState
    public let sourceCount: Int
    public let chunkCount: Int
    public let embeddedCount: Int
    public let pendingEmbeddings: Int
    public let backfill: NativeTranscriptSearchBackfillStatus
    public let embeddingConfigured: Bool
    public let embeddingProviderLabel: String?
    public let embeddingModelId: String?
    public let embeddingMaxAgeDays: Int?
    public let degradedError: String?

    public init(
        mode: NativeTranscriptSearchIndexMode,
        state: NativeTranscriptSearchState,
        sourceCount: Int = 0,
        chunkCount: Int = 0,
        embeddedCount: Int = 0,
        pendingEmbeddings: Int = 0,
        backfill: NativeTranscriptSearchBackfillStatus = NativeTranscriptSearchBackfillStatus(),
        embeddingConfigured: Bool = false,
        embeddingProviderLabel: String? = nil,
        embeddingModelId: String? = nil,
        embeddingMaxAgeDays: Int? = nil,
        degradedError: String? = nil
    ) {
        self.mode = mode
        self.state = state
        self.sourceCount = max(0, sourceCount)
        self.chunkCount = max(0, chunkCount)
        self.embeddedCount = max(0, embeddedCount)
        self.pendingEmbeddings = max(0, pendingEmbeddings)
        self.backfill = backfill
        self.embeddingConfigured = embeddingConfigured
        self.embeddingProviderLabel = embeddingProviderLabel
        self.embeddingModelId = embeddingModelId
        self.embeddingMaxAgeDays = embeddingMaxAgeDays
        self.degradedError = degradedError
    }

    public var compactStatusNotice: String? {
        switch state {
        case .disabled:
            return "Chat transcript indexing is turned off on this host."
        case .indexing, .backfilling:
            if backfill.pending > 0 {
                return "Indexing chat transcripts (\(backfill.completed) done, \(backfill.pending) pending)…"
            }
            return "Indexing chat transcripts…"
        case .degraded:
            if let err = degradedError, !err.isEmpty {
                return "Transcript search degraded to keyword mode: \(err)"
            }
            return "Transcript search degraded to keyword mode."
        case .idle, .unknown:
            return nil
        }
    }
}

/// Calm per-host notice for Hub partial-host failure or older unsupported backends.
public struct NativeGlobalSearchHostIssue: Identifiable, Equatable, Hashable, Sendable {
    public enum Kind: String, Equatable, Hashable, Sendable {
        case error
        case unsupported
    }

    public enum Source: String, Equatable, Hashable, Sendable {
        case transcripts
        case notes
    }

    public let id: String
    public let kind: Kind
    public let source: Source
    public let hostID: String
    public let hostLabel: String
    public let message: String

    public init(
        kind: Kind,
        source: Source,
        hostID: String,
        hostLabel: String,
        message: String
    ) {
        self.id = "\(source.rawValue):\(kind.rawValue):\(hostID)"
        self.kind = kind
        self.source = source
        self.hostID = hostID
        self.hostLabel = hostLabel.isEmpty ? hostID : hostLabel
        self.message = message
    }
}

public struct NativeGlobalSearchHostStatus: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let hostID: String
    public let hostLabel: String
    public let status: String
    public let hitCount: Int
    public let searchMode: String?
    public let reason: String?

    public init(
        hostID: String,
        hostLabel: String,
        status: String,
        hitCount: Int,
        searchMode: String? = nil,
        reason: String? = nil
    ) {
        self.id = hostID
        self.hostID = hostID
        self.hostLabel = hostLabel.isEmpty ? hostID : hostLabel
        self.status = status
        self.hitCount = max(0, hitCount)
        self.searchMode = searchMode
        self.reason = reason
    }
}

/// One normalized chat transcript search hit (standalone or Hub).
public struct NativeGlobalSearchTranscriptHit: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let sourceKey: String
    public let kind: String // "coding" | "planner"
    public let agent: String
    public let agentDisplayName: String
    public let title: String
    public let sessionID: String?
    public let conversationID: String?
    public let plannerChatID: String?
    public let plannerWorkspaceID: String?
    public let plannerWorkspaceName: String?
    public let cwd: String?
    public let workspaceLabel: String?
    public let gitBranch: String?
    public let isLive: Bool
    public let turnIndex: Int
    public let eventID: String?
    public let turnAtMs: Int64?
    public let updatedAtMs: Int64
    public let snippet: String
    public let toolSummary: String?
    public let score: Double
    public let matchType: NativeTranscriptSearchMatchType
    public let additionalMatches: Int
    public let hostID: String?
    public let hostLabel: String?
    public let deepLink: String?

    public init(
        sourceKey: String,
        kind: String,
        agent: String,
        agentDisplayName: String,
        title: String,
        sessionID: String? = nil,
        conversationID: String? = nil,
        plannerChatID: String? = nil,
        plannerWorkspaceID: String? = nil,
        plannerWorkspaceName: String? = nil,
        cwd: String? = nil,
        workspaceLabel: String? = nil,
        gitBranch: String? = nil,
        isLive: Bool = false,
        turnIndex: Int = 0,
        eventID: String? = nil,
        turnAtMs: Int64? = nil,
        updatedAtMs: Int64 = 0,
        snippet: String,
        toolSummary: String? = nil,
        score: Double = 0,
        matchType: NativeTranscriptSearchMatchType = .keyword,
        additionalMatches: Int = 0,
        hostID: String? = nil,
        hostLabel: String? = nil,
        deepLink: String? = nil
    ) {
        self.sourceKey = sourceKey
        self.kind = kind
        self.agent = agent
        self.agentDisplayName = agentDisplayName
        self.title = title
        self.sessionID = sessionID
        self.conversationID = conversationID
        self.plannerChatID = plannerChatID
        self.plannerWorkspaceID = plannerWorkspaceID
        self.plannerWorkspaceName = plannerWorkspaceName
        self.cwd = cwd
        self.workspaceLabel = workspaceLabel
        self.gitBranch = gitBranch
        self.isLive = isLive
        self.turnIndex = max(0, turnIndex)
        self.eventID = eventID
        self.turnAtMs = turnAtMs
        self.updatedAtMs = updatedAtMs
        self.snippet = snippet
        self.toolSummary = toolSummary
        self.score = score
        self.matchType = matchType
        self.additionalMatches = max(0, additionalMatches)
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.deepLink = deepLink
        let eventPart = eventID ?? ""
        self.id = "tx:\(hostID ?? "local"):\(sourceKey):\(max(0, turnIndex)):\(eventPart)"
    }

    public var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if kind == "planner" {
            return plannerWorkspaceName ?? "Pocket Agent"
        }
        return agentDisplayName.isEmpty ? agent : agentDisplayName
    }

    public var effectiveTimestampMs: Int64 {
        turnAtMs ?? updatedAtMs
    }

    public var effectiveDate: Date? {
        let ms = effectiveTimestampMs
        guard ms > 0 else { return nil }
        return Date(timeIntervalSince1970: Double(ms) / 1_000.0)
    }

    public var isPlannerChat: Bool {
        kind == "planner"
    }

    public func snippetSegments(query: String? = nil) -> [GlobalSearchSnippetSegment] {
        GlobalSearchSnippetParser.parse(snippet, fallbackHighlightQuery: query)
    }

    /// Resolves the 1-tap `NativeChatView` destination matching `TranscriptSearch.tsx`'s
    /// `resolveSearchHitRoute` precedence.
    public func resolveNativeTarget() -> FastPathTargetSelection? {
        if kind == "planner" {
            guard let chatID = plannerChatID?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !chatID.isEmpty else {
                return nil
            }
            return .plannerChat(
                chatID: chatID,
                hostID: hostID,
                title: displayTitle,
                workspaceName: plannerWorkspaceName,
                skipToolApprovalsEnabled: false
            )
        }

        let agentLower = agent.lowercased()
        let isClaudeFamily = agentLower == "claude" || agentLower.hasPrefix("claude-")
        let cleanSessionID = sessionID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanConvID = conversationID?.trimmingCharacters(in: .whitespacesAndNewlines)

        if let sid = cleanSessionID, !sid.isEmpty, (isLive || !isClaudeFamily || (cleanConvID?.isEmpty ?? true)) {
            return .codingSession(
                sessionID: sid,
                hostID: hostID,
                title: displayTitle,
                agentDisplayName: agentDisplayName.isEmpty ? agent : agentDisplayName,
                cwd: cwd,
                isLive: isLive,
                skipPermissionsEnabled: false
            )
        }

        if let cid = cleanConvID, !cid.isEmpty {
            return .conversation(
                conversationID: cid,
                hostID: hostID,
                title: displayTitle,
                agentDisplayName: agentDisplayName.isEmpty ? agent : agentDisplayName,
                cwd: cwd
            )
        }

        if let sid = cleanSessionID, !sid.isEmpty {
            return .codingSession(
                sessionID: sid,
                hostID: hostID,
                title: displayTitle,
                agentDisplayName: agentDisplayName.isEmpty ? agent : agentDisplayName,
                cwd: cwd,
                isLive: isLive,
                skipPermissionsEnabled: false
            )
        }

        return nil
    }

    /// Exact hash route for the 1-tap **Full Web View** fallback, preserving `?turn=&event=`.
    public func fullWebHashRoute() -> String {
        if let rawLink = deepLink?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawLink.isEmpty {
            let normalized = rawLink.hasPrefix("/#/") ? String(rawLink.dropFirst()) : rawLink
            if normalized.hasPrefix("#/") {
                return normalized
            }
        }
        guard let target = resolveNativeTarget() else {
            return FastPathRouteBuilder.homeHash(hostID: hostID)
        }
        return FastPathRouteBuilder.withJumpParams(
            baseHash: target.fullWebHashRoute,
            turnIndex: turnIndex,
            eventID: eventID
        )
    }
}

/// Optional Ink notebook page hit metadata (`packages/protocol/src/notes.ts`).
public struct NativeGlobalSearchNoteInkMatch: Codable, Equatable, Hashable, Sendable {
    public let page: Int
    public let groupId: String?
    public let date: String?
    public let displayDate: String?
    public let context: String?
    public let matchedText: String?
    public let summary: String?

    public init(
        page: Int,
        groupId: String? = nil,
        date: String? = nil,
        displayDate: String? = nil,
        context: String? = nil,
        matchedText: String? = nil,
        summary: String? = nil
    ) {
        self.page = max(1, page)
        self.groupId = groupId
        self.date = date
        self.displayDate = displayDate
        self.context = context
        self.matchedText = matchedText
        self.summary = summary
    }
}

/// One normalized Notes vault search hit (standalone or Hub).
public struct NativeGlobalSearchNoteHit: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let vaultID: String
    public let vaultName: String
    public let path: String
    public let kind: String
    public let version: String
    public let ordinal: Int
    public let location: String
    public let snippet: String
    public let score: Double
    public let matchType: String
    public let hostID: String?
    public let hostLabel: String?
    public let deepLink: String?
    public let inkMatch: NativeGlobalSearchNoteInkMatch?

    public init(
        vaultID: String,
        vaultName: String,
        path: String,
        kind: String = "markdown",
        version: String = "",
        ordinal: Int = 0,
        location: String = "",
        snippet: String,
        score: Double = 0,
        matchType: String = "keyword",
        hostID: String? = nil,
        hostLabel: String? = nil,
        deepLink: String? = nil,
        inkMatch: NativeGlobalSearchNoteInkMatch? = nil
    ) {
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.path = path
        self.kind = kind
        self.version = version
        self.ordinal = max(0, ordinal)
        self.location = location
        self.snippet = snippet
        self.score = score
        self.matchType = matchType
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.deepLink = deepLink
        self.inkMatch = inkMatch
        self.id = "note:\(hostID ?? "local"):\(vaultID):\(path):\(max(0, ordinal))"
    }

    public var displayTitle: String {
        let lastComponent = (path as NSString).lastPathComponent
        if lastComponent.lowercased().hasSuffix(".md") {
            return String(lastComponent.dropLast(3))
        }
        return lastComponent.isEmpty ? path : lastComponent
    }

    public var matchTypeBadgeLabel: String? {
        switch matchType.lowercased() {
        case "hybrid": return "Hybrid"
        case "semantic": return "Semantic"
        case "keyword": return "Keyword"
        default: return nil
        }
    }

    public func snippetSegments(query: String? = nil) -> [GlobalSearchSnippetSegment] {
        GlobalSearchSnippetParser.parse(snippet, fallbackHighlightQuery: query)
    }

    /// Resolves the 1-tap `NativeNoteReaderView` destination (refusing `.obsidian/` or unsafe paths).
    public func resolveNativeTarget() -> FastPathTargetSelection? {
        guard let safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            return nil
        }
        return .notesVault(
            vaultID: vaultID,
            hostID: hostID,
            name: vaultName.isEmpty ? "Notes Vault" : vaultName,
            initialNotePath: safePath
        )
    }

    /// Exact hash route for the 1-tap **Full Editor** fallback.
    public func fullWebHashRoute() -> String {
        if let rawLink = deepLink?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawLink.isEmpty {
            let normalized = rawLink.hasPrefix("/#/") ? String(rawLink.dropFirst()) : rawLink
            if normalized.hasPrefix("#/") {
                return normalized
            }
        }
        if let safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) {
            return FastPathRouteBuilder.notesDocumentHash(
                vaultID: vaultID,
                notePath: safePath,
                hostID: hostID
            )
        }
        return FastPathRouteBuilder.notesVaultHash(vaultID: vaultID, hostID: hostID)
    }
}

public struct NativeGlobalSearchTranscriptResponse: Equatable, Sendable {
    public let query: String
    public let mode: NativeTranscriptSearchExecutionMode?
    public let degradedReason: String?
    public let status: NativeTranscriptSearchStatus?
    public let hits: [NativeGlobalSearchTranscriptHit]
    public let hostIssues: [NativeGlobalSearchHostIssue]
    public let hostsSearched: [NativeGlobalSearchHostStatus]

    public init(
        query: String,
        mode: NativeTranscriptSearchExecutionMode? = nil,
        degradedReason: String? = nil,
        status: NativeTranscriptSearchStatus? = nil,
        hits: [NativeGlobalSearchTranscriptHit] = [],
        hostIssues: [NativeGlobalSearchHostIssue] = [],
        hostsSearched: [NativeGlobalSearchHostStatus] = []
    ) {
        self.query = query
        self.mode = mode
        self.degradedReason = degradedReason
        self.status = status
        self.hits = hits
        self.hostIssues = hostIssues
        self.hostsSearched = hostsSearched
    }
}

public struct NativeGlobalSearchNotesResponse: Equatable, Sendable {
    public let query: String
    public let mode: String?
    public let degradedReason: String?
    public let vaultNamesSearched: [String]
    public let hits: [NativeGlobalSearchNoteHit]
    public let hostIssues: [NativeGlobalSearchHostIssue]
    public let hostsSearched: [NativeGlobalSearchHostStatus]

    public init(
        query: String,
        mode: String? = nil,
        degradedReason: String? = nil,
        vaultNamesSearched: [String] = [],
        hits: [NativeGlobalSearchNoteHit] = [],
        hostIssues: [NativeGlobalSearchHostIssue] = [],
        hostsSearched: [NativeGlobalSearchHostStatus] = []
    ) {
        self.query = query
        self.mode = mode
        self.degradedReason = degradedReason
        self.vaultNamesSearched = vaultNamesSearched
        self.hits = hits
        self.hostIssues = hostIssues
        self.hostsSearched = hostsSearched
    }
}

// MARK: - Errors

public enum NativeGlobalSearchError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case unauthorized
    case crossOriginRedirectRefused
    case unsupported(String)
    case serverError(statusCode: Int, message: String)
    case decodingError(String)
    case networkError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to search transcripts and notes."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .unauthorized:
            return "Sign in required to search."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .unsupported(let msg):
            return msg.isEmpty ? "Search is not supported by this host yet." : msg
        case .serverError(let code, let msg):
            return msg.isEmpty ? "Server returned HTTP \(code)." : msg
        case .decodingError(let msg):
            return msg.isEmpty ? "Could not decode search response." : msg
        case .networkError(let msg):
            return msg.isEmpty ? "Search request failed." : msg
        }
    }
}

// MARK: - Pure Request Builders (Zero Disk Cache, Same-Origin Cookie Auth)

public enum NativeGlobalSearchRequestBuilder {
    public static let maxQueryLength = 2_000

    public static func transcriptSearchRequest(
        baseURLString: String,
        serverKind: ServerKind,
        query: String,
        options: NativeGlobalSearchQueryOptions = NativeGlobalSearchQueryOptions(),
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1_000),
        cookieHeader: String
    ) -> URLRequest? {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let boundedQuery = String(trimmed.prefix(maxQueryLength))

        struct TranscriptSearchBody: Encodable {
            let query: String
            let hosts: [String]?
            let kind: String?
            let agents: [String]?
            let dateFrom: Int64?
            let includeHidden: Bool
            let sort: String
            let groupByChat: Bool
            let limit: Int
        }

        let isHub = serverKind == .hub
        let safeHostID = sanitizeHostID(options.hostID)
        let hostsField: [String]? = (isHub && safeHostID != nil) ? [safeHostID!] : nil
        let dateFrom = options.dateWindow.dateFromEpochMs(nowMs: nowMs)
        let path = isHub ? "/api/hub/transcripts/search" : "/api/transcripts/search"

        let body = TranscriptSearchBody(
            query: boundedQuery,
            hosts: hostsField,
            kind: options.agentFilter.transcriptKindWireValue,
            agents: options.agentFilter.transcriptAgentsWireValues,
            dateFrom: dateFrom,
            includeHidden: options.includeHidden,
            sort: options.sort.rawValue,
            groupByChat: true,
            limit: max(1, min(50, options.limit))
        )

        return makeJSONPost(
            baseURLString: baseURLString,
            path: path,
            body: body,
            cookieHeader: cookieHeader
        )
    }

    public static func transcriptSearchStatusRequest(
        baseURLString: String,
        hostID: String? = nil,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: sanitizeHostID(hostID))
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/transcripts/search/status",
            cookieHeader: cookieHeader
        )
    }

    public static func notesSearchRequest(
        baseURLString: String,
        serverKind: ServerKind,
        query: String,
        options: NativeGlobalSearchQueryOptions = NativeGlobalSearchQueryOptions(),
        cookieHeader: String
    ) -> URLRequest? {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let boundedQuery = String(trimmed.prefix(maxQueryLength))

        struct NotesSearchBody: Encodable {
            let query: String
            let hosts: [String]?
            let vaults: [String]?
            let limit: Int
        }

        let isHub = serverKind == .hub
        let safeHostID = sanitizeHostID(options.hostID)
        let hostsField: [String]? = (isHub && safeHostID != nil) ? [safeHostID!] : nil
        let trimmedVault = options.vaultFilter?.trimmingCharacters(in: .whitespacesAndNewlines)
        let vaultsField: [String]? = (trimmedVault?.isEmpty == false) ? [String(trimmedVault!.prefix(200))] : nil
        let path = isHub ? "/api/hub/notes/search" : "/api/notes/search"

        let body = NotesSearchBody(
            query: boundedQuery,
            hosts: hostsField,
            vaults: vaultsField,
            limit: max(1, min(50, options.limit))
        )

        return makeJSONPost(
            baseURLString: baseURLString,
            path: path,
            body: body,
            cookieHeader: cookieHeader
        )
    }

    private static func sanitizeHostID(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, NativeChromeValidator.isValidOpaqueID(trimmed) else { return nil }
        return trimmed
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
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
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
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }
}

// MARK: - Wire Decoders

public enum NativeGlobalSearchDecoder {
    private struct ErrorEnvelopeDTO: Decodable {
        struct ErrorBody: Decodable {
            let code: String?
            let message: String?
        }
        let error: ErrorBody?
    }

    private struct TranscriptHitDTO: Decodable {
        let sourceKey: String
        let kind: String
        let agent: String
        let agentDisplayName: String?
        let title: String?
        let sessionId: String?
        let conversationId: String?
        let plannerChatId: String?
        let plannerWorkspaceId: String?
        let plannerWorkspaceName: String?
        let cwd: String?
        let workspaceLabel: String?
        let gitBranch: String?
        let live: Bool?
        let turnIndex: Int?
        let eventId: String?
        let turnAt: Int64?
        let updatedAt: Int64?
        let snippet: String?
        let toolSummary: String?
        let score: Double?
        let matchType: NativeTranscriptSearchMatchType?
        let additionalMatches: Int?
        // Hub fields (optional in standalone responses)
        let host: String?
        let hostLabel: String?
        let deepLink: String?
    }

    private struct StandaloneTranscriptResponseDTO: Decodable {
        let query: String?
        let mode: NativeTranscriptSearchExecutionMode?
        let degradedReason: String?
        let status: NativeTranscriptSearchStatus?
        let hits: [TranscriptHitDTO]
    }

    private struct HubUnsupportedHostDTO: Decodable {
        let host: String
        let label: String?
        let reason: String?
    }

    private struct HubErrorHostDTO: Decodable {
        let host: String
        let label: String?
        let error: String?
    }

    private struct HubTranscriptHostStatusDTO: Decodable {
        let host: String
        let label: String?
        let status: String?
        let hitCount: Int?
        let searchMode: String?
        let reason: String?
    }

    private struct HubTranscriptResponseDTO: Decodable {
        let query: String?
        let hits: [TranscriptHitDTO]
        let unsupported: [HubUnsupportedHostDTO]?
        let errors: [HubErrorHostDTO]?
        let hostsSearched: [HubTranscriptHostStatusDTO]?
    }

    private struct NoteHitDTO: Decodable {
        let vaultId: String
        let vault: String?
        let path: String
        let kind: String?
        let version: String?
        let ordinal: Int?
        let location: String?
        let snippet: String?
        let score: Double?
        let matchType: String?
        let inkMatch: NativeGlobalSearchNoteInkMatch?
        // Hub fields (optional in standalone responses)
        let host: String?
        let hostLabel: String?
        let deepLink: String?
    }

    private struct NoteVaultSummaryDTO: Decodable {
        let id: String?
        let name: String?
    }

    private struct StandaloneNotesResponseDTO: Decodable {
        let query: String?
        let mode: String?
        let degradedReason: String?
        let vaultsSearched: [NoteVaultSummaryDTO]?
        let results: [NoteHitDTO]
    }

    private struct HubNotesHostStatusDTO: Decodable {
        let host: String
        let label: String?
        let status: String?
        let hitCount: Int?
        let vaultsSearched: [NoteVaultSummaryDTO]?
        let reason: String?
    }

    private struct HubNotesResponseDTO: Decodable {
        let query: String?
        let results: [NoteHitDTO]
        let unsupported: [HubUnsupportedHostDTO]?
        let errors: [HubErrorHostDTO]?
        let hostsSearched: [HubNotesHostStatusDTO]?
    }

    public static func extractErrorMessage(from data: Data) -> String? {
        let envelope = try? JSONDecoder().decode(ErrorEnvelopeDTO.self, from: data)
        let msg = envelope?.error?.message?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (msg?.isEmpty == false) ? msg : nil
    }

    public static func decodeTranscriptStatus(from data: Data) throws -> NativeTranscriptSearchStatus {
        do {
            return try JSONDecoder().decode(NativeTranscriptSearchStatus.self, from: data)
        } catch {
            throw NativeGlobalSearchError.decodingError("Invalid transcript search status payload.")
        }
    }

    public static func decodeTranscriptSearch(
        from data: Data,
        isHub: Bool
    ) throws -> NativeGlobalSearchTranscriptResponse {
        let decoder = JSONDecoder()
        if isHub {
            guard let dto = try? decoder.decode(HubTranscriptResponseDTO.self, from: data) else {
                throw NativeGlobalSearchError.decodingError("Invalid Hub transcript search payload.")
            }
            let hits = dto.hits.map { mapTranscriptHit($0) }
            var issues: [NativeGlobalSearchHostIssue] = []
            for errHost in dto.errors ?? [] {
                issues.append(NativeGlobalSearchHostIssue(
                    kind: .error,
                    source: .transcripts,
                    hostID: errHost.host,
                    hostLabel: errHost.label ?? errHost.host,
                    message: errHost.error ?? "Host unavailable."
                ))
            }
            for unsup in dto.unsupported ?? [] {
                issues.append(NativeGlobalSearchHostIssue(
                    kind: .unsupported,
                    source: .transcripts,
                    hostID: unsup.host,
                    hostLabel: unsup.label ?? unsup.host,
                    message: unsup.reason ?? "Chat transcript search unsupported on this host."
                ))
            }
            let hostStatuses = (dto.hostsSearched ?? []).map {
                NativeGlobalSearchHostStatus(
                    hostID: $0.host,
                    hostLabel: $0.label ?? $0.host,
                    status: $0.status ?? "ok",
                    hitCount: $0.hitCount ?? 0,
                    searchMode: $0.searchMode,
                    reason: $0.reason
                )
            }
            return NativeGlobalSearchTranscriptResponse(
                query: dto.query ?? "",
                mode: nil,
                degradedReason: nil,
                status: nil,
                hits: hits,
                hostIssues: issues,
                hostsSearched: hostStatuses
            )
        } else {
            guard let dto = try? decoder.decode(StandaloneTranscriptResponseDTO.self, from: data) else {
                throw NativeGlobalSearchError.decodingError("Invalid transcript search payload.")
            }
            return NativeGlobalSearchTranscriptResponse(
                query: dto.query ?? "",
                mode: dto.mode,
                degradedReason: dto.degradedReason,
                status: dto.status,
                hits: dto.hits.map { mapTranscriptHit($0) },
                hostIssues: [],
                hostsSearched: []
            )
        }
    }

    public static func decodeNotesSearch(
        from data: Data,
        isHub: Bool
    ) throws -> NativeGlobalSearchNotesResponse {
        let decoder = JSONDecoder()
        if isHub {
            guard let dto = try? decoder.decode(HubNotesResponseDTO.self, from: data) else {
                throw NativeGlobalSearchError.decodingError("Invalid Hub notes search payload.")
            }
            let hits = dto.results.compactMap { mapNoteHit($0) }
            var issues: [NativeGlobalSearchHostIssue] = []
            for errHost in dto.errors ?? [] {
                issues.append(NativeGlobalSearchHostIssue(
                    kind: .error,
                    source: .notes,
                    hostID: errHost.host,
                    hostLabel: errHost.label ?? errHost.host,
                    message: errHost.error ?? "Host unavailable."
                ))
            }
            for unsup in dto.unsupported ?? [] {
                issues.append(NativeGlobalSearchHostIssue(
                    kind: .unsupported,
                    source: .notes,
                    hostID: unsup.host,
                    hostLabel: unsup.label ?? unsup.host,
                    message: unsup.reason ?? "Notes search unsupported on this host."
                ))
            }
            var vaultSet: [String] = []
            var seenVaults = Set<String>()
            let hostStatuses = (dto.hostsSearched ?? []).map { entry -> NativeGlobalSearchHostStatus in
                for vault in entry.vaultsSearched ?? [] {
                    if let name = vault.name?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !name.isEmpty,
                       seenVaults.insert(name.lowercased()).inserted {
                        vaultSet.append(name)
                    }
                }
                return NativeGlobalSearchHostStatus(
                    hostID: entry.host,
                    hostLabel: entry.label ?? entry.host,
                    status: entry.status ?? "ok",
                    hitCount: entry.hitCount ?? 0,
                    searchMode: nil,
                    reason: entry.reason
                )
            }
            return NativeGlobalSearchNotesResponse(
                query: dto.query ?? "",
                mode: nil,
                degradedReason: nil,
                vaultNamesSearched: vaultSet,
                hits: hits,
                hostIssues: issues,
                hostsSearched: hostStatuses
            )
        } else {
            guard let dto = try? decoder.decode(StandaloneNotesResponseDTO.self, from: data) else {
                throw NativeGlobalSearchError.decodingError("Invalid notes search payload.")
            }
            let vaultNames = (dto.vaultsSearched ?? []).compactMap { vault -> String? in
                let name = vault.name?.trimmingCharacters(in: .whitespacesAndNewlines)
                return (name?.isEmpty == false) ? name : nil
            }
            return NativeGlobalSearchNotesResponse(
                query: dto.query ?? "",
                mode: dto.mode,
                degradedReason: dto.degradedReason,
                vaultNamesSearched: vaultNames,
                hits: dto.results.compactMap { mapNoteHit($0) },
                hostIssues: [],
                hostsSearched: []
            )
        }
    }

    private static func mapTranscriptHit(_ dto: TranscriptHitDTO) -> NativeGlobalSearchTranscriptHit {
        NativeGlobalSearchTranscriptHit(
            sourceKey: dto.sourceKey,
            kind: dto.kind,
            agent: dto.agent,
            agentDisplayName: dto.agentDisplayName ?? dto.agent,
            title: dto.title ?? "",
            sessionID: dto.sessionId,
            conversationID: dto.conversationId,
            plannerChatID: dto.plannerChatId,
            plannerWorkspaceID: dto.plannerWorkspaceId,
            plannerWorkspaceName: dto.plannerWorkspaceName,
            cwd: dto.cwd,
            workspaceLabel: dto.workspaceLabel,
            gitBranch: dto.gitBranch,
            isLive: dto.live ?? false,
            turnIndex: dto.turnIndex ?? 0,
            eventID: dto.eventId,
            turnAtMs: dto.turnAt,
            updatedAtMs: dto.updatedAt ?? 0,
            snippet: dto.snippet ?? "",
            toolSummary: dto.toolSummary,
            score: dto.score ?? 0,
            matchType: dto.matchType ?? .keyword,
            additionalMatches: dto.additionalMatches ?? 0,
            hostID: dto.host,
            hostLabel: dto.hostLabel,
            deepLink: dto.deepLink
        )
    }

    private static func mapNoteHit(_ dto: NoteHitDTO) -> NativeGlobalSearchNoteHit? {
        guard let safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(dto.path) else {
            return nil
        }
        return NativeGlobalSearchNoteHit(
            vaultID: dto.vaultId,
            vaultName: dto.vault ?? dto.vaultId,
            path: safePath,
            kind: dto.kind ?? "markdown",
            version: dto.version ?? "",
            ordinal: dto.ordinal ?? 0,
            location: dto.location ?? "",
            snippet: dto.snippet ?? "",
            score: dto.score ?? 0,
            matchType: dto.matchType ?? "keyword",
            hostID: dto.host,
            hostLabel: dto.hostLabel,
            deepLink: dto.deepLink,
            inkMatch: dto.inkMatch
        )
    }
}

// MARK: - Service Protocol & Authenticated Client

public protocol NativeGlobalSearchService: Sendable {
    func searchTranscripts(
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions
    ) async throws -> NativeGlobalSearchTranscriptResponse

    func fetchTranscriptStatus(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> NativeTranscriptSearchStatus

    func searchNotes(
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions
    ) async throws -> NativeGlobalSearchNotesResponse
}

/// Authenticated cookie/Hub global search client (`PA-399`) backed by `OriginGuard`
/// and `SameOriginRedirectDelegate` (`URLSessionHeadlessTransport`).
///
/// Privacy invariants:
/// - Ephemeral `URLSession` (`urlCache = nil`, `reloadIgnoringLocalCacheData`).
/// - Never logs raw search queries, filters, or result snippets.
/// - Never writes search queries or results to disk, `UserDefaults`, or Spotlight.
public final class NativeGlobalSearchClient: NativeGlobalSearchService, @unchecked Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func searchTranscripts(
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions
    ) async throws -> NativeGlobalSearchTranscriptResponse {
        let (normalized, originGuard, cookie) = try await authenticatedContext(for: profile)
        guard let req = NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
            baseURLString: normalized,
            serverKind: profile.kind,
            query: query,
            options: options,
            cookieHeader: cookie
        ) else {
            throw NativeGlobalSearchError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data, featureName: "Chat transcript search")
        return try NativeGlobalSearchDecoder.decodeTranscriptSearch(
            from: data,
            isHub: profile.kind == .hub
        )
    }

    public func fetchTranscriptStatus(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> NativeTranscriptSearchStatus {
        let (normalized, originGuard, cookie) = try await authenticatedContext(for: profile)
        guard let req = NativeGlobalSearchRequestBuilder.transcriptSearchStatusRequest(
            baseURLString: normalized,
            hostID: profile.kind == .hub ? hostID : nil,
            cookieHeader: cookie
        ) else {
            throw NativeGlobalSearchError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data, featureName: "Chat transcript search status")
        return try NativeGlobalSearchDecoder.decodeTranscriptStatus(from: data)
    }

    public func searchNotes(
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions
    ) async throws -> NativeGlobalSearchNotesResponse {
        let (normalized, originGuard, cookie) = try await authenticatedContext(for: profile)
        guard let req = NativeGlobalSearchRequestBuilder.notesSearchRequest(
            baseURLString: normalized,
            serverKind: profile.kind,
            query: query,
            options: options,
            cookieHeader: cookie
        ) else {
            throw NativeGlobalSearchError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data, featureName: "Notes search")
        return try NativeGlobalSearchDecoder.decodeNotesSearch(
            from: data,
            isHub: profile.kind == .hub
        )
    }

    private func authenticatedContext(
        for profile: ServerProfile
    ) async throws -> (normalized: String, originGuard: OriginGuard, cookieHeader: String) {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeGlobalSearchError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw NativeGlobalSearchError.unauthorized
        }
        return (normalized, originGuard, cookieHeader)
    }

    private func perform(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.data(for: request, originGuard: originGuard)
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            throw CancellationError()
        } catch let err as HeadlessClientError {
            switch err {
            case .appLocked:
                throw NativeGlobalSearchError.appLocked
            case .signedOut:
                throw NativeGlobalSearchError.unauthorized
            case .crossOriginRedirectRefused:
                throw NativeGlobalSearchError.crossOriginRedirectRefused
            case .notConfigured, .invalidServerURL:
                throw NativeGlobalSearchError.notConfigured
            default:
                throw NativeGlobalSearchError.networkError(err.localizedDescription)
            }
        } catch {
            throw NativeGlobalSearchError.networkError(error.localizedDescription)
        }
    }

    private func checkStatus(
        _ statusCode: Int,
        data: Data,
        featureName: String
    ) throws {
        if (200...299).contains(statusCode) { return }
        let message = NativeGlobalSearchDecoder.extractErrorMessage(from: data) ?? ""
        switch statusCode {
        case 401:
            throw NativeGlobalSearchError.unauthorized
        case 404:
            throw NativeGlobalSearchError.unsupported(
                message.isEmpty ? "\(featureName) is not supported on this host." : message
            )
        default:
            throw NativeGlobalSearchError.serverError(statusCode: statusCode, message: message)
        }
    }
}
