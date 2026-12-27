import Combine
import Foundation

// MARK: - Native Prompt Queue & Per-Session Draft Models (PA-397, Strictly In-Memory)

/// Identifies a single chat/session scope for strictly in-memory draft recovery
/// and queued follow-up prompt management.
public struct NativePromptSessionKey: Equatable, Hashable, Sendable {
    public let profileID: UUID
    public let targetID: String

    public init(profileID: UUID, targetID: String) {
        self.profileID = profileID
        self.targetID = targetID
    }
}

/// Unsent composer draft held strictly in memory while unlocked.
/// Never written to disk, `UserDefaults`, App Group, iCloud, Spotlight, or logs.
public struct NativePromptDraft: Equatable, Hashable, Sendable {
    public let text: String
    public let updatedAt: Date

    public init(text: String, updatedAt: Date = Date()) {
        self.text = text
        self.updatedAt = updatedAt
    }
}

/// Wire mirror of `QueuedPromptSummary` (`packages/protocol/src/agent-events.ts`)
/// returned by Pocket Agent `POST /api/planner/chats/:id/queue`, `GET /api/planner/chats/:id`,
/// and SSE `prompt_queue` events.
public struct NativeQueuedPromptSummary: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let text: String
    public let hasImage: Bool
    public let attachmentNames: [String]
    public let createdAtMs: Int64

    public init(
        id: String,
        text: String,
        hasImage: Bool = false,
        attachmentNames: [String] = [],
        createdAtMs: Int64 = 0
    ) {
        self.id = id
        self.text = text
        self.hasImage = hasImage
        self.attachmentNames = attachmentNames
        self.createdAtMs = createdAtMs
    }

    public var hasMediaAttachments: Bool {
        hasImage || !attachmentNames.isEmpty
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeQueuedPromptSummary? {
        guard let id = raw["id"] as? String, !id.isEmpty else { return nil }
        let text = (raw["text"] as? String) ?? ""
        let hasImage = (raw["hasImage"] as? Bool) ?? false
        let attachmentNames = (raw["attachmentNames"] as? [String]) ?? []
        let createdAtMs: Int64
        if let n = raw["createdAt"] as? Int64 {
            createdAtMs = n
        } else if let n = raw["createdAt"] as? Int {
            createdAtMs = Int64(n)
        } else if let n = raw["createdAt"] as? NSNumber {
            createdAtMs = n.int64Value
        } else {
            createdAtMs = 0
        }
        return NativeQueuedPromptSummary(
            id: id,
            text: text,
            hasImage: hasImage,
            attachmentNames: attachmentNames,
            createdAtMs: createdAtMs
        )
    }
}

/// Backing queue layer for an entry displayed above the composer in `NativeChatView`.
public enum NativeQueuedPromptOrigin: Equatable, Hashable, Sendable {
    /// Queued on the server in `planner_prompt_queue` (`POST/DELETE /api/planner/chats/:id/queue`).
    case plannerServer
    /// Parked on the server in `session_prompt_queue` via `PromptQueueService`
    /// (`prompt_queued` WS frame, `queued_prompt` cancel/force, `DELETE /api/sessions/:id/queued-prompts/:promptId`).
    case sessionServer(treeRoot: String, waitingForResume: Bool, failedReason: String?)
    /// Staged strictly in memory while a structured coding session is mid-turn so the
    /// operator can edit/reorder/cancel before sending through `PromptQueueService`
    /// (WS `prompt` frame, human origin) when the turn finishes.
    case sessionLocalFollowUp
}

/// One queued follow-up prompt displayed above the composer in `NativeChatView`.
public struct NativeQueuedPromptItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public var text: String
    public let position: Int
    public let hasImage: Bool
    public let attachmentNames: [String]
    public let createdAtMs: Int64
    public let origin: NativeQueuedPromptOrigin

    public init(
        id: String,
        text: String,
        position: Int,
        hasImage: Bool = false,
        attachmentNames: [String] = [],
        createdAtMs: Int64 = 0,
        origin: NativeQueuedPromptOrigin
    ) {
        self.id = id
        self.text = text
        self.position = max(1, position)
        self.hasImage = hasImage
        self.attachmentNames = attachmentNames
        self.createdAtMs = createdAtMs
        self.origin = origin
    }

    public var hasMediaAttachments: Bool {
        hasImage || !attachmentNames.isEmpty
    }

    /// Editing cancels & re-queues text-only server prompts (so attachment-bearing
    /// server prompts disable edit to prevent losing uploaded files) and edits local
    /// follow-ups directly in memory.
    public var canEdit: Bool {
        switch origin {
        case .plannerServer:
            return !hasMediaAttachments
        case .sessionServer(_, let waitingForResume, let failedReason):
            return !hasMediaAttachments && !waitingForResume && failedReason == nil && !text.isEmpty
        case .sessionLocalFollowUp:
            return true
        }
    }

    /// Reordering is available for text-only planner prompts and local follow-up items.
    public var canReorder: Bool {
        switch origin {
        case .plannerServer:
            return !hasMediaAttachments
        case .sessionServer:
            return false
        case .sessionLocalFollowUp:
            return true
        }
    }

    /// Explicit "Send anyway" override for directory-blocked `PromptQueueService` rows.
    public var canForceSend: Bool {
        if case .sessionServer(_, let waitingForResume, let failedReason) = origin {
            return !waitingForResume && failedReason == nil
        }
        return false
    }
}

public enum NativePromptQueueMoveDirection: Equatable, Sendable {
    case up
    case down
}

public enum NativePromptQueueError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case emptyPrompt
    case itemNotFound
    case mutationUnsupported(String)
    case busy

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to manage queued prompts."
        case .emptyPrompt:
            return "Queued prompt cannot be empty."
        case .itemNotFound:
            return "That queued prompt is no longer waiting."
        case .mutationUnsupported(let reason):
            return reason
        case .busy:
            return "Wait for the current queue update to finish."
        }
    }
}

// MARK: - Strictly Memory-Only Prompt Queue & Draft Recovery Store

/// Manages per-session unsent prompt drafts and mid-turn queued follow-up prompts
/// strictly in memory (PA-397).
///
/// Security & privacy invariants:
/// - **Memory-only**: zero disk, `UserDefaults`, App Group, iCloud, Spotlight, or log
///   persistence for drafts or queued prompts.
/// - **Immediate wipe**: `setLocked(true)`, `setAuthenticated(false)`,
///   `handleServerSwitched()`, `handleServerDeleted()`, and `clearAll()` immediately
///   erase every draft, every queued item, and bump `stateGeneration` so in-flight
///   mutations cannot repopulate wiped state.
/// - **Human-prompt invariants**: every server queue write goes strictly through
///   PocketAgent's existing human prompt-queue endpoints (`POST/DELETE /api/planner/chats/:id/queue`,
///   WS `prompt` / `queued_prompt` -> `PromptQueueService`, `DELETE /api/sessions/:id/queued-prompts/:promptId`).
@MainActor
public final class NativePromptQueueStore: ObservableObject {
    public static let maxStoredDraftSessions = 32
    public static let maxLocalFollowUpsPerSession = 10

    @Published public private(set) var draftsBySession: [NativePromptSessionKey: NativePromptDraft] = [:]
    @Published public private(set) var queuesBySession: [NativePromptSessionKey: [NativeQueuedPromptItem]] = [:]
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var isMutatingQueue: Bool = false
    @Published public private(set) var lastQueueError: String?

    /// Monotonic generation counter bumped on every security wipe so late network responses
    /// can never write stale items back after App Lock, logout, or server switch.
    public private(set) var stateGeneration: UInt64 = 0

    public init() {}

    // MARK: - Lifecycle & Immediate Memory-Only Wipes

    public func clearAll() {
        stateGeneration &+= 1
        draftsBySession.removeAll()
        queuesBySession.removeAll()
        isMutatingQueue = false
        lastQueueError = nil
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

    // MARK: - Per-Session In-Memory Draft Recovery

    /// Retains an unsent draft strictly in memory while unlocked so accidental
    /// navigation or sheet dismissal recovers the user's text automatically.
    public func saveDraft(_ rawText: String, for key: NativePromptSessionKey, now: Date = Date()) {
        guard AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else {
            return
        }
        if rawText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            draftsBySession.removeValue(forKey: key)
            return
        }
        draftsBySession[key] = NativePromptDraft(text: rawText, updatedAt: now)
        if draftsBySession.count > Self.maxStoredDraftSessions {
            let sorted = draftsBySession.sorted { $0.value.updatedAt < $1.value.updatedAt }
            let excess = draftsBySession.count - Self.maxStoredDraftSessions
            for (oldestKey, _) in sorted.prefix(excess) {
                draftsBySession.removeValue(forKey: oldestKey)
            }
        }
    }

    /// Returns the in-memory unsent draft for `key`, or `""` when locked or absent.
    public func draft(for key: NativePromptSessionKey) -> String {
        guard !isLocked else { return "" }
        return draftsBySession[key]?.text ?? ""
    }

    public func hasDraft(for key: NativePromptSessionKey) -> Bool {
        guard !isLocked else { return false }
        return draftsBySession[key] != nil
    }

    public func clearDraft(for key: NativePromptSessionKey) {
        draftsBySession.removeValue(forKey: key)
    }

    public var draftCount: Int {
        isLocked ? 0 : draftsBySession.count
    }

    // MARK: - Queue Inspection

    public func queuedPrompts(for key: NativePromptSessionKey) -> [NativeQueuedPromptItem] {
        guard !isLocked else { return [] }
        return queuesBySession[key] ?? []
    }

    public func queuedCount(for key: NativePromptSessionKey) -> Int {
        queuedPrompts(for: key).count
    }

    // MARK: - Planner Server Queue Sync (`PromptQueueEvent` & `POST /queue`)

    public func applyPlannerQueueSnapshot(
        _ summaries: [NativeQueuedPromptSummary],
        for key: NativePromptSessionKey
    ) {
        guard !isLocked else { return }
        if summaries.isEmpty {
            queuesBySession.removeValue(forKey: key)
            return
        }
        let items = summaries.enumerated().map { idx, summary in
            NativeQueuedPromptItem(
                id: summary.id,
                text: summary.text,
                position: idx + 1,
                hasImage: summary.hasImage,
                attachmentNames: summary.attachmentNames,
                createdAtMs: summary.createdAtMs,
                origin: .plannerServer
            )
        }
        queuesBySession[key] = items
    }

    // MARK: - Coding Session Server Queue Sync (`PromptQueueService` WS Frames)

    public func applySessionPromptQueued(
        promptID: String,
        position: Int,
        treeRoot: String,
        text: String?,
        waitingForResume: Bool,
        failedReason: String?,
        for key: NativePromptSessionKey
    ) {
        guard !isLocked, !promptID.isEmpty else { return }
        var current = queuesBySession[key] ?? []
        let resolvedText = text ?? current.first(where: { $0.id == promptID })?.text ?? ""
        let item = NativeQueuedPromptItem(
            id: promptID,
            text: resolvedText,
            position: max(1, position),
            createdAtMs: Int64(Date().timeIntervalSince1970 * 1000),
            origin: .sessionServer(
                treeRoot: treeRoot,
                waitingForResume: waitingForResume,
                failedReason: failedReason
            )
        )
        if let idx = current.firstIndex(where: { $0.id == promptID }) {
            current[idx] = item
        } else {
            current.append(item)
        }
        queuesBySession[key] = renumber(current)
    }

    public func applySessionPromptReleased(
        promptID: String,
        for key: NativePromptSessionKey
    ) {
        guard !isLocked else { return }
        guard var current = queuesBySession[key] else { return }
        current.removeAll { $0.id == promptID }
        if current.isEmpty {
            queuesBySession.removeValue(forKey: key)
        } else {
            queuesBySession[key] = renumber(current)
        }
    }

    // MARK: - Coding Session Mid-Turn Local Follow-Up Queue (Memory-Only -> `PromptQueueService`)

    @discardableResult
    public func enqueueSessionLocalFollowUp(
        _ rawText: String,
        for key: NativePromptSessionKey,
        id: String = "local-\(UUID().uuidString)"
    ) throws -> NativeQueuedPromptItem {
        guard AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else {
            throw NativePromptQueueError.appLocked
        }
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw NativePromptQueueError.emptyPrompt
        }
        var current = queuesBySession[key] ?? []
        let localCount = current.filter { $0.origin == .sessionLocalFollowUp }.count
        guard localCount < Self.maxLocalFollowUpsPerSession else {
            throw NativePromptQueueError.mutationUnsupported(
                "At most \(Self.maxLocalFollowUpsPerSession) follow-up prompts can be queued per session."
            )
        }
        let item = NativeQueuedPromptItem(
            id: id,
            text: trimmed,
            position: current.count + 1,
            createdAtMs: Int64(Date().timeIntervalSince1970 * 1000),
            origin: .sessionLocalFollowUp
        )
        current.append(item)
        queuesBySession[key] = renumber(current)
        return item
    }

    /// Removes and returns the earliest mid-turn local follow-up prompt when the
    /// session completes its current turn (strictly while unlocked).
    public func takeNextLocalFollowUp(for key: NativePromptSessionKey) -> NativeQueuedPromptItem? {
        guard AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else {
            return nil
        }
        guard var current = queuesBySession[key],
              let idx = current.firstIndex(where: { $0.origin == .sessionLocalFollowUp }) else {
            return nil
        }
        let next = current.remove(at: idx)
        if current.isEmpty {
            queuesBySession.removeValue(forKey: key)
        } else {
            queuesBySession[key] = renumber(current)
        }
        return next
    }

    // MARK: - Edit, Reorder & Cancel Operations

    /// Computes whether `itemID` can move `.up` or `.down` within its session queue.
    public func canMove(
        itemID: String,
        direction: NativePromptQueueMoveDirection,
        for key: NativePromptSessionKey
    ) -> Bool {
        guard !isLocked, !isMutatingQueue else { return false }
        let items = queuesBySession[key] ?? []
        guard let idx = items.firstIndex(where: { $0.id == itemID }) else { return false }
        let dest = direction == .up ? idx - 1 : idx + 1
        guard items.indices.contains(dest) else { return false }
        guard items[idx].canReorder, items[dest].canReorder else { return false }
        // Only reorder items sharing the same backing queue origin.
        guard items[idx].origin == items[dest].origin else { return false }
        // For server-backed planner queues, reordering requires cancelling & re-queueing
        // the suffix from `min(idx, dest)` onward, so ensure no tail item carries media
        // attachments that would be dropped on cancel.
        if items[idx].origin == .plannerServer {
            let start = min(idx, dest)
            for tailIdx in start..<items.count where items[tailIdx].hasMediaAttachments {
                return false
            }
        }
        return true
    }

    /// Edits a queued prompt.
    /// - Local follow-ups update directly in memory.
    /// - Text-only Pocket Agent server prompts compose strictly over existing
    ///   `DELETE /api/planner/chats/:id/queue/:promptId` + `POST /api/planner/chats/:id/queue`
    ///   endpoints from the edited index through the tail to preserve FIFO order.
    public func editQueuedPrompt(
        itemID: String,
        newText rawText: String,
        for key: NativePromptSessionKey,
        cancelServerPrompt: (@MainActor (String) async throws -> Void)? = nil,
        enqueueServerPrompt: (@MainActor (String) async throws -> [NativeQueuedPromptSummary])? = nil
    ) async throws {
        guard AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else {
            throw NativePromptQueueError.appLocked
        }
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw NativePromptQueueError.emptyPrompt
        }
        guard !isMutatingQueue else {
            throw NativePromptQueueError.busy
        }
        guard var items = queuesBySession[key],
              let idx = items.firstIndex(where: { $0.id == itemID }) else {
            throw NativePromptQueueError.itemNotFound
        }
        let item = items[idx]
        guard item.canEdit else {
            throw NativePromptQueueError.mutationUnsupported(
                "Prompts with file/image attachments cannot be edited in place. Cancel and re-send instead."
            )
        }

        lastQueueError = nil
        let capturedGen = stateGeneration

        switch item.origin {
        case .sessionLocalFollowUp:
            items[idx].text = trimmed
            queuesBySession[key] = renumber(items)

        case .plannerServer:
            guard let cancelServerPrompt, let enqueueServerPrompt else {
                throw NativePromptQueueError.mutationUnsupported("Server queue actions are unavailable.")
            }
            // Refuse if any tail item carries attachments so cancel+requeue never drops media.
            for tailIdx in idx..<items.count where items[tailIdx].hasMediaAttachments {
                throw NativePromptQueueError.mutationUnsupported(
                    "Cannot edit ahead of a queued prompt with attachments. Cancel and re-send instead."
                )
            }
            isMutatingQueue = true
            defer {
                if stateGeneration == capturedGen {
                    isMutatingQueue = false
                }
            }
            let suffix = Array(items[idx...])
            var replacementTexts: [String] = []
            for (offset, entry) in suffix.enumerated() {
                try await cancelServerPrompt(entry.id)
                guard !isLocked, stateGeneration == capturedGen else { return }
                replacementTexts.append(offset == 0 ? trimmed : entry.text)
            }
            var latestSnapshot: [NativeQueuedPromptSummary] = []
            for text in replacementTexts {
                latestSnapshot = try await enqueueServerPrompt(text)
                guard !isLocked, stateGeneration == capturedGen else { return }
            }
            applyPlannerQueueSnapshot(latestSnapshot, for: key)

        case .sessionServer:
            guard let cancelServerPrompt, let enqueueServerPrompt else {
                throw NativePromptQueueError.mutationUnsupported("Session queue edit is unavailable.")
            }
            isMutatingQueue = true
            defer {
                if stateGeneration == capturedGen {
                    isMutatingQueue = false
                }
            }
            try await cancelServerPrompt(item.id)
            guard !isLocked, stateGeneration == capturedGen else { return }
            applySessionPromptReleased(promptID: item.id, for: key)
            _ = try await enqueueServerPrompt(trimmed)
        }
    }

    /// Moves a queued prompt one slot up or down.
    /// - Local follow-ups reorder immediately in memory.
    /// - Text-only Pocket Agent server prompts compose strictly over existing
    ///   `DELETE /api/planner/chats/:id/queue/:promptId` + `POST /api/planner/chats/:id/queue`.
    public func moveQueuedPrompt(
        itemID: String,
        direction: NativePromptQueueMoveDirection,
        for key: NativePromptSessionKey,
        cancelServerPrompt: (@MainActor (String) async throws -> Void)? = nil,
        enqueueServerPrompt: (@MainActor (String) async throws -> [NativeQueuedPromptSummary])? = nil
    ) async throws {
        guard AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else {
            throw NativePromptQueueError.appLocked
        }
        guard !isMutatingQueue else {
            throw NativePromptQueueError.busy
        }
        guard var items = queuesBySession[key],
              let idx = items.firstIndex(where: { $0.id == itemID }) else {
            throw NativePromptQueueError.itemNotFound
        }
        let dest = direction == .up ? idx - 1 : idx + 1
        guard canMove(itemID: itemID, direction: direction, for: key) else {
            throw NativePromptQueueError.mutationUnsupported("That queued prompt cannot be moved.")
        }

        lastQueueError = nil
        let capturedGen = stateGeneration

        switch items[idx].origin {
        case .sessionLocalFollowUp:
            items.swapAt(idx, dest)
            queuesBySession[key] = renumber(items)

        case .plannerServer:
            guard let cancelServerPrompt, let enqueueServerPrompt else {
                throw NativePromptQueueError.mutationUnsupported("Server queue actions are unavailable.")
            }
            let start = min(idx, dest)
            var reordered = items
            reordered.swapAt(idx, dest)

            isMutatingQueue = true
            defer {
                if stateGeneration == capturedGen {
                    isMutatingQueue = false
                }
            }

            let originalSuffix = Array(items[start...])
            let desiredSuffixTexts = Array(reordered[start...]).map(\.text)

            for entry in originalSuffix {
                try await cancelServerPrompt(entry.id)
                guard !isLocked, stateGeneration == capturedGen else { return }
            }
            var latestSnapshot: [NativeQueuedPromptSummary] = []
            for text in desiredSuffixTexts {
                latestSnapshot = try await enqueueServerPrompt(text)
                guard !isLocked, stateGeneration == capturedGen else { return }
            }
            applyPlannerQueueSnapshot(latestSnapshot, for: key)

        case .sessionServer:
            throw NativePromptQueueError.mutationUnsupported(
                "Directory-queued coding session prompts follow server FIFO order."
            )
        }
    }

    /// Cancels a queued prompt (local follow-up or server-backed queue entry).
    public func cancelQueuedPrompt(
        itemID: String,
        for key: NativePromptSessionKey,
        cancelServerPrompt: (@MainActor (String) async throws -> Void)? = nil
    ) async throws {
        guard AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else {
            throw NativePromptQueueError.appLocked
        }
        guard !isMutatingQueue else {
            throw NativePromptQueueError.busy
        }
        guard var items = queuesBySession[key],
              let idx = items.firstIndex(where: { $0.id == itemID }) else {
            throw NativePromptQueueError.itemNotFound
        }
        let item = items[idx]
        lastQueueError = nil
        let capturedGen = stateGeneration

        switch item.origin {
        case .sessionLocalFollowUp:
            items.remove(at: idx)
            if items.isEmpty {
                queuesBySession.removeValue(forKey: key)
            } else {
                queuesBySession[key] = renumber(items)
            }

        case .plannerServer, .sessionServer:
            guard let cancelServerPrompt else {
                throw NativePromptQueueError.mutationUnsupported("Server cancel action is unavailable.")
            }
            isMutatingQueue = true
            defer {
                if stateGeneration == capturedGen {
                    isMutatingQueue = false
                }
            }
            try await cancelServerPrompt(item.id)
            guard !isLocked, stateGeneration == capturedGen else { return }
            applySessionPromptReleased(promptID: item.id, for: key)
        }
    }

    public func setQueueError(_ message: String?) {
        guard !isLocked else { return }
        lastQueueError = message
    }

    private func renumber(_ items: [NativeQueuedPromptItem]) -> [NativeQueuedPromptItem] {
        items.enumerated().map { idx, item in
            NativeQueuedPromptItem(
                id: item.id,
                text: item.text,
                position: idx + 1,
                hasImage: item.hasImage,
                attachmentNames: item.attachmentNames,
                createdAtMs: item.createdAtMs,
                origin: item.origin
            )
        }
    }
}
