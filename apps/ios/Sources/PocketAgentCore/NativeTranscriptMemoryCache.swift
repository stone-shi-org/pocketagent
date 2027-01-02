import Foundation

// MARK: - Strictly RAM-Only Transcript LRU Cache (PA-466)
//
// Security & privacy invariants:
// - Strictly memory-only: NEVER persisted to disk, UserDefaults, App Group, iCloud,
//   Spotlight, or logs.
// - Bounded to 8 recently opened chats, 4,000 total timeline events, and 16 MiB
//   estimated RAM (evicting least-recently-used entries beyond any cap).
// - Immediately purged (`removeAll()`) on App Lock, logout / HTTP 401, server switch,
//   server URL edit, server delete, and OS memory warning.
// - Keyed by `(profileID, targetID)` and origin-checked against `profile.urlString` so
//   an edited server URL can never surface stale cross-origin transcript content.

public struct NativeTranscriptCacheKey: Hashable, Sendable {
    public let profileID: UUID
    public let targetID: String

    public init(profileID: UUID, targetID: String) {
        self.profileID = profileID
        self.targetID = targetID
    }
}

/// Pure in-memory replay snapshot of a recently viewed native chat transcript (`PA-466`).
/// Deliberately omits live `pendingApprovals`, `inFlightApprovalIDs`, and `isStreaming`
/// flags so frame 1 never displays stale approval buttons or frozen streaming spinners
/// before background sync / WS replay completes.
public struct NativeTranscriptSnapshot: Sendable {
    public let key: NativeTranscriptCacheKey
    public let originURLString: String
    public let timeline: [NativeChatTimelineItem]
    public let seenEventKeys: Set<String>
    public let promptHasImageIDs: Set<String>
    public let promptImagesByTimelineID: [String: NativeInlineImageData]
    public let compactionDetailsByID: [String: NativeChatCompactionDetail]
    public let commandOutputIDs: Set<String>
    public let pageDeltasByID: [String: NativeChatPageDeltaItem]
    public let turnChangedFilesByFooterID: [String: NativeTurnChangedFileRecord]
    public let toolMutationsByToolID: [String: [NativeToolFileMutation]]
    public let lastStructuredSeq: Int
    public let lastStructuredEpoch: String?
    public let hasAttachedStructuredOnce: Bool
    public let sessionIsLive: Bool
    public let isStreamClosedForSessionEnd: Bool
    public let latestTurnSuggestions: [String]
    public let promptSuggestion: String?
    public let touchedFiles: [String]
    public let transcriptAgentSessionID: String?
    public let transcriptCwd: String?
    public let latestTurnID: String?
    public let sessionMetadata: NativeChatSessionMetadata?
    public let plannerMetadata: NativeChatPlannerMetadata?
    public let conversationMetadata: NativeChatConversationMetadata?
    public let hasLoadedSessionOrConvMetadata: Bool
    public let availableModes: [NativeAgentModeInfo]
    public let activeModeID: String?
    public let availableModels: [NativeChatModelInfo]
    public let activeModelID: String?
    public let activeEffort: String?
    public let thinkingEnabled: Bool
    public let contextUsage: NativeContextUsage?
    public let rateLimit: NativeRateLimitInfo?
    public let artifactsSupported: Bool
    public let artifactsTotalCount: Int
    public let primaryArtifactCount: Int

    public init(
        key: NativeTranscriptCacheKey,
        originURLString: String,
        timeline: [NativeChatTimelineItem],
        seenEventKeys: Set<String> = [],
        promptHasImageIDs: Set<String> = [],
        promptImagesByTimelineID: [String: NativeInlineImageData] = [:],
        compactionDetailsByID: [String: NativeChatCompactionDetail] = [:],
        commandOutputIDs: Set<String> = [],
        pageDeltasByID: [String: NativeChatPageDeltaItem] = [:],
        turnChangedFilesByFooterID: [String: NativeTurnChangedFileRecord] = [:],
        toolMutationsByToolID: [String: [NativeToolFileMutation]] = [:],
        lastStructuredSeq: Int = 0,
        lastStructuredEpoch: String? = nil,
        hasAttachedStructuredOnce: Bool = false,
        sessionIsLive: Bool = true,
        isStreamClosedForSessionEnd: Bool = false,
        latestTurnSuggestions: [String] = [],
        promptSuggestion: String? = nil,
        touchedFiles: [String] = [],
        transcriptAgentSessionID: String? = nil,
        transcriptCwd: String? = nil,
        latestTurnID: String? = nil,
        sessionMetadata: NativeChatSessionMetadata? = nil,
        plannerMetadata: NativeChatPlannerMetadata? = nil,
        conversationMetadata: NativeChatConversationMetadata? = nil,
        hasLoadedSessionOrConvMetadata: Bool = false,
        availableModes: [NativeAgentModeInfo] = [],
        activeModeID: String? = nil,
        availableModels: [NativeChatModelInfo] = [],
        activeModelID: String? = nil,
        activeEffort: String? = nil,
        thinkingEnabled: Bool = true,
        contextUsage: NativeContextUsage? = nil,
        rateLimit: NativeRateLimitInfo? = nil,
        artifactsSupported: Bool = false,
        artifactsTotalCount: Int = 0,
        primaryArtifactCount: Int = 0
    ) {
        self.key = key
        self.originURLString = originURLString
        self.timeline = timeline.map(Self.clearStreamingFlag)
        self.seenEventKeys = seenEventKeys
        self.promptHasImageIDs = promptHasImageIDs
        self.promptImagesByTimelineID = promptImagesByTimelineID
        self.compactionDetailsByID = compactionDetailsByID
        self.commandOutputIDs = commandOutputIDs
        self.pageDeltasByID = pageDeltasByID
        self.turnChangedFilesByFooterID = turnChangedFilesByFooterID
        self.toolMutationsByToolID = toolMutationsByToolID
        self.lastStructuredSeq = max(0, lastStructuredSeq)
        self.lastStructuredEpoch = lastStructuredEpoch
        self.hasAttachedStructuredOnce = hasAttachedStructuredOnce
        self.sessionIsLive = sessionIsLive
        self.isStreamClosedForSessionEnd = isStreamClosedForSessionEnd
        self.latestTurnSuggestions = latestTurnSuggestions
        self.promptSuggestion = promptSuggestion
        self.touchedFiles = touchedFiles
        self.transcriptAgentSessionID = transcriptAgentSessionID
        self.transcriptCwd = transcriptCwd
        self.latestTurnID = latestTurnID
        self.sessionMetadata = sessionMetadata
        self.plannerMetadata = plannerMetadata
        self.conversationMetadata = conversationMetadata
        self.hasLoadedSessionOrConvMetadata = hasLoadedSessionOrConvMetadata
        self.availableModes = availableModes
        self.activeModeID = activeModeID
        self.availableModels = availableModels
        self.activeModelID = activeModelID
        self.activeEffort = activeEffort
        self.thinkingEnabled = thinkingEnabled
        self.contextUsage = contextUsage
        self.rateLimit = rateLimit
        self.artifactsSupported = artifactsSupported
        self.artifactsTotalCount = artifactsTotalCount
        self.primaryArtifactCount = primaryArtifactCount
    }

    public var eventCount: Int { timeline.count }

    public var hasStructuredCursor: Bool {
        lastStructuredSeq > 0 && !(lastStructuredEpoch?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    }

    public func estimatedBytes() -> Int {
        var total = 256 + originURLString.utf8.count + key.targetID.utf8.count
        for item in timeline {
            switch item {
            case .message(let id, _, let text, let attachmentNames, _, _):
                total += 64 + id.utf8.count + text.utf8.count
                for name in attachmentNames { total += name.utf8.count + 8 }
            case .thinking(let id, let text, _):
                total += 48 + id.utf8.count + text.utf8.count
            case .toolCall(let tool):
                total += 96 + tool.id.utf8.count + tool.name.utf8.count + tool.summary.utf8.count
                total += tool.filePath?.utf8.count ?? 0
                total += tool.inputPreview?.utf8.count ?? 0
                total += tool.outputPreview?.utf8.count ?? 0
                total += tool.resultImage?.base64Data.utf8.count ?? 0
            case .browserHelp(let help):
                total += 64 + help.id.utf8.count + help.browserID.utf8.count + help.reason.utf8.count
                total += help.resolvedOutcome?.utf8.count ?? 0
            case .notice(let id, let level, let text):
                total += 48 + id.utf8.count + level.utf8.count + text.utf8.count
            case .turnFooter(let id, _):
                total += 64 + id.utf8.count
            }
        }
        for (_, image) in promptImagesByTimelineID {
            total += 48 + image.mediaType.utf8.count + image.base64Data.utf8.count
        }
        for (id, detail) in compactionDetailsByID {
            total += 48 + id.utf8.count + detail.summary.utf8.count + detail.reason.utf8.count
        }
        for (id, delta) in pageDeltasByID {
            total += 128 + id.utf8.count + delta.url.utf8.count + (delta.title?.utf8.count ?? 0)
            for block in delta.added { total += block.text.utf8.count + block.key.utf8.count }
            for block in delta.updated { total += block.text.utf8.count + block.key.utf8.count }
        }
        total += seenEventKeys.count * 40
        total += promptHasImageIDs.count * 40
        total += commandOutputIDs.count * 40
        for (id, record) in turnChangedFilesByFooterID {
            total += 64 + id.utf8.count + (record.turnID?.utf8.count ?? 0)
            for file in record.docFiles {
                total += 32 + file.relPath.utf8.count + file.summary.utf8.count
            }
        }
        for (id, mutations) in toolMutationsByToolID {
            total += 32 + id.utf8.count
            for m in mutations { total += 32 + m.rawPath.utf8.count }
        }
        for file in touchedFiles { total += file.utf8.count + 8 }
        for suggestion in latestTurnSuggestions { total += suggestion.utf8.count + 8 }
        if let promptSuggestion { total += promptSuggestion.utf8.count }
        return total
    }

    private static func clearStreamingFlag(_ item: NativeChatTimelineItem) -> NativeChatTimelineItem {
        switch item {
        case .message(let id, let role, let text, let attachmentNames, _, let isInterim):
            return .message(
                id: id,
                role: role,
                text: text,
                attachmentNames: attachmentNames,
                isStreaming: false,
                isInterim: isInterim
            )
        case .thinking(let id, let text, _):
            return .thinking(id: id, text: text, isStreaming: false)
        case .toolCall, .browserHelp, .notice, .turnFooter:
            return item
        }
    }
}

/// Bounded, strictly RAM-only LRU cache storing recent parsed chat transcripts so
/// reopening a chat on single-column iPhone (or an LRU-evicted tablet tab) renders
/// immediately on frame 1 while background sync / WS replay merges deltas (`PA-466`).
@MainActor
public final class NativeTranscriptMemoryCache {
    public static let shared = NativeTranscriptMemoryCache()

    public static let defaultMaxEntries: Int = 8
    public static let defaultMaxTotalEvents: Int = 4_000
    public static let defaultMaxTotalEstimatedBytes: Int = 16 * 1024 * 1024

    public let maxEntries: Int
    public let maxTotalEvents: Int
    public let maxTotalEstimatedBytes: Int

    private struct Entry {
        let snapshot: NativeTranscriptSnapshot
        let eventCount: Int
        let estimatedBytes: Int
    }

    private var entries: [NativeTranscriptCacheKey: Entry] = [:]
    /// Oldest key at index 0, most-recently-used key at the end.
    private var lruOrder: [NativeTranscriptCacheKey] = []
    public private(set) var totalEventCount: Int = 0
    public private(set) var totalEstimatedBytes: Int = 0

    public init(
        maxEntries: Int = NativeTranscriptMemoryCache.defaultMaxEntries,
        maxTotalEvents: Int = NativeTranscriptMemoryCache.defaultMaxTotalEvents,
        maxTotalEstimatedBytes: Int = NativeTranscriptMemoryCache.defaultMaxTotalEstimatedBytes
    ) {
        self.maxEntries = max(1, maxEntries)
        self.maxTotalEvents = max(1, maxTotalEvents)
        self.maxTotalEstimatedBytes = max(1, maxTotalEstimatedBytes)
    }

    public var count: Int { entries.count }

    /// Returns a cached snapshot matching `(key, originURLString)` and promotes it to MRU.
    /// If the stored origin does not match `originURLString`, the stale entry is purged.
    public func snapshot(
        for key: NativeTranscriptCacheKey,
        originURLString: String
    ) -> NativeTranscriptSnapshot? {
        guard let entry = entries[key] else { return nil }
        guard entry.snapshot.originURLString == originURLString else {
            removeEntry(for: key)
            return nil
        }
        touchLRU(key)
        return entry.snapshot
    }

    /// Inserts or replaces a chat transcript snapshot, evicting LRU entries whenever
    /// entry count, total event count, or estimated byte budget would be exceeded.
    /// Oversized single snapshots exceeding the total budget are skipped (after purging
    /// any stale previous entry for the same key) rather than evicting sibling chats.
    public func store(_ snapshot: NativeTranscriptSnapshot) {
        let key = snapshot.key
        removeEntry(for: key)

        let events = snapshot.eventCount
        guard events > 0 else { return }
        let bytes = snapshot.estimatedBytes()
        guard events <= maxTotalEvents, bytes <= maxTotalEstimatedBytes else { return }

        entries[key] = Entry(
            snapshot: snapshot,
            eventCount: events,
            estimatedBytes: bytes
        )
        lruOrder.append(key)
        totalEventCount += events
        totalEstimatedBytes += bytes
        evictIfNeeded()
    }

    public func remove(profileID: UUID, targetID: String) {
        removeEntry(for: NativeTranscriptCacheKey(profileID: profileID, targetID: targetID))
    }

    public func removeAll(forProfileID profileID: UUID) {
        let matchingKeys = lruOrder.filter { $0.profileID == profileID }
        for key in matchingKeys {
            removeEntry(for: key)
        }
    }

    /// Immediately purges 100% of cached transcripts from RAM (called on App Lock,
    /// logout / HTTP 401, server switch, URL edit, server delete, and memory warning).
    public func removeAll() {
        entries.removeAll(keepingCapacity: false)
        lruOrder.removeAll(keepingCapacity: false)
        totalEventCount = 0
        totalEstimatedBytes = 0
    }

    private func removeEntry(for key: NativeTranscriptCacheKey) {
        guard let removed = entries.removeValue(forKey: key) else { return }
        totalEventCount = max(0, totalEventCount - removed.eventCount)
        totalEstimatedBytes = max(0, totalEstimatedBytes - removed.estimatedBytes)
        lruOrder.removeAll { $0 == key }
    }

    private func touchLRU(_ key: NativeTranscriptCacheKey) {
        lruOrder.removeAll { $0 == key }
        lruOrder.append(key)
    }

    private func evictIfNeeded() {
        while !lruOrder.isEmpty && (
            entries.count > maxEntries
            || totalEventCount > maxTotalEvents
            || totalEstimatedBytes > maxTotalEstimatedBytes
        ) {
            let oldest = lruOrder.removeFirst()
            if let removed = entries.removeValue(forKey: oldest) {
                totalEventCount = max(0, totalEventCount - removed.eventCount)
                totalEstimatedBytes = max(0, totalEstimatedBytes - removed.estimatedBytes)
            }
        }
    }
}
