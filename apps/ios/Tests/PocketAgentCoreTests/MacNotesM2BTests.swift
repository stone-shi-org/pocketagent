import Foundation
@testable import PocketAgentCore
import XCTest

// MARK: - Deterministic In-Memory Study Deck Stub (Zero Network)

private final class StubM2BStudyDeckService: NativeStudyDeckService, @unchecked Sendable {
    private let lock = NSLock()
    var statusResult: Result<StudyLearningStatusSnapshot, Error> = .failure(
        NativeNotesError.offline("offline")
    )
    var noteResultsByPath: [String: Result<NativeNoteDocument, Error>] = [:]
    var syncOutcomes: [StudyMasterySyncOutcome] = []
    var sentUpdates: [QueuedMasteryUpdate] = []
    var fetchedNotePaths: [String] = []

    func fetchLearningStatus(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        asOfDate: String
    ) async throws -> StudyLearningStatusSnapshot {
        try lock.withLock { statusResult }.get()
    }

    func fetchLessonNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        let result: Result<NativeNoteDocument, Error>? = lock.withLock {
            fetchedNotePaths.append(path)
            return noteResultsByPath[path]
        }
        if let result {
            return try result.get()
        }
        throw NativeNotesError.offline("note unavailable")
    }

    func syncMastery(
        profile: ServerProfile,
        update: QueuedMasteryUpdate
    ) async -> StudyMasterySyncOutcome {
        lock.withLock {
            sentUpdates.append(update)
            if syncOutcomes.isEmpty {
                return .succeeded(
                    newVersion: "sha256-synced-default-01",
                    mastery: update.mastery,
                    lastReviewed: update.lastReviewed,
                    nextReview: update.nextReview
                )
            }
            return syncOutcomes.removeFirst()
        }
    }
}

private final class StubM2BImportTriageService: NativeImportTriageService, @unchecked Sendable {
    var items: [NativeVaultImportItem] = []

    func listImports(
        profile: ServerProfile,
        vaultID: String,
        status: NativeVaultImportStatusFilter,
        category: String?,
        searchQuery: String?,
        hostID: String?
    ) async throws -> NativeVaultImportsList {
        NativeVaultImportsList(
            vaultId: vaultID,
            total: items.count,
            limit: 50,
            offset: 0,
            hasMore: false,
            items: items
        )
    }

    func syncSource(
        profile: ServerProfile,
        vaultID: String,
        sourceID: String,
        mode: NativeVaultImportSyncMode,
        hostID: String?
    ) async throws -> NativeVaultImportSyncResult {
        NativeVaultImportSyncResult(ok: true, sourceId: sourceID, insertedCount: 0)
    }

    func batchUpdate(
        profile: ServerProfile,
        vaultID: String,
        patch: NativeImportBatchPatch,
        hostID: String?
    ) async throws -> NativeVaultImportBatchResult {
        NativeVaultImportBatchResult(vaultId: vaultID, updatedCount: patch.ids.count, updated: patch.ids)
    }

    func classifyPending(
        profile: ServerProfile,
        vaultID: String,
        ids: [String]?,
        hostID: String?
    ) async throws -> NativeVaultImportClassifyResult {
        NativeVaultImportClassifyResult(model: nil, attemptedCount: 0, classifiedCount: 0)
    }

    func startMaterialize(
        profile: ServerProfile,
        vaultID: String,
        itemIds: [String]?,
        hostID: String?
    ) async throws -> NativeVaultImportJobProgress {
        NativeVaultImportJobProgress(jobId: "job-1", vaultId: vaultID, status: .completed, total: 0)
    }

    func getJobProgress(
        profile: ServerProfile,
        vaultID: String,
        jobID: String,
        hostID: String?
    ) async throws -> NativeVaultImportJobProgress {
        NativeVaultImportJobProgress(jobId: jobID, vaultId: vaultID, status: .completed, total: 0)
    }
}

private final class StubM2BDocWorkspacesService: NativeDocWorkspacesService, @unchecked Sendable {
    var workspaces: [NativeDocWorkspace] = []
    var files: [NativeDocFileEntry] = []

    func listWorkspaces(
        profile: ServerProfile,
        hostID: String?,
        hostLabel: String?
    ) async throws -> [NativeDocWorkspace] {
        workspaces
    }

    func listFiles(
        profile: ServerProfile,
        workspaceID: String,
        hostID: String?,
        hostLabel: String?
    ) async throws -> NativeDocWorkspaceFilesSnapshot {
        let ws = workspaces.first(where: { $0.workspaceID == workspaceID })
            ?? NativeDocWorkspace(workspaceID: workspaceID, name: workspaceID, hostID: hostID, hostLabel: hostLabel)
        return NativeDocWorkspaceFilesSnapshot(workspace: ws, entries: files)
    }

    func search(
        profile: ServerProfile,
        workspaceID: String,
        query: String,
        pathPrefix: String?,
        hostID: String?
    ) async throws -> NativeDocSearchResponse {
        NativeDocSearchResponse(query: query, mode: "keyword", hits: [])
    }

    func previewFile(
        profile: ServerProfile,
        workspaceID: String,
        path: String,
        hostID: String?
    ) async throws -> NativeDocFilePreview {
        NativeDocFilePreview(
            path: path,
            name: path,
            size: 4,
            kind: .text,
            previewKind: "text",
            text: "body"
        )
    }
}

// MARK: - PA-423 macOS M2B Tests

final class MacNotesM2BTests: XCTestCase {
    private var tempRoot: URL!
    private var defaultsSuiteName: String!
    private var defaults: UserDefaults!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa-423-m2b-tests-\(UUID().uuidString)", isDirectory: true)
        defaultsSuiteName = "com.shifamily.pocketagent.tests.macM2B.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: defaultsSuiteName)
    }

    override func tearDownWithError() throws {
        if let tempRoot {
            try? FileManager.default.removeItem(at: tempRoot)
        }
        if let defaultsSuiteName {
            defaults?.removePersistentDomain(forName: defaultsSuiteName)
        }
    }

    private func makeProfile(kind: ServerKind = .hub) -> ServerProfile {
        try! ServerProfile(
            id: UUID(),
            name: "Mac Studio Hub",
            urlString: "https://hub.example.com",
            kind: kind
        )
    }

    // MARK: - Bridge Capabilities & Request Builders

    func testMacOSDefaultCapabilitiesEnablesOfflineNotesWithoutPaidEntitlements() {
        let caps = BridgeCapabilities.macOSDefault()
        XCTAssertTrue(caps.offlineNotes)
        XCTAssertTrue(caps.quickLook)
        XCTAssertTrue(caps.commandPalette)
        XCTAssertTrue(caps.attentionInbox)
        // Paid iOS-only features remain strictly disabled on macOS.
        XCTAssertFalse(caps.pencilKit)
        XCTAssertFalse(caps.documentScanner)
        XCTAssertFalse(caps.liveTextScanner)
        XCTAssertFalse(caps.haptics)
    }

    func testFlashcardRequestBuildersFromAttentionInboxAndOfflineNote() {
        let due = AttentionDueReviewItem(
            vaultID: "v-ml",
            vaultName: "ML Wiki",
            hostID: "dev01",
            path: "curriculum/01-attention.md",
            title: "Attention",
            trackTitle: "Transformers",
            mastery: 2,
            overdueDays: 3,
            nextReview: "2026-12-20",
            route: "#/h/dev01/notes/v-ml/curriculum/01-attention.md"
        )
        let fromDue = MacNotesPolicy.flashcardRequest(from: due)
        XCTAssertEqual(fromDue.vaultID, "v-ml")
        XCTAssertEqual(fromDue.vaultName, "ML Wiki")
        XCTAssertEqual(fromDue.hostID, "dev01")
        XCTAssertEqual(fromDue.focusPath, "curriculum/01-attention.md")

        let cached = OfflineCachedNote(
            id: "n1",
            serverId: "srv",
            hostId: "dev02",
            vaultId: "v-off",
            vaultName: nil,
            path: "curriculum/02-lora.md",
            title: "LoRA",
            markdown: "# LoRA",
            version: "sha256-lora-0001",
            mastery: 1,
            updatedAtMs: 1_700_000_000_000
        )
        let fromCached = MacNotesPolicy.flashcardRequest(from: cached)
        XCTAssertEqual(fromCached.vaultID, "v-off")
        XCTAssertEqual(fromCached.vaultName, "Offline Study")
        XCTAssertEqual(fromCached.hostID, "dev02")
        XCTAssertEqual(fromCached.focusPath, "curriculum/02-lora.md")
    }

    // MARK: - Keyboard Shortcuts (Space flip, 1-4 rate)

    func testFlashcardKeyboardRouterEnforcesFlipCanRateLockConflictAndModifiers() {
        // Space flips on front and back when unlocked and active.
        XCTAssertEqual(
            MacFlashcardKeyboardRouter.resolve(
                characters: " ",
                hasPrimaryModifier: false,
                isLocked: false,
                hasActiveCard: true,
                isCardFlipped: false,
                canRateCurrentCard: false,
                isSubmitting: false,
                hasPendingConflict: false
            ),
            .flip
        )
        XCTAssertEqual(
            MacFlashcardKeyboardRouter.resolve(
                characters: " ",
                hasPrimaryModifier: false,
                isLocked: false,
                hasActiveCard: true,
                isCardFlipped: true,
                canRateCurrentCard: true,
                isSubmitting: false,
                hasPendingConflict: false
            ),
            .flip
        )

        // 1-4 map strictly when flipped AND canRateCurrentCard == true.
        let expected: [(String, StudyCardRating)] = [
            ("1", .again), ("2", .hard), ("3", .good), ("4", .easy),
        ]
        for (key, rating) in expected {
            XCTAssertEqual(
                MacFlashcardKeyboardRouter.resolve(
                    characters: key,
                    hasPrimaryModifier: false,
                    isLocked: false,
                    hasActiveCard: true,
                    isCardFlipped: true,
                    canRateCurrentCard: true,
                    isSubmitting: false,
                    hasPendingConflict: false
                ),
                .rate(rating)
            )
            // Refused before flip.
            XCTAssertNil(
                MacFlashcardKeyboardRouter.resolve(
                    characters: key,
                    hasPrimaryModifier: false,
                    isLocked: false,
                    hasActiveCard: true,
                    isCardFlipped: false,
                    canRateCurrentCard: true,
                    isSubmitting: false,
                    hasPendingConflict: false
                )
            )
            // Refused when baseVersion is missing (canRateCurrentCard == false).
            XCTAssertNil(
                MacFlashcardKeyboardRouter.resolve(
                    characters: key,
                    hasPrimaryModifier: false,
                    isLocked: false,
                    hasActiveCard: true,
                    isCardFlipped: true,
                    canRateCurrentCard: false,
                    isSubmitting: false,
                    hasPendingConflict: false
                )
            )
        }

        // Refused when locked, submitting, conflict active, no card, or primary modifier held.
        XCTAssertNil(MacFlashcardKeyboardRouter.resolve(
            characters: " ", hasPrimaryModifier: false, isLocked: true,
            hasActiveCard: true, isCardFlipped: false, canRateCurrentCard: true,
            isSubmitting: false, hasPendingConflict: false
        ))
        XCTAssertNil(MacFlashcardKeyboardRouter.resolve(
            characters: "3", hasPrimaryModifier: true, isLocked: false,
            hasActiveCard: true, isCardFlipped: true, canRateCurrentCard: true,
            isSubmitting: false, hasPendingConflict: false
        ))
        XCTAssertNil(MacFlashcardKeyboardRouter.resolve(
            characters: "3", hasPrimaryModifier: false, isLocked: false,
            hasActiveCard: true, isCardFlipped: true, canRateCurrentCard: true,
            isSubmitting: true, hasPendingConflict: false
        ))
        XCTAssertNil(MacFlashcardKeyboardRouter.resolve(
            characters: "3", hasPrimaryModifier: false, isLocked: false,
            hasActiveCard: true, isCardFlipped: true, canRateCurrentCard: true,
            isSubmitting: false, hasPendingConflict: true
        ))
        XCTAssertNil(MacFlashcardKeyboardRouter.resolve(
            characters: " ", hasPrimaryModifier: false, isLocked: false,
            hasActiveCard: false, isCardFlipped: false, canRateCurrentCard: true,
            isSubmitting: false, hasPendingConflict: false
        ))
    }

    // MARK: - baseVersion Enforcement & Retry Load

    @MainActor
    func testRatingRefusedWithoutBaseVersionAndEnabledAfterRetryLoad() async throws {
        let profile = makeProfile()
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        let queue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot)
        let service = StubM2BStudyDeckService()

        let lesson = StudyFlashcard(
            vaultID: "v1",
            vaultName: "ML Wiki",
            hostID: "dev01",
            path: "curriculum/01-softmax.md",
            title: "Softmax",
            track: "01-basics",
            trackTitle: "Basics",
            mastery: 1,
            due: true,
            overdueDays: 2
        )
        service.statusResult = .success(StudyLearningStatusSnapshot(
            vaultID: "v1",
            asOf: "2026-12-27",
            totalLessons: 1,
            dueCount: 1,
            dueForReview: [lesson]
        ))
        // Initial note load fails, so card has version == nil.
        service.noteResultsByPath["curriculum/01-softmax.md"] = .failure(
            NativeNotesError.serverError(statusCode: 503, message: "temporary 503")
        )

        let store = NativeStudyDeckStore(service: service, offlineCache: cache, studyQueue: queue)
        await store.loadDeck(
            profile: profile,
            vaultID: "v1",
            vaultName: "ML Wiki",
            hostID: "dev01",
            isOnline: true,
            asOfDate: "2026-12-27"
        )

        XCTAssertEqual(store.cards.count, 1)
        XCTAssertFalse(store.currentCard?.canRate ?? true)
        XCTAssertNotNil(store.currentCard?.contentLoadError)

        // Attempt to rate without baseVersion MUST fail without touching network or disk.
        let blocked = await store.rateCurrentCard(.good, profile: profile, asOfDate: "2026-12-27", isOnline: true)
        if case .failed = blocked {
            // Expected
        } else {
            XCTFail("Expected .failed when baseVersion is missing, got \(blocked)")
        }
        XCTAssertTrue(service.sentUpdates.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: queue.queueFileURL.path))
        XCTAssertEqual(store.currentIndex, 0)

        // Retry note load succeeds with a valid baseVersion -> rating now succeeds.
        service.noteResultsByPath["curriculum/01-softmax.md"] = .success(NativeNoteDocument(
            vaultID: "v1",
            vaultName: "ML Wiki",
            hostID: "dev01",
            path: "curriculum/01-softmax.md",
            content: "# Softmax\nNormalizes logits into probabilities.",
            version: "sha256-softmax-v0001"
        ))
        await store.retryCurrentCardLoad(profile: profile)
        XCTAssertTrue(store.currentCard?.canRate == true)
        XCTAssertNil(store.currentCard?.contentLoadError)

        let rated = await store.rateCurrentCard(.good, profile: profile, asOfDate: "2026-12-27", isOnline: true)
        if case .syncedOnline(let sched) = rated {
            XCTAssertEqual(sched.mastery, 2)
        } else {
            XCTFail("Expected .syncedOnline after retry load, got \(rated)")
        }
        XCTAssertEqual(service.sentUpdates.first?.baseVersion, "sha256-softmax-v0001")
    }

    // MARK: - Stale Queued Entry Pruning After Online Success & 409 Confirmation

    @MainActor
    func testOnlineSuccessPrunesStaleDiskQueuedAndParkedConflictEntriesBeforeAutoFlush() async throws {
        let profile = makeProfile()
        let serverID = profile.id.uuidString.lowercased()
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        cache.setEnabled(true)
        let queue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot)

        // Seed a stale pending entry for card A and a separate healthy queued entry for card B.
        let staleA = try XCTUnwrap(queue.enqueue(
            serverId: serverID,
            hostId: "dev01",
            vaultId: "v1",
            path: "curriculum/01-a.md",
            noteTitle: "Card A",
            mastery: 1,
            baseVersion: "sha256-stale-a-0001"
        ))
        _ = queue.parkConflict(
            id: staleA.id,
            serverVersion: "sha256-server-a-0002",
            actorLabel: "iPad",
            message: "Old conflict"
        )
        _ = try XCTUnwrap(queue.enqueue(
            serverId: serverID,
            hostId: "dev01",
            vaultId: "v1",
            path: "curriculum/02-b.md",
            noteTitle: "Card B",
            mastery: 3,
            baseVersion: "sha256-valid-b-0001"
        ))
        XCTAssertEqual(queue.allItems(forServerID: serverID).count, 2)

        let service = StubM2BStudyDeckService()
        let cardA = StudyFlashcard(
            vaultID: "v1",
            vaultName: "ML Wiki",
            hostID: "dev01",
            path: "curriculum/01-a.md",
            title: "Card A",
            mastery: 2,
            due: true,
            overdueDays: 1,
            version: "sha256-server-a-0002",
            isContentLoaded: true
        )
        service.statusResult = .success(StudyLearningStatusSnapshot(
            vaultID: "v1",
            asOf: "2026-12-27",
            totalLessons: 1,
            dueCount: 1,
            dueForReview: [cardA]
        ))
        service.noteResultsByPath["curriculum/01-a.md"] = .success(NativeNoteDocument(
            vaultID: "v1",
            vaultName: "ML Wiki",
            hostID: "dev01",
            path: "curriculum/01-a.md",
            content: "# Card A",
            version: "sha256-server-a-0002"
        ))
        service.syncOutcomes = [
            // Online rating for Card A succeeds.
            .succeeded(newVersion: "sha256-server-a-0003", mastery: 3, lastReviewed: "2026-12-27", nextReview: "2027-01-03"),
            // Auto-flush then syncs Card B (NOT stale Card A!).
            .succeeded(newVersion: "sha256-server-b-0002", mastery: 3, lastReviewed: nil, nextReview: nil),
        ]

        let store = NativeStudyDeckStore(service: service, offlineCache: cache, studyQueue: queue)
        await store.loadDeck(
            profile: profile,
            vaultID: "v1",
            vaultName: "ML Wiki",
            hostID: "dev01",
            isOnline: true,
            asOfDate: "2026-12-27"
        )

        let outcome = await store.rateCurrentCard(.good, profile: profile, asOfDate: "2026-12-27", isOnline: true)
        if case .syncedOnline = outcome {} else {
            XCTFail("Expected .syncedOnline, got \(outcome)")
        }

        // Stale parked conflict for Card A MUST be pruned, and Card B flushed cleanly.
        XCTAssertTrue(queue.allItems(forServerID: serverID).isEmpty)
        XCTAssertEqual(service.sentUpdates.map(\.path), ["curriculum/01-a.md", "curriculum/02-b.md"])
        XCTAssertEqual(service.sentUpdates.first?.baseVersion, "sha256-server-a-0002")
    }

    @MainActor
    func testConflictApplyMineRefusesMissingServerVersionAndSucceedsWithValidServerVersion() async throws {
        let profile = makeProfile()
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        let queue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot)
        let service = StubM2BStudyDeckService()

        let card = StudyFlashcard(
            vaultID: "v1",
            vaultName: "ML Wiki",
            path: "curriculum/01-rope.md",
            title: "RoPE",
            mastery: 2,
            due: true,
            overdueDays: 1
        )
        service.statusResult = .success(StudyLearningStatusSnapshot(
            vaultID: "v1",
            asOf: "2026-12-27",
            totalLessons: 1,
            dueCount: 1,
            dueForReview: [card]
        ))
        service.noteResultsByPath["curriculum/01-rope.md"] = .success(NativeNoteDocument(
            vaultID: "v1",
            vaultName: "ML Wiki",
            path: "curriculum/01-rope.md",
            content: "# RoPE",
            version: "sha256-rope-v0001"
        ))
        service.syncOutcomes = [
            // 409 response lacking a valid serverVersion must NOT silently force-overwrite.
            .versionConflict(serverVersion: nil, actorLabel: "Web", message: "Changed remotely"),
        ]

        let store = NativeStudyDeckStore(service: service, offlineCache: cache, studyQueue: queue)
        await store.loadDeck(profile: profile, vaultID: "v1", vaultName: "ML Wiki", isOnline: true, asOfDate: "2026-12-27")

        let first = await store.rateCurrentCard(.easy, profile: profile, asOfDate: "2026-12-27", isOnline: true)
        if case .conflict = first {} else {
            XCTFail("Expected .conflict, got \(first)")
        }

        let refused = await store.resolveConflictApplyMine(profile: profile)
        if case .failed = refused {} else {
            XCTFail("Expected .failed when serverVersion is missing, got \(refused)")
        }
        XCTAssertEqual(service.sentUpdates.count, 1, "Must not send a versionless overwrite")

        // Keep Server Version dismisses conflict, reloads latest server note in place, and sends no write.
        service.noteResultsByPath["curriculum/01-rope.md"] = .success(NativeNoteDocument(
            vaultID: "v1",
            vaultName: "ML Wiki",
            path: "curriculum/01-rope.md",
            content: "# RoPE\nUpdated remotely",
            version: "sha256-rope-v0002"
        ))
        await store.resolveConflictKeepServer(profile: profile)
        XCTAssertNil(store.pendingConflict)
        XCTAssertEqual(store.currentIndex, 0)
        XCTAssertEqual(store.currentCard?.version, "sha256-rope-v0002")
        XCTAssertEqual(service.sentUpdates.count, 1)
    }

    // MARK: - Offline Cache Default OFF, Strict POSIX 0600/0700 + Backup Exclusion + Complete Wipe

    func testOfflineCacheDefaultOffPermissionsBackupExclusionAndWipes() throws {
        let profile = makeProfile()
        let serverID = profile.id.uuidString.lowercased()
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)

        // Default OFF — zero files on disk, Offline Reader denied.
        XCTAssertFalse(cache.isEnabled)
        XCTAssertFalse(MacOfflineCachePolicy.canPresentOfflineReader(isLocked: false, isCacheEnabled: cache.isEnabled))
        XCTAssertNil(cache.upsert(
            OfflineNoteSyncRequest(
                serverId: serverID,
                vaultId: "v1",
                path: "notes/secret.md",
                title: "Secret",
                markdown: "body",
                version: "sha256-secret-0001",
                updatedAtMs: 1_700_000_000_000
            ),
            forServerID: serverID
        ))
        XCTAssertFalse(FileManager.default.fileExists(atPath: tempRoot.path))

        // Enable cache and store a lesson note -> verify policy, stats, permissions, and backup exclusion.
        cache.setEnabled(true)
        XCTAssertTrue(MacOfflineCachePolicy.canPresentOfflineReader(isLocked: false, isCacheEnabled: cache.isEnabled))
        XCTAssertFalse(MacOfflineCachePolicy.canPresentOfflineReader(isLocked: true, isCacheEnabled: cache.isEnabled))

        let saved = try XCTUnwrap(cache.upsert(
            OfflineNoteSyncRequest(
                serverId: serverID,
                hostId: "dev01",
                vaultId: "v1",
                vaultName: "Research",
                path: "curriculum/01-flash.md",
                title: "FlashAttention",
                markdown: "# FlashAttention\nTiled SRAM attention.",
                version: "sha256-flash-0001",
                mastery: 2,
                updatedAtMs: 1_700_000_000_000
            ),
            forServerID: serverID
        ))
        XCTAssertEqual(
            MacOfflineCachePolicy.validatedBaseVersion(
                cachedVersion: cache.cachedVersion(
                    forServerID: serverID,
                    hostId: "dev01",
                    vaultId: "v1",
                    path: "curriculum/01-flash.md"
                ),
                fallbackNoteVersion: saved.version
            ),
            "sha256-flash-0001"
        )
        XCTAssertNil(MacOfflineCachePolicy.validatedBaseVersion(cachedVersion: "short", fallbackNoteVersion: nil))

        let stats = cache.stats(forServerID: serverID)
        XCTAssertEqual(stats.noteCount, 1)
        XCTAssertEqual(stats.lessonCount, 1)
        XCTAssertTrue(
            MacOfflineCachePolicy.formatUsageSummary(stats: stats).contains("1/50 note (1 lesson)")
        )

        // Verify isExcludedFromBackup on root/server directories and POSIX 0700/0600 on macOS.
        let serverDir = cache.serverDirectoryURL(forServerID: serverID)
        let dirResources = try serverDir.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(dirResources.isExcludedFromBackup, true)

        #if os(macOS)
        let dirAttrs = try FileManager.default.attributesOfItem(atPath: serverDir.path)
        let dirPosix = (dirAttrs[.posixPermissions] as? NSNumber)?.uint16Value
        XCTAssertEqual(dirPosix.map { $0 & 0o777 }, 0o700)

        let enumerator = FileManager.default.enumerator(
            at: serverDir,
            includingPropertiesForKeys: [.isExcludedFromBackupKey, .isDirectoryKey]
        )
        var inspectedFiles = 0
        var inspectedDirs = 0
        while let entryURL = enumerator?.nextObject() as? URL {
            let entryResources = try entryURL.resourceValues(forKeys: [.isExcludedFromBackupKey, .isDirectoryKey])
            XCTAssertEqual(entryResources.isExcludedFromBackup, true)
            let entryAttrs = try FileManager.default.attributesOfItem(atPath: entryURL.path)
            let entryPosix = (entryAttrs[.posixPermissions] as? NSNumber)?.uint16Value
            if entryResources.isDirectory == true {
                inspectedDirs += 1
                XCTAssertEqual(entryPosix.map { $0 & 0o777 }, 0o700)
            } else {
                inspectedFiles += 1
                XCTAssertEqual(entryPosix.map { $0 & 0o777 }, 0o600)
            }
        }
        XCTAssertGreaterThan(inspectedFiles, 0)
        XCTAssertGreaterThan(inspectedDirs, 0)
        #endif

        // Toggle OFF MUST wipe the entire cache directory immediately.
        cache.setEnabled(false)
        XCTAssertFalse(cache.isEnabled)
        XCTAssertFalse(FileManager.default.fileExists(atPath: tempRoot.path))
        XCTAssertTrue(cache.notes(forServerID: serverID).isEmpty)
    }

    func testOfflineStudySyncQueueRemoveForNoteIsNoOpWhenFileAbsentAndDeletesWhenEmpty() throws {
        let queue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot)
        // Must NOT create any file when removing from an empty/nonexistent queue.
        XCTAssertEqual(
            queue.removeForNote(serverId: "srv-1", hostId: nil, vaultId: "v1", path: "a.md"),
            0
        )
        XCTAssertFalse(FileManager.default.fileExists(atPath: queue.queueFileURL.path))

        _ = try XCTUnwrap(queue.enqueue(
            serverId: "srv-1",
            hostId: "h1",
            vaultId: "v1",
            path: "curriculum/a.md",
            noteTitle: "A",
            mastery: 2,
            baseVersion: "sha256-version-0001"
        ))
        XCTAssertEqual(queue.pendingCount(forServerID: "SRV-1"), 1)
        XCTAssertEqual(
            queue.removeForNote(serverId: "SRV-1", hostId: "h1", vaultId: "v1", path: "curriculum/a.md"),
            1
        )
        XCTAssertEqual(queue.pendingCount(forServerID: "srv-1"), 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: queue.queueFileURL.path))
    }

    // MARK: - Import Triage & Doc Workspaces Lock / Wipe / .obsidian/ Safety

    @MainActor
    func testImportTriageAndDocWorkspacesRespectAppLockWipeAndObsidianRefusal() async {
        let profile = makeProfile()

        // Doc Workspaces path policy strictly refuses .obsidian/ and traversal paths.
        XCTAssertNil(NativeDocWorkspacePathPolicy.sanitizeRelativePath(".obsidian/app.json"))
        XCTAssertNil(NativeDocWorkspacePathPolicy.sanitizeRelativePath("../etc/passwd"))
        XCTAssertEqual(NativeDocWorkspacePathPolicy.sanitizeRelativePath("reports/q4.pdf"), "reports/q4.pdf")

        // AppLockPolicy denies all M2B surfaces while locked.
        XCTAssertFalse(AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsImportTriagePresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsImportTriageMutation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsDocWorkspacesPresentation(isLocked: true))

        let triageService = StubM2BImportTriageService()
        triageService.items = [
            NativeVaultImportItem(
                id: "imp-1",
                vaultId: "v1",
                sourceId: "zhihu",
                canonicalUrl: "https://arxiv.org/abs/1706.03762",
                title: "Attention Paper",
                excerpt: "Transformer architecture",
                status: .pending,
                proposedCategory: "ml/transformers",
                confidence: 0.92
            ),
        ]
        let triageStore = NativeImportTriageStore(service: triageService)
        await triageStore.load(profile: profile, vaultID: "v1", vaultName: "ML Wiki", hostID: "dev01")
        XCTAssertEqual(triageStore.items.count, 1)

        triageStore.setLocked(true)
        XCTAssertTrue(triageStore.items.isEmpty)
        XCTAssertNil(triageStore.vaultID)

        let docsService = StubM2BDocWorkspacesService()
        docsService.workspaces = [
            NativeDocWorkspace(workspaceID: "ws-1", name: "Specs", kind: "documents", hostID: "dev01"),
        ]
        docsService.files = [
            NativeDocFileEntry(
                path: "specs/design.pdf",
                name: "design.pdf",
                isDir: false,
                size: 1024,
                mtimeMs: 1_700_000_000_000,
                kind: .pdf
            ),
        ]
        let docsStore = NativeDocWorkspacesStore(service: docsService)
        await docsStore.refreshWorkspaces(profile: profile, hostID: "dev01")
        XCTAssertEqual(docsStore.workspaces.count, 1)
        await docsStore.openWorkspace(
            profile: profile,
            workspaceID: "ws-1",
            workspaceName: "Specs",
            hostID: "dev01"
        )
        XCTAssertEqual(docsStore.allEntries.count, 1)

        docsStore.setLocked(true)
        XCTAssertTrue(docsStore.workspaces.isEmpty)
        XCTAssertTrue(docsStore.allEntries.isEmpty)
        XCTAssertNil(docsStore.activeWorkspace)
    }
}
