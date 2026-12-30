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

/// Unsent composer attachments held strictly in memory while unlocked so tab switches,
/// LRU eviction/reconnection, and Move to New Window never drop staged files (PA-437).
/// Never written to disk, `UserDefaults`, App Group, iCloud, Spotlight, or logs.
public struct NativePromptStagedAttachments: Equatable, Sendable {
    public let attachments: [NativeChatComposerAttachment]
    public let updatedAt: Date

    public init(attachments: [NativeChatComposerAttachment], updatedAt: Date = Date()) {
        self.attachments = attachments
        self.updatedAt = updatedAt
    }
}

/// Already-uploaded attachment IDs retained strictly in memory when the first prompt
/// after resuming a finished chat fails, so tab switches, LRU eviction/reconnection,
/// and Move to New Window never lose them before retry (PA-439).
/// Never written to disk, `UserDefaults`, App Group, iCloud, Spotlight, or logs.
public struct NativePromptUploadedAttachmentIDs: Equatable, Hashable, Sendable {
    public let ids: [String]
    public let updatedAt: Date

    public init(ids: [String], updatedAt: Date = Date()) {
        self.ids = ids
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
    @Published public private(set) var stagedAttachmentsBySession: [NativePromptSessionKey: NativePromptStagedAttachments] = [:]
    @Published public private(set) var uploadedAttachmentIDsBySession: [NativePromptSessionKey: NativePromptUploadedAttachmentIDs] = [:]
    @Published public private(set) var queuesBySession: [NativePromptSessionKey: [NativeQueuedPromptItem]] = [:]
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var isMutatingQueue: Bool = false
    @Published public private(set) var lastQueueError: String?

    /// Monotonic generation counter bumped on every security wipe so late network responses
    /// can never write stale items back after App Lock, logout, or server switch.
    public private(set) var stateGeneration: UInt64 = 0

    private enum WipeReason {
        case none
        case appLock
        case other
    }

    private var lastWipeReason: WipeReason = .none

    public init() {}

    // MARK: - Lifecycle & Immediate Memory-Only Wipes

    public func clearAll() {
        // Preserve an active `.appLock` wipe reason across follow-on `clearAll()` calls
        // while locked so in-flight server-side prompt restores still complete without
        // retaining local state. Explicit logout/server-switch/delete calls always pass
        // `.other` directly so they never restore to a logged-out or switched server.
        let preservedReason: WipeReason = (isLocked && lastWipeReason == .appLock) ? .appLock : .other
        clearState(reason: preservedReason)
    }

    private func clearState(reason: WipeReason) {
        lastWipeReason = reason
        stateGeneration &+= 1
        draftsBySession.removeAll()
        stagedAttachmentsBySession.removeAll()
        uploadedAttachmentIDsBySession.removeAll()
        queuesBySession.removeAll()
        isMutatingQueue = false
        lastQueueError = nil
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearState(reason: .appLock)
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            clearState(reason: .other)
        }
    }

    public func handleServerSwitched() {
        clearState(reason: .other)
    }

    public func handleServerDeleted() {
        clearState(reason: .other)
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

    // MARK: - Per-Session In-Memory Staged Attachment Recovery (PA-437)

    /// Retains unsent composer attachments strictly in memory while unlocked so
    /// switching tabs, LRU eviction/reconnection, and Move to New Window never drop
    /// staged files. Bounded to `maxStoredDraftSessions` sessions and
    /// `SharePayloadExtractor.maxAttachments` per session; zero disk persistence.
    public func saveStagedAttachments(
        _ attachments: [NativeChatComposerAttachment],
        for key: NativePromptSessionKey,
        now: Date = Date()
    ) {
        guard AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else {
            return
        }
        let valid = Array(
            attachments
                .filter { $0.data.count <= SharePayloadExtractor.maxAttachmentBytes }
                .prefix(SharePayloadExtractor.maxAttachments)
        )
        if valid.isEmpty {
            stagedAttachmentsBySession.removeValue(forKey: key)
            return
        }
        stagedAttachmentsBySession[key] = NativePromptStagedAttachments(
            attachments: valid,
            updatedAt: now
        )
        if stagedAttachmentsBySession.count > Self.maxStoredDraftSessions {
            let sorted = stagedAttachmentsBySession.sorted { $0.value.updatedAt < $1.value.updatedAt }
            let excess = stagedAttachmentsBySession.count - Self.maxStoredDraftSessions
            for (oldestKey, _) in sorted.prefix(excess) {
                stagedAttachmentsBySession.removeValue(forKey: oldestKey)
            }
        }
    }

    /// Returns the in-memory staged attachments for `key`, or `[]` when locked or absent.
    public func stagedAttachments(for key: NativePromptSessionKey) -> [NativeChatComposerAttachment] {
        guard !isLocked else { return [] }
        return stagedAttachmentsBySession[key]?.attachments ?? []
    }

    public func hasStagedAttachments(for key: NativePromptSessionKey) -> Bool {
        guard !isLocked else { return false }
        return !(stagedAttachmentsBySession[key]?.attachments.isEmpty ?? true)
    }

    public func clearStagedAttachments(for key: NativePromptSessionKey) {
        stagedAttachmentsBySession.removeValue(forKey: key)
    }

    public var stagedAttachmentSessionCount: Int {
        isLocked ? 0 : stagedAttachmentsBySession.count
    }

    // MARK: - Per-Session In-Memory Uploaded Attachment ID Recovery (PA-439)

    /// Retains already-uploaded attachment IDs (e.g., from a failed post-resume send)
    /// strictly in memory while unlocked so tab switches, LRU eviction/reconnection, and
    /// Move to New Window never lose them before retry. Bounded to `maxStoredDraftSessions`
    /// sessions and `SharePayloadExtractor.maxAttachments` IDs per session; zero disk writes.
    public func saveUploadedAttachmentIDs(
        _ ids: [String],
        for key: NativePromptSessionKey,
        now: Date = Date()
    ) {
        guard AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else {
            return
        }
        var deduped: [String] = []
        deduped.reserveCapacity(min(ids.count, SharePayloadExtractor.maxAttachments))
        for raw in ids {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !deduped.contains(trimmed) else { continue }
            deduped.append(trimmed)
            if deduped.count >= SharePayloadExtractor.maxAttachments {
                break
            }
        }
        if deduped.isEmpty {
            uploadedAttachmentIDsBySession.removeValue(forKey: key)
            return
        }
        uploadedAttachmentIDsBySession[key] = NativePromptUploadedAttachmentIDs(
            ids: deduped,
            updatedAt: now
        )
        if uploadedAttachmentIDsBySession.count > Self.maxStoredDraftSessions {
            let sorted = uploadedAttachmentIDsBySession.sorted { $0.value.updatedAt < $1.value.updatedAt }
            let excess = uploadedAttachmentIDsBySession.count - Self.maxStoredDraftSessions
            for (oldestKey, _) in sorted.prefix(excess) {
                uploadedAttachmentIDsBySession.removeValue(forKey: oldestKey)
            }
        }
    }

    /// Returns the in-memory retained uploaded attachment IDs for `key`, or `[]` when locked or absent.
    public func uploadedAttachmentIDs(for key: NativePromptSessionKey) -> [String] {
        guard !isLocked else { return [] }
        return uploadedAttachmentIDsBySession[key]?.ids ?? []
    }

    public func hasUploadedAttachmentIDs(for key: NativePromptSessionKey) -> Bool {
        guard !isLocked else { return false }
        return !(uploadedAttachmentIDsBySession[key]?.ids.isEmpty ?? true)
    }

    public func clearUploadedAttachmentIDs(for key: NativePromptSessionKey) {
        uploadedAttachmentIDsBySession.removeValue(forKey: key)
    }

    public var uploadedAttachmentSessionCount: Int {
        isLocked ? 0 : uploadedAttachmentIDsBySession.count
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
        takeNextLocalFollowUpWithIndex(for: key)?.item
    }

    /// Removes and returns the earliest mid-turn local follow-up prompt together with its
    /// original index so callers can restore it to its exact original slot if sending fails.
    public func takeNextLocalFollowUpWithIndex(
        for key: NativePromptSessionKey
    ) -> (item: NativeQueuedPromptItem, originalIndex: Int)? {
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
        return (next, idx)
    }

    /// Restores a previously popped local follow-up prompt back to its original position
    /// (ahead of any subsequent local follow-ups) after a failed send. Strictly ignored
    /// when locked so zero prompt text is retained after App Lock.
    public func restoreLocalFollowUp(
        _ item: NativeQueuedPromptItem,
        at originalIndex: Int,
        for key: NativePromptSessionKey
    ) {
        guard AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked),
              item.origin == .sessionLocalFollowUp else {
            return
        }
        var current = queuesBySession[key] ?? []
        guard !current.contains(where: { $0.id == item.id }) else { return }
        let clampedOriginal = max(0, min(originalIndex, current.count))
        let insertIndex: Int
        if let firstLocalIdx = current.firstIndex(where: { $0.origin == .sessionLocalFollowUp }) {
            insertIndex = min(clampedOriginal, firstLocalIdx)
        } else {
            insertIndex = clampedOriginal
        }
        current.insert(item, at: insertIndex)
        queuesBySession[key] = renumber(current)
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
            let suffix = Array(items[idx...])
            let desiredSuffixTexts = suffix.enumerated().map { offset, entry in
                offset == 0 ? trimmed : entry.text
            }
            try await rewritePlannerServerSuffix(
                originalItems: items,
                startIndex: idx,
                desiredSuffixTexts: desiredSuffixTexts,
                for: key,
                capturedGen: capturedGen,
                cancelServerPrompt: cancelServerPrompt,
                enqueueServerPrompt: enqueueServerPrompt
            )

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
            if isLocked || stateGeneration != capturedGen {
                if lastWipeReason == .appLock {
                    // Best-effort server-side restore of the cancelled prompt without
                    // retaining any local state after App Lock.
                    _ = try? await enqueueServerPrompt(item.text)
                }
                return
            }
            applySessionPromptReleased(promptID: item.id, for: key)
            do {
                _ = try await enqueueServerPrompt(trimmed)
            } catch {
                if isLocked || stateGeneration != capturedGen {
                    if lastWipeReason == .appLock {
                        _ = try? await enqueueServerPrompt(item.text)
                    }
                    return
                }
                // Roll back to the original server prompt; if restore also fails,
                // keep the unrestored text in the session's in-memory draft.
                do {
                    _ = try await enqueueServerPrompt(item.text)
                } catch {
                    if !isLocked && stateGeneration == capturedGen {
                        preserveUnrestoredTextsAsDraft([trimmed], for: key)
                    }
                }
                if !isLocked && stateGeneration == capturedGen {
                    lastQueueError = error.localizedDescription
                }
                throw error
            }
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
            let desiredSuffixTexts = Array(reordered[start...]).map(\.text)

            try await rewritePlannerServerSuffix(
                originalItems: items,
                startIndex: start,
                desiredSuffixTexts: desiredSuffixTexts,
                for: key,
                capturedGen: capturedGen,
                cancelServerPrompt: cancelServerPrompt,
                enqueueServerPrompt: enqueueServerPrompt
            )

        case .sessionServer:
            throw NativePromptQueueError.mutationUnsupported(
                "Directory-queued coding session prompts follow server FIFO order."
            )
        }
    }

    /// Cancels `originalItems[startIndex...]` tail-to-head and re-enqueues `desiredSuffixTexts`
    /// with full rollback on failure, in-memory draft preservation for any unrestored prompt,
    /// and lock-safe server-side restore (never retaining local prompt text after App Lock).
    private func rewritePlannerServerSuffix(
        originalItems: [NativeQueuedPromptItem],
        startIndex: Int,
        desiredSuffixTexts: [String],
        for key: NativePromptSessionKey,
        capturedGen: UInt64,
        cancelServerPrompt: @MainActor (String) async throws -> Void,
        enqueueServerPrompt: @MainActor (String) async throws -> [NativeQueuedPromptSummary]
    ) async throws {
        isMutatingQueue = true
        defer {
            if stateGeneration == capturedGen {
                isMutatingQueue = false
            }
        }

        let originalSuffix = Array(originalItems[startIndex...])
        // Cancel from tail to head so rolling back `cancelledEntries.reversed()`
        // restores the server queue in its exact original FIFO order.
        var cancelledEntries: [NativeQueuedPromptItem] = []

        for entry in originalSuffix.reversed() {
            if isLocked || stateGeneration != capturedGen {
                if lastWipeReason == .appLock && !cancelledEntries.isEmpty {
                    await bestEffortServerRestoreWhileLocked(
                        cancelledEntries.reversed().map(\.text),
                        enqueueServerPrompt: enqueueServerPrompt
                    )
                }
                return
            }
            do {
                try await cancelServerPrompt(entry.id)
                cancelledEntries.append(entry)
            } catch let cancelError {
                if isLocked || stateGeneration != capturedGen {
                    if lastWipeReason == .appLock && !cancelledEntries.isEmpty {
                        await bestEffortServerRestoreWhileLocked(
                            cancelledEntries.reversed().map(\.text),
                            enqueueServerPrompt: enqueueServerPrompt
                        )
                    }
                    return
                }
                let toRestore = cancelledEntries.reversed().map(\.text)
                let cancelledIDs = Set(cancelledEntries.map(\.id))
                await rollbackOrPreserveDraft(
                    textsToRestore: toRestore,
                    fallbackRemainingItems: originalItems.filter { !cancelledIDs.contains($0.id) },
                    for: key,
                    capturedGen: capturedGen,
                    enqueueServerPrompt: enqueueServerPrompt
                )
                if !isLocked && stateGeneration == capturedGen {
                    lastQueueError = cancelError.localizedDescription
                }
                throw cancelError
            }
        }

        var latestSnapshot: [NativeQueuedPromptSummary]? = nil
        var enqueuedCount = 0

        for (idx, text) in desiredSuffixTexts.enumerated() {
            if isLocked || stateGeneration != capturedGen {
                if lastWipeReason == .appLock {
                    let serverRestoreTexts = enqueuedCount == 0
                        ? originalSuffix.map(\.text)
                        : Array(desiredSuffixTexts[enqueuedCount...])
                    await bestEffortServerRestoreWhileLocked(
                        serverRestoreTexts,
                        enqueueServerPrompt: enqueueServerPrompt
                    )
                }
                return
            }
            do {
                latestSnapshot = try await enqueueServerPrompt(text)
                enqueuedCount = idx + 1
            } catch let enqueueError {
                if isLocked || stateGeneration != capturedGen {
                    if lastWipeReason == .appLock {
                        let serverRestoreTexts = enqueuedCount == 0
                            ? originalSuffix.map(\.text)
                            : Array(desiredSuffixTexts[enqueuedCount...])
                        await bestEffortServerRestoreWhileLocked(
                            serverRestoreTexts,
                            enqueueServerPrompt: enqueueServerPrompt
                        )
                    }
                    return
                }
                let textsToRestore = enqueuedCount == 0
                    ? originalSuffix.map(\.text)
                    : Array(desiredSuffixTexts[enqueuedCount...])
                let fallbackItems: [NativeQueuedPromptItem]
                if let latestSnapshot {
                    fallbackItems = latestSnapshot.enumerated().map { offset, summary in
                        NativeQueuedPromptItem(
                            id: summary.id,
                            text: summary.text,
                            position: offset + 1,
                            hasImage: summary.hasImage,
                            attachmentNames: summary.attachmentNames,
                            createdAtMs: summary.createdAtMs,
                            origin: .plannerServer
                        )
                    }
                } else {
                    fallbackItems = Array(originalItems[..<startIndex])
                }
                await rollbackOrPreserveDraft(
                    textsToRestore: textsToRestore,
                    fallbackRemainingItems: fallbackItems,
                    for: key,
                    capturedGen: capturedGen,
                    enqueueServerPrompt: enqueueServerPrompt
                )
                if !isLocked && stateGeneration == capturedGen {
                    lastQueueError = enqueueError.localizedDescription
                }
                throw enqueueError
            }
        }

        guard !isLocked, stateGeneration == capturedGen else { return }
        if let latestSnapshot {
            applyPlannerQueueSnapshot(latestSnapshot, for: key)
        }
    }

    private func bestEffortServerRestoreWhileLocked(
        _ texts: [String],
        enqueueServerPrompt: @MainActor (String) async throws -> [NativeQueuedPromptSummary]
    ) async {
        // Never write into `queuesBySession`, `draftsBySession`, or `lastQueueError`
        // so zero prompt text is retained in local memory after App Lock.
        for text in texts {
            _ = try? await enqueueServerPrompt(text)
        }
    }

    private func rollbackOrPreserveDraft(
        textsToRestore: [String],
        fallbackRemainingItems: [NativeQueuedPromptItem],
        for key: NativePromptSessionKey,
        capturedGen: UInt64,
        enqueueServerPrompt: @MainActor (String) async throws -> [NativeQueuedPromptSummary]
    ) async {
        var restoredSnapshot: [NativeQueuedPromptSummary]? = nil
        var unrestoredTexts: [String] = []

        for (idx, text) in textsToRestore.enumerated() {
            if isLocked || stateGeneration != capturedGen {
                if lastWipeReason == .appLock {
                    await bestEffortServerRestoreWhileLocked(
                        Array(textsToRestore[idx...]),
                        enqueueServerPrompt: enqueueServerPrompt
                    )
                }
                return
            }
            do {
                restoredSnapshot = try await enqueueServerPrompt(text)
            } catch {
                unrestoredTexts.append(text)
            }
        }

        guard !isLocked, stateGeneration == capturedGen else { return }
        if let restoredSnapshot {
            applyPlannerQueueSnapshot(restoredSnapshot, for: key)
        } else if fallbackRemainingItems.isEmpty {
            queuesBySession.removeValue(forKey: key)
        } else {
            queuesBySession[key] = renumber(fallbackRemainingItems)
        }
        if !unrestoredTexts.isEmpty {
            preserveUnrestoredTextsAsDraft(unrestoredTexts, for: key)
        }
    }

    private func preserveUnrestoredTextsAsDraft(
        _ texts: [String],
        for key: NativePromptSessionKey
    ) {
        guard AppLockPolicy.allowsPromptQueueMutation(isLocked: isLocked) else {
            return
        }
        let nonEmpty = texts
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard !nonEmpty.isEmpty else { return }
        let recovered = nonEmpty.joined(separator: "\n\n")
        let existing = draftsBySession[key]?.text.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let combined: String
        if existing.isEmpty {
            combined = recovered
        } else if existing == recovered {
            combined = existing
        } else {
            combined = existing + "\n\n" + recovered
        }
        saveDraft(combined, for: key)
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
