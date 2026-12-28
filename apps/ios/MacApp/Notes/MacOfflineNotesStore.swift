#if os(macOS)
import Combine
import Foundation
import PocketAgentCore

/// `@MainActor` coordinator for opt-in macOS Offline Notes Caching & Knowledge Studio
/// mastery sync (`PA-423`, mirrors iOS `PA-352` `OfflineNotesStore`).
///
/// Privacy & security invariants:
/// - **Strictly OFF by default** (`OfflineNotesLimits.enabledDefaultsKey` defaults to `false`).
/// - Backed by `OfflineNotesCache` (per-server 50 notes / 10 MiB LRU, `0600` file / `0700`
///   directory POSIX permissions via `MacFileProtection`, `isExcludedFromBackup = true`) and
///   `OfflineStudySyncQueue` (`PATCH [/h/<hostId>]/api/notes/vaults/:id/learning/mastery`).
/// - Wiped completely from disk on toggle OFF, and wiped immediately per-server on logout,
///   server deletion, or server origin change.
/// - Refuses reads, writes, and sync while App Lock is active, clearing its in-memory view
///   snapshot immediately on lock.
@MainActor
public final class MacOfflineNotesStore: ObservableObject {
    public let cache: OfflineNotesCache
    public let studyQueue: OfflineStudySyncQueue

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var cachedNotes: [OfflineCachedNote] = []
    @Published public private(set) var stats: OfflineNotesCacheStats = OfflineNotesCacheStats()
    @Published public private(set) var pendingStudyUpdates: [QueuedMasteryUpdate] = []
    @Published public private(set) var isFlushingStudySync: Bool = false
    @Published public private(set) var lastStudySyncMessage: String?

    private var activeServerID: String?
    private var loggedOutServerIDs: Set<String> = []
    private var isLocked: Bool = false
    private let cookieProvider: SessionCookieProvider

    public init(
        cache: OfflineNotesCache = OfflineNotesCache(),
        studyQueue: OfflineStudySyncQueue = OfflineStudySyncQueue(),
        cookieProvider: SessionCookieProvider
    ) {
        self.cache = cache
        self.studyQueue = studyQueue
        self.cookieProvider = cookieProvider
        self.isEnabled = cache.isEnabled
    }

    public var pendingMasteryCount: Int {
        guard !isLocked else { return 0 }
        return pendingStudyUpdates.filter { $0.status == .pending || $0.status == .failedRetryable }.count
    }

    public var conflictMasteryCount: Int {
        guard !isLocked else { return 0 }
        return pendingStudyUpdates.filter { $0.status == .conflict }.count
    }

    public func refresh(for profile: ServerProfile?) {
        let serverID = profile?.id.uuidString.lowercased()
        activeServerID = serverID
        isEnabled = cache.isEnabled
        guard isEnabled, !isLocked, let serverID, !loggedOutServerIDs.contains(serverID) else {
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
        guard cache.isEnabled, !isLocked, let profile else { return false }
        let serverID = profile.id.uuidString.lowercased()
        guard !loggedOutServerIDs.contains(serverID) else { return false }
        return cache.stats(forServerID: serverID).noteCount > 0
    }

    /// Toggles the opt-in "Cache Recent Notes Offline" setting.
    ///
    /// Turning OFF immediately wipes every cached note and queued study update across
    /// all servers from disk. Turning ON while unlocked requests a web resync so any
    /// open Markdown note or Knowledge Studio lesson caches right away.
    public func setEnabled(
        _ enabled: Bool,
        activeProfile: ServerProfile?,
        isLocked: Bool
    ) {
        self.isLocked = isLocked
        guard !isLocked else { return }
        cache.setEnabled(enabled)
        isEnabled = cache.isEnabled
        if !enabled {
            studyQueue.wipeAll(includeDetached: true)
            lastStudySyncMessage = nil
            cachedNotes = []
            stats = OfflineNotesCacheStats()
            pendingStudyUpdates = []
            return
        }
        refresh(for: activeProfile)
        postResyncRequested(reason: .enabled)
    }

    /// Handles a validated `syncOfflineNote` bridge payload from `WKWebView`.
    /// Strictly ignored when the opt-in toggle is OFF, App Lock is active, or signed out.
    public func receiveOfflineNote(
        _ request: OfflineNoteSyncRequest,
        for profile: ServerProfile?,
        isLocked: Bool
    ) {
        self.isLocked = isLocked
        guard isEnabled, !isLocked, let profile else { return }
        let serverID = profile.id.uuidString.lowercased()
        guard !loggedOutServerIDs.contains(serverID) else { return }
        _ = cache.upsert(request, forServerID: serverID)
        if activeServerID == nil || activeServerID == serverID {
            refresh(for: profile)
        }
    }

    /// Touches a note when opened in `MacOfflineReaderView` to refresh LRU recency.
    public func markNoteRead(_ note: OfflineCachedNote, for profile: ServerProfile?) {
        guard isEnabled, !isLocked, let profile else { return }
        let serverID = profile.id.uuidString.lowercased()
        _ = cache.touch(noteID: note.id, forServerID: serverID)
        refresh(for: profile)
    }

    public func handleLockStateChanged(_ locked: Bool, activeProfile: ServerProfile?) {
        isLocked = locked
        if locked {
            cachedNotes = []
            stats = OfflineNotesCacheStats()
            pendingStudyUpdates = []
            lastStudySyncMessage = nil
        } else {
            refresh(for: activeProfile)
            if isEnabled {
                postResyncRequested(reason: .unlocked)
            }
        }
    }

    public func handleLogin(for profile: ServerProfile?) {
        guard let profile else { return }
        loggedOutServerIDs.remove(profile.id.uuidString.lowercased())
        refresh(for: profile)
    }

    /// Immediately wipes cached notes and queued mastery updates for a logged-out server.
    public func handleLogout(for profile: ServerProfile?) {
        guard let profile else { return }
        let serverID = profile.id.uuidString.lowercased()
        loggedOutServerIDs.insert(serverID)
        cache.wipeServer(serverID: serverID)
        studyQueue.wipeServer(serverID: serverID, includeDetached: true)
        if activeServerID == serverID {
            cachedNotes = []
            stats = OfflineNotesCacheStats()
            pendingStudyUpdates = []
            lastStudySyncMessage = nil
        }
    }

    /// Immediately wipes cached notes and queued mastery updates when a server is deleted.
    public func handleServerDeleted(_ profile: ServerProfile) {
        let serverID = profile.id.uuidString.lowercased()
        loggedOutServerIDs.remove(serverID)
        cache.wipeServer(serverID: serverID)
        studyQueue.wipeServer(serverID: serverID, includeDetached: true)
        if activeServerID == serverID {
            cachedNotes = []
            stats = OfflineNotesCacheStats()
            pendingStudyUpdates = []
            lastStudySyncMessage = nil
        }
    }

    /// Immediately wipes cached notes and queued mastery updates when a server's origin changes.
    public func handleServerOriginChanged(previous: ServerProfile, updated: ServerProfile) {
        guard ServerLifecycleCleanupPolicy.classifyEdit(previous: previous, updated: updated) == .originChanged else {
            return
        }
        let serverID = previous.id.uuidString.lowercased()
        loggedOutServerIDs.remove(serverID)
        cache.wipeServer(serverID: serverID)
        studyQueue.wipeServer(serverID: serverID, includeDetached: true)
        if activeServerID == serverID {
            cachedNotes = []
            stats = OfflineNotesCacheStats()
            pendingStudyUpdates = []
            lastStudySyncMessage = nil
        }
    }

    public func clearCachedNotes(for profile: ServerProfile?) {
        guard !isLocked, let profile else { return }
        let serverID = profile.id.uuidString.lowercased()
        cache.wipeServer(serverID: serverID)
        refresh(for: profile)
    }

    /// Enqueues a Knowledge Studio mastery/review update into `OfflineStudySyncQueue`
    /// strictly requiring a validated `baseVersion` so server edits are never silently overwritten.
    @discardableResult
    public func queueMasteryUpdate(
        for note: OfflineCachedNote,
        profile: ServerProfile,
        mastery: Int,
        lastReviewed: String?,
        nextReview: String?
    ) -> QueuedMasteryUpdate? {
        guard isEnabled, !isLocked else { return nil }
        let serverID = profile.id.uuidString.lowercased()
        let cachedVer = cache.cachedVersion(
            forServerID: serverID,
            hostId: note.hostId,
            vaultId: note.vaultId,
            path: note.path
        )
        guard let validatedVersion = MacOfflineCachePolicy.validatedBaseVersion(
            cachedVersion: cachedVer,
            fallbackNoteVersion: note.version
        ) else {
            lastStudySyncMessage = "Cannot update mastery offline — cached note is missing a version hash."
            return nil
        }
        let queued = studyQueue.enqueue(
            serverId: serverID,
            hostId: note.hostId,
            vaultId: note.vaultId,
            path: note.path,
            noteTitle: note.title,
            mastery: mastery,
            lastReviewed: lastReviewed,
            nextReview: nextReview,
            baseVersion: validatedVersion,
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

    /// Explicitly confirms applying a conflicted local mastery update against the
    /// server's reported latest version (`conflictServerVersion`).
    @discardableResult
    public func resolveConflictApplyMine(id: UUID, profile: ServerProfile) -> Bool {
        guard !isLocked else { return false }
        let serverID = profile.id.uuidString.lowercased()
        guard let existing = studyQueue.allItems(forServerID: serverID).first(where: { $0.id == id }),
              let confirmedVersion = OfflineNoteRequestValidator.sanitizeVersion(existing.conflictServerVersion) else {
            lastStudySyncMessage = "Server version unavailable for conflict override — discard and re-open online."
            return false
        }
        let updated = studyQueue.resolveConflictApplyMine(id: id, confirmedServerVersion: confirmedVersion)
        refresh(for: profile)
        return updated != nil
    }

    public func discardStudyUpdate(id: UUID, profile: ServerProfile) {
        guard !isLocked else { return }
        studyQueue.remove(id: id)
        refresh(for: profile)
    }

    /// Flushes queued study mastery updates to `PATCH [/h/<hostId>]/api/notes/vaults/:id/learning/mastery`
    /// using `SameOriginRedirectDelegate` and the active origin's session cookie.
    public func flushStudySyncQueue(
        for profile: ServerProfile?,
        isLocked: Bool
    ) async {
        self.isLocked = isLocked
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

        let baseTransport = URLSessionStudyMasteryTransport(cookieProvider: cookieProvider)
        let guardedTransport = VersionValidatedStudyMasteryTransport(inner: baseTransport)
        let report = await studyQueue.flush(for: profile, transport: guardedTransport, cache: cache)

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
        guard isEnabled, !isLocked else { return }
        NotificationCenter.default.post(
            name: .pocketAgentMacOfflineNotesResync,
            object: nil,
            userInfo: ["reason": reason.rawValue]
        )
    }
}

private struct VersionValidatedStudyMasteryTransport: StudyMasteryTransport, Sendable {
    let inner: StudyMasteryTransport

    func sync(update: QueuedMasteryUpdate, profile: ServerProfile) async -> StudyMasterySyncOutcome {
        guard OfflineNoteRequestValidator.sanitizeVersion(update.baseVersion) != nil else {
            return .permanentFailure("Skipped queued rating missing a note version.")
        }
        return await inner.sync(update: update, profile: profile)
    }
}
#endif
