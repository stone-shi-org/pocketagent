#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore

/// `@MainActor` coordinator managing opt-in offline Markdown note caching,
/// Knowledge Studio study mastery sync flushing, App Lock gating, and immediate
/// wipe on logout, server deletion, or toggle-off (`PA-352`).
@MainActor
public final class OfflineNotesStore: ObservableObject {
    public static let shared = OfflineNotesStore()

    public nonisolated static let resyncRequestedNotification = Notification.Name(
        "com.shifamily.pocketagent.offlineNotes.resyncRequested"
    )
    public nonisolated static let resyncReasonUserInfoKey = "reason"

    public let cache: OfflineNotesCache
    public let studyQueue: OfflineStudySyncQueue

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var cachedNotes: [OfflineCachedNote] = []
    @Published public private(set) var stats: OfflineNotesCacheStats = OfflineNotesCacheStats()
    @Published public private(set) var pendingStudyUpdates: [QueuedMasteryUpdate] = []
    /// Unsent study updates detached from a removed or URL-changed server (never silently deleted).
    @Published public private(set) var detachedStudyUpdates: [QueuedMasteryUpdate] = []
    @Published public private(set) var isFlushingStudySync = false
    @Published public private(set) var lastStudySyncMessage: String?

    private var activeServerID: String?
    private var loggedOutServerIDs: Set<String> = []
    private let cookieProvider: SessionCookieProvider

    public init(
        cache: OfflineNotesCache = OfflineNotesCache(),
        studyQueue: OfflineStudySyncQueue = OfflineStudySyncQueue(),
        cookieProvider: SessionCookieProvider = ZeroLoadSessionCookieProvider()
    ) {
        self.cache = cache
        self.studyQueue = studyQueue
        self.cookieProvider = cookieProvider
        self.isEnabled = cache.isEnabled
        self.detachedStudyUpdates = studyQueue.detachedItems()
    }

    public var pendingMasteryCount: Int {
        pendingStudyUpdates.filter { $0.status == .pending || $0.status == .failedRetryable }.count
    }

    public var conflictMasteryCount: Int {
        pendingStudyUpdates.filter { $0.status == .conflict }.count
    }

    public func refresh(for profile: ServerProfile?) {
        let serverID = profile?.id.uuidString.lowercased()
        activeServerID = serverID
        isEnabled = cache.isEnabled
        detachedStudyUpdates = studyQueue.detachedItems()
        guard isEnabled, let serverID, !loggedOutServerIDs.contains(serverID) else {
            cachedNotes = []
            stats = OfflineNotesCacheStats()
            pendingStudyUpdates = []
            return
        }
        cachedNotes = cache.notes(forServerID: serverID)
        stats = cache.stats(forServerID: serverID)
        pendingStudyUpdates = studyQueue.allItems(forServerID: serverID)
    }

    public func hasCachedNotes(for profile: ServerProfile?) -> Bool {
        guard cache.isEnabled, let profile else { return false }
        let serverID = profile.id.uuidString.lowercased()
        guard !loggedOutServerIDs.contains(serverID) else { return false }
        return cache.stats(forServerID: serverID).noteCount > 0
    }

    /// Toggles the opt-in "Cache Recent Notes Offline" setting.
    ///
    /// - Turning OFF immediately wipes all cached notes and active-server queued study
    ///   updates from disk while preserving any detached study updates belonging to a
    ///   removed or URL-changed server until explicit user discard.
    /// - Turning ON while unlocked triggers an `OriginGuard`-checked web resync event so
    ///   the currently open Markdown note (and Knowledge Studio lesson metadata) caches immediately.
    public func setEnabled(
        _ enabled: Bool,
        activeProfile: ServerProfile?,
        isLocked: Bool
    ) {
        guard !isLocked else { return }
        cache.setEnabled(enabled)
        isEnabled = cache.isEnabled
        if !enabled {
            studyQueue.wipeAll(includeDetached: false)
            detachedStudyUpdates = studyQueue.detachedItems()
            lastStudySyncMessage = nil
            cachedNotes = []
            stats = OfflineNotesCacheStats()
            pendingStudyUpdates = []
            return
        }
        refresh(for: activeProfile)
        postResyncRequested(reason: .enabled)
    }

    /// Handles an incoming validated `syncOfflineNote` bridge message.
    /// Strictly ignored when the opt-in toggle is OFF, App Lock is active, or signed out.
    public func receiveOfflineNote(
        _ request: OfflineNoteSyncRequest,
        for profile: ServerProfile?,
        isLocked: Bool
    ) {
        guard isEnabled, !isLocked, let profile else { return }
        let serverID = profile.id.uuidString.lowercased()
        guard !loggedOutServerIDs.contains(serverID) else { return }
        _ = cache.upsert(request, forServerID: serverID)
        if activeServerID == nil || activeServerID == serverID {
            refresh(for: profile)
        }
    }

    /// Touches a note when opened in `OfflineReaderView` to refresh LRU recency.
    public func markNoteRead(_ note: OfflineCachedNote, for profile: ServerProfile?) {
        guard isEnabled, let profile else { return }
        let serverID = profile.id.uuidString.lowercased()
        _ = cache.touch(noteID: note.id, forServerID: serverID)
        refresh(for: profile)
    }

    public func handleUnlock(for profile: ServerProfile?) {
        refresh(for: profile)
        guard isEnabled else { return }
        postResyncRequested(reason: .unlocked)
    }

    public func handleLogin(for profile: ServerProfile?) {
        guard let profile else { return }
        loggedOutServerIDs.remove(profile.id.uuidString.lowercased())
        refresh(for: profile)
    }

    /// Immediately wipes cached notes and active-session study updates for a logged-out
    /// server while preserving any detached study updates belonging to an older origin
    /// (for example right after an origin edit when the new origin is not yet signed in).
    public func handleLogout(for profile: ServerProfile?) {
        guard let profile else { return }
        let serverID = profile.id.uuidString.lowercased()
        loggedOutServerIDs.insert(serverID)
        cache.wipeServer(serverID: serverID)
        studyQueue.wipeServer(serverID: serverID, includeDetached: false)
        detachedStudyUpdates = studyQueue.detachedItems()
        if activeServerID == serverID {
            cachedNotes = []
            stats = OfflineNotesCacheStats()
            pendingStudyUpdates = []
            lastStudySyncMessage = nil
        }
    }

    /// Immediately wipes read-only cached notes when a server is deleted, while
    /// DETACHING (never silently deleting) unsent study mastery updates so they can
    /// never flush to another server and remain visible for explicit user Discard.
    public func handleServerDeleted(_ profile: ServerProfile) {
        let serverID = profile.id.uuidString.lowercased()
        loggedOutServerIDs.remove(serverID)
        cache.wipeServer(serverID: serverID)
        let reason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile: profile,
            mutation: .deleted
        )
        _ = studyQueue.detachItemsFromServer(
            serverID: serverID,
            previousProfileName: profile.name,
            previousOrigin: profile.origin,
            reason: reason
        )
        detachedStudyUpdates = studyQueue.detachedItems()
        if activeServerID == serverID {
            cachedNotes = []
            stats = OfflineNotesCacheStats()
            pendingStudyUpdates = []
            lastStudySyncMessage = nil
        }
    }

    /// Immediately wipes read-only cached notes when a server's normalized origin
    /// changes, while DETACHING (never silently deleting) unsent study mastery updates
    /// so they can never flush to the new origin and remain visible for explicit user Discard.
    public func handleServerOriginChanged(previous: ServerProfile, updated: ServerProfile) {
        guard ServerLifecycleCleanupPolicy.classifyEdit(previous: previous, updated: updated) == .originChanged else {
            return
        }
        let serverID = previous.id.uuidString.lowercased()
        loggedOutServerIDs.remove(serverID)
        cache.wipeServer(serverID: serverID)
        let reason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile: previous,
            mutation: .originChanged
        )
        _ = studyQueue.detachItemsFromServer(
            serverID: serverID,
            previousProfileName: previous.name,
            previousOrigin: previous.origin,
            reason: reason
        )
        detachedStudyUpdates = studyQueue.detachedItems()
        if activeServerID == serverID {
            cachedNotes = []
            stats = OfflineNotesCacheStats()
            pendingStudyUpdates = []
            lastStudySyncMessage = nil
        }
    }

    /// Explicitly discards all detached study updates belonging to removed or URL-changed servers.
    public func discardDetachedStudyUpdates() {
        studyQueue.discardDetachedItems()
        detachedStudyUpdates = studyQueue.detachedItems()
    }

    public func clearCachedNotes(for profile: ServerProfile?) {
        guard let profile else { return }
        let serverID = profile.id.uuidString.lowercased()
        cache.wipeServer(serverID: serverID)
        refresh(for: profile)
    }

    /// Enqueues a Knowledge Studio mastery/review update into `OfflineStudySyncQueue`
    /// and optimistically updates the cached note's metadata for immediate offline UI feedback.
    @discardableResult
    public func queueMasteryUpdate(
        for note: OfflineCachedNote,
        profile: ServerProfile,
        mastery: Int,
        lastReviewed: String?,
        nextReview: String?
    ) -> QueuedMasteryUpdate? {
        guard isEnabled else { return nil }
        let serverID = profile.id.uuidString.lowercased()
        let freshestBaseVersion = cache.cachedVersion(
            forServerID: serverID,
            hostId: note.hostId,
            vaultId: note.vaultId,
            path: note.path
        ) ?? note.version
        let queued = studyQueue.enqueue(
            serverId: serverID,
            hostId: note.hostId,
            vaultId: note.vaultId,
            path: note.path,
            noteTitle: note.title,
            mastery: mastery,
            lastReviewed: lastReviewed,
            nextReview: nextReview,
            baseVersion: freshestBaseVersion,
            originSerialized: profile.origin?.serialized,
            serverLabel: profile.name
        )
        if queued != nil {
            cache.updateLessonMetadata(
                forServerID: serverID,
                hostId: note.hostId,
                vaultId: note.vaultId,
                path: note.path,
                mastery: mastery,
                lastReviewed: lastReviewed,
                nextReview: nextReview
            )
            refresh(for: profile)
        }
        return queued
    }

    public func resolveConflictApplyMine(id: UUID, profile: ServerProfile) {
        _ = studyQueue.resolveConflictApplyMine(id: id)
        refresh(for: profile)
    }

    public func discardStudyUpdate(id: UUID, profile: ServerProfile) {
        studyQueue.remove(id: id)
        refresh(for: profile)
    }

    /// Flushes queued study mastery updates to `PATCH /api/notes/vaults/:id/learning/mastery`
    /// using `SameOriginRedirectDelegate` and the active origin's session cookie.
    public func flushStudySyncQueue(
        for profile: ServerProfile?,
        isLocked: Bool
    ) async {
        guard isEnabled, !isLocked, let profile, !isFlushingStudySync else {
            refresh(for: profile)
            return
        }
        let serverID = profile.id.uuidString.lowercased()
        guard !loggedOutServerIDs.contains(serverID) else { return }
        let due = studyQueue.allItems(forServerID: serverID).filter {
            $0.status == .pending || $0.status == .failedRetryable
        }
        guard !due.isEmpty else {
            refresh(for: profile)
            return
        }

        isFlushingStudySync = true
        defer {
            isFlushingStudySync = false
            refresh(for: profile)
        }

        let transport = URLSessionStudyMasteryTransport(cookieProvider: cookieProvider)
        let report = await studyQueue.flush(for: profile, transport: transport, cache: cache)

        if report.pausedForAuth {
            lastStudySyncMessage = "Sign in to sync \(report.remainingPending) study update(s)."
        } else if report.conflicts > 0 {
            lastStudySyncMessage = "\(report.conflicts) mastery update\(report.conflicts == 1 ? "" : "s") conflicted with a newer note version."
        } else if report.succeeded > 0 && report.remainingPending == 0 {
            lastStudySyncMessage = "Synced \(report.succeeded) study update\(report.succeeded == 1 ? "" : "s")."
        } else if report.succeeded > 0 && report.remainingPending > 0 {
            lastStudySyncMessage = "Synced \(report.succeeded) study update\(report.succeeded == 1 ? "" : "s"); \(report.remainingPending) newer edit\(report.remainingPending == 1 ? "" : "s") pending."
        } else if report.pausedForOffline {
            lastStudySyncMessage = "Offline — \(report.remainingPending) study update(s) queued."
        } else if report.permanentFailures > 0 {
            lastStudySyncMessage = "\(report.permanentFailures) study update(s) could not be synced."
        }
    }

    private func postResyncRequested(reason: OfflineNotesResyncReason) {
        guard isEnabled else { return }
        NotificationCenter.default.post(
            name: Self.resyncRequestedNotification,
            object: self,
            userInfo: [Self.resyncReasonUserInfoKey: reason.rawValue]
        )
    }
}
#endif
