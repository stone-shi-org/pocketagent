import XCTest
@testable import PocketAgentCore

final class NativeStudyDeckStoreTests: XCTestCase {
    private var tempRoot: URL!
    private var defaultsSuiteName: String!
    private var defaults: UserDefaults!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa-study-deck-tests-\(UUID().uuidString)", isDirectory: true)
        defaultsSuiteName = "com.shifamily.pocketagent.tests.studyDeck.\(UUID().uuidString)"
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

    // MARK: - Spaced-Repetition Scheduler & Rating Payloads

    func testSchedulerComputesMasteryIntervalsAndRequeueForAllFourRatings() {
        // Again: lapses to L1 (+1d) and re-queues in session
        let again = StudyCardScheduler.schedule(currentMastery: 3, rating: .again, asOfDate: "2026-12-26")
        XCTAssertEqual(again.mastery, 1)
        XCTAssertEqual(again.lastReviewed, "2026-12-26")
        XCTAssertEqual(again.nextReview, "2026-12-27")
        XCTAssertEqual(again.intervalDays, 1)
        XCTAssertTrue(again.requeueInSession)

        // Hard: retains L2 with +2d
        let hard = StudyCardScheduler.schedule(currentMastery: 2, rating: .hard, asOfDate: "2026-12-30")
        XCTAssertEqual(hard.mastery, 2)
        XCTAssertEqual(hard.intervalDays, 2)
        XCTAssertEqual(hard.nextReview, "2027-01-01", "Year boundary rollover must be exact")
        XCTAssertFalse(hard.requeueInSession)

        // Good: promotes L2 -> L3 (+7d)
        let good = StudyCardScheduler.schedule(currentMastery: 2, rating: .good, asOfDate: "2026-12-26")
        XCTAssertEqual(good.mastery, 3)
        XCTAssertEqual(good.intervalDays, 7)
        XCTAssertEqual(good.nextReview, "2027-01-02")
        XCTAssertFalse(good.requeueInSession)

        // Easy: fast-tracks L1 -> L3 (+14d) and caps at L4 (+30d)
        let easyFrom1 = StudyCardScheduler.schedule(currentMastery: 1, rating: .easy, asOfDate: "2026-02-20")
        XCTAssertEqual(easyFrom1.mastery, 3)
        XCTAssertEqual(easyFrom1.intervalDays, 14)
        XCTAssertEqual(easyFrom1.nextReview, "2026-03-06")

        let easyFrom4 = StudyCardScheduler.schedule(currentMastery: 4, rating: .easy, asOfDate: "2026-12-01")
        XCTAssertEqual(easyFrom4.mastery, 4)
        XCTAssertEqual(easyFrom4.intervalDays, 30)
        XCTAssertEqual(easyFrom4.nextReview, "2026-12-31")
    }

    func testFlashcardExtractorPullsQuestionsHeadingsAndStripsFrontmatter() {
        let md = """
        ---
        title: FlashAttention
        mastery: 2
        ---
        # FlashAttention

        ## Why is standard attention IO-bound?
        - Why does tiling avoid HBM materialization?
        - How does online softmax stay numerically stable?

        ## Core Algorithm
        Tile Q, K, V in SRAM and fuse softmax + matmul.
        """
        let extracted = StudyFlashcardExtractor.extract(from: md)
        XCTAssertEqual(extracted.promptCues, [
            "Why does tiling avoid HBM materialization?",
            "How does online softmax stay numerically stable?",
        ])
        XCTAssertFalse(extracted.answerMarkdown.contains("mastery: 2"))
        XCTAssertTrue(extracted.answerMarkdown.contains("Tile Q, K, V in SRAM"))
    }

    // MARK: - Online Mastery Sync, Requeue on Again, and 409 Conflict Confirmation

    @MainActor
    func testOnlineDeckSyncsMasteryRequeuesAgainAndRequiresExplicit409Confirmation() async throws {
        let profile = try ServerProfile(name: "Local", urlString: "https://pa.example.com", kind: .standalone)
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        cache.setEnabled(true)
        let queue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot)

        let card1 = StudyFlashcard(
            vaultID: "v1",
            vaultName: "ML Wiki",
            path: "curriculum/01-svd.md",
            title: "SVD Decomposition",
            track: "01-math",
            trackTitle: "Math",
            mastery: 2,
            due: true,
            overdueDays: 4
        )
        let card2 = StudyFlashcard(
            vaultID: "v1",
            vaultName: "ML Wiki",
            path: "curriculum/02-attention.md",
            title: "Multi-Head Attention",
            track: "02-transformers",
            trackTitle: "Transformers",
            mastery: 1,
            due: true,
            overdueDays: 1
        )

        let fakeService = FakeStudyDeckService()
        fakeService.statusSnapshot = StudyLearningStatusSnapshot(
            vaultID: "v1",
            asOf: "2026-12-26",
            totalLessons: 2,
            dueCount: 2,
            dueForReview: [card2, card1] // Intentionally out of overdue order to verify sorting
        )
        fakeService.noteByPath = [
            "curriculum/01-svd.md": NativeNoteDocument(
                vaultID: "v1",
                vaultName: "ML Wiki",
                path: "curriculum/01-svd.md",
                content: "# SVD\n## Intuition\nA = U Sigma V^T",
                version: "1111111111111111"
            ),
            "curriculum/02-attention.md": NativeNoteDocument(
                vaultID: "v1",
                vaultName: "ML Wiki",
                path: "curriculum/02-attention.md",
                content: "# Attention\n## Formula\nsoftmax(QK^T / sqrt(d)) V",
                version: "2222222222222222"
            ),
        ]
        fakeService.syncOutcomes = [
            // 1st card rated Good -> syncs online
            .succeeded(newVersion: "1111111111111112", mastery: 3, lastReviewed: "2026-12-26", nextReview: "2027-01-02"),
            // 2nd card rated Again -> hits 409 version_conflict first
            .versionConflict(serverVersion: "2222222222222299", actorLabel: "desktop", message: "Changed on desktop"),
            // Explicit user confirmation "Apply My Rating" -> succeeds with new baseVersion
            .succeeded(newVersion: "2222222222222300", mastery: 1, lastReviewed: "2026-12-26", nextReview: "2026-12-27"),
        ]

        let store = NativeStudyDeckStore(service: fakeService, offlineCache: cache, studyQueue: queue)
        await store.loadDeck(profile: profile, vaultID: "v1", vaultName: "ML Wiki", asOfDate: "2026-12-26")

        // Most-overdue card (card1, 4d overdue) must come first and have prefetched content & version.
        XCTAssertEqual(store.cards.count, 2)
        XCTAssertEqual(store.currentCard?.path, "curriculum/01-svd.md")
        XCTAssertEqual(store.currentCard?.version, "1111111111111111")
        XCTAssertTrue(store.currentCard?.isContentLoaded == true)

        // Flip and rate card1 Good -> syncs immediately via PATCH /learning/mastery
        store.flipCurrentCard()
        XCTAssertTrue(store.isCardFlipped)
        let r1 = await store.rateCurrentCard(.good, profile: profile, asOfDate: "2026-12-26")
        if case .syncedOnline(let sched) = r1 {
            XCTAssertEqual(sched.mastery, 3)
            XCTAssertEqual(sched.nextReview, "2027-01-02")
        } else {
            XCTFail("Expected .syncedOnline, got \(r1)")
        }
        XCTAssertEqual(fakeService.sentUpdates.first?.baseVersion, "1111111111111111")
        XCTAssertEqual(store.syncedOnlineCount, 1)
        XCTAssertEqual(store.currentIndex, 1)
        XCTAssertFalse(store.isCardFlipped)

        // Rate card2 Again -> hits 409 conflict; deck must NOT advance until user explicitly confirms!
        let r2 = await store.rateCurrentCard(.again, profile: profile, asOfDate: "2026-12-26")
        if case .conflict(let conflictState) = r2 {
            XCTAssertEqual(conflictState.serverVersion, "2222222222222299")
            XCTAssertEqual(conflictState.actorLabel, "desktop")
        } else {
            XCTFail("Expected .conflict, got \(r2)")
        }
        XCTAssertNotNil(store.pendingConflict)
        XCTAssertEqual(store.currentIndex, 1, "Deck must pause on 409 conflict until user decides")

        // Explicit user confirmation "Apply My Rating" adopts serverVersion and re-queues Again card at end
        let resolved = await store.resolveConflictApplyMine(profile: profile)
        if case .syncedOnline = resolved {
            // Expected
        } else {
            XCTFail("Expected .syncedOnline on conflict resolution, got \(resolved)")
        }
        XCTAssertNil(store.pendingConflict)
        XCTAssertEqual(fakeService.sentUpdates.last?.baseVersion, "2222222222222299")
        XCTAssertEqual(store.cards.count, 3, "Again card must re-enter the session stack once for recall")
        XCTAssertEqual(store.currentCard?.path, "curriculum/02-attention.md")
    }

    // MARK: - Offline Fallback & Opt-In Disk Persistence Invariant

    @MainActor
    func testOfflineFallbackQueuesIntoStudySyncQueueOnlyWhenOptInCacheEnabled() async throws {
        let profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let serverID = profile.id.uuidString.lowercased()

        // 1. With opt-in Offline Cache ENABLED: offline deck loads cached lessons & queues into OfflineStudySyncQueue
        let cacheOn = OfflineNotesCache(rootDirectoryURL: tempRoot.appendingPathComponent("on", isDirectory: true), defaults: defaults)
        cacheOn.setEnabled(true)
        let queueOn = OfflineStudySyncQueue(rootDirectoryURL: tempRoot.appendingPathComponent("on", isDirectory: true))
        _ = try XCTUnwrap(cacheOn.upsert(
            OfflineNoteSyncRequest(
                serverId: serverID,
                hostId: "dev01",
                vaultId: "v1",
                vaultName: "ML Wiki",
                path: "curriculum/01-backprop.md",
                title: "Backpropagation",
                markdown: "# Backprop\n## Chain Rule\ndL/dx = dL/dy * dy/dx",
                version: "abcdef0123456789",
                mastery: 1,
                lastReviewed: "2026-12-20",
                nextReview: "2026-12-25",
                track: "01-basics",
                trackTitle: "Basics",
                updatedAtMs: 1_735_150_000_000
            ),
            forServerID: serverID
        ))

        let storeOn = NativeStudyDeckStore(service: FakeStudyDeckService(), offlineCache: cacheOn, studyQueue: queueOn)
        await storeOn.loadDeck(
            profile: profile,
            vaultID: "v1",
            vaultName: "ML Wiki",
            hostID: "dev01",
            isOnline: false,
            asOfDate: "2026-12-26"
        )
        XCTAssertTrue(storeOn.isOfflineMode)
        XCTAssertEqual(storeOn.cards.count, 1)
        XCTAssertEqual(storeOn.currentCard?.title, "Backpropagation")

        let offRate = await storeOn.rateCurrentCard(.easy, profile: profile, asOfDate: "2026-12-26")
        if case .queuedOffline(let sched, let persisted) = offRate {
            XCTAssertTrue(persisted)
            XCTAssertEqual(sched.mastery, 3)
        } else {
            XCTFail("Expected .queuedOffline(persisted: true), got \(offRate)")
        }
        XCTAssertEqual(queueOn.allItems(forServerID: serverID).count, 1)
        XCTAssertEqual(queueOn.allItems(forServerID: serverID).first?.baseVersion, "abcdef0123456789")
        XCTAssertTrue(storeOn.isDeckComplete)

        // 2. With opt-in Offline Cache DISABLED: transient connectivity failure mid-study MUST NOT write disk files!
        let offDir = tempRoot.appendingPathComponent("off", isDirectory: true)
        let offSuite = "com.shifamily.pocketagent.tests.studyDeckOff.\(UUID().uuidString)"
        let offDefaults = try XCTUnwrap(UserDefaults(suiteName: offSuite))
        defer { offDefaults.removePersistentDomain(forName: offSuite) }

        let cacheOff = OfflineNotesCache(rootDirectoryURL: offDir, defaults: offDefaults)
        XCTAssertFalse(cacheOff.isEnabled)
        let queueOff = OfflineStudySyncQueue(rootDirectoryURL: offDir)

        let dropService = FakeStudyDeckService()
        dropService.statusSnapshot = StudyLearningStatusSnapshot(
            vaultID: "v1",
            asOf: "2026-12-26",
            dueForReview: [
                StudyFlashcard(vaultID: "v1", vaultName: "Wiki", path: "lesson.md", title: "Lesson", mastery: 1, due: true),
            ]
        )
        dropService.syncOutcomes = [.connectivityFailure("No internet")]

        let storeOff = NativeStudyDeckStore(service: dropService, offlineCache: cacheOff, studyQueue: queueOff)
        await storeOff.loadDeck(profile: profile, vaultID: "v1", vaultName: "Wiki", isOnline: true, asOfDate: "2026-12-26")
        let memOnly = await storeOff.rateCurrentCard(.good, profile: profile, asOfDate: "2026-12-26")
        if case .queuedOffline(_, let persisted) = memOnly {
            XCTAssertFalse(persisted, "Must NOT write OfflineStudySyncQueue to disk when Offline Cache opt-in is OFF")
        } else {
            XCTFail("Expected .queuedOffline(persisted: false), got \(memOnly)")
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: offDir.path))
        XCTAssertEqual(storeOff.memoryOnlyUnsyncedUpdates.count, 1)

        // App Lock wipes memory-only unsynced updates immediately
        storeOff.setLocked(true)
        XCTAssertTrue(storeOff.memoryOnlyUnsyncedUpdates.isEmpty)
        XCTAssertTrue(storeOff.cards.isEmpty)
    }

    // MARK: - App Lock / Logout / Switch Immediate Wipe

    @MainActor
    func testAppLockAndLogoutImmediatelyWipeStudyDeckAndDenyRating() async throws {
        let profile = try ServerProfile(name: "Local", urlString: "https://pa.example.com", kind: .standalone)
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        let queue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot)

        let fakeService = FakeStudyDeckService()
        fakeService.statusSnapshot = StudyLearningStatusSnapshot(
            vaultID: "v1",
            asOf: "2026-12-26",
            dueForReview: [
                StudyFlashcard(vaultID: "v1", vaultName: "Wiki", path: "private.md", title: "Private Lesson", mastery: 2, due: true),
            ]
        )

        let store = NativeStudyDeckStore(service: fakeService, offlineCache: cache, studyQueue: queue)
        await store.loadDeck(profile: profile, vaultID: "v1", vaultName: "Wiki", asOfDate: "2026-12-26")
        XCTAssertEqual(store.cards.count, 1)

        store.setLocked(true)
        XCTAssertTrue(store.cards.isEmpty)
        XCTAssertNil(store.currentCard)
        XCTAssertNil(store.pendingConflict)

        let denied = await store.rateCurrentCard(.good, profile: profile, asOfDate: "2026-12-26")
        XCTAssertEqual(denied, .deniedWhileLocked)

        // Unlock -> reload -> logout wipes immediately
        store.setLocked(false)
        await store.loadDeck(profile: profile, vaultID: "v1", vaultName: "Wiki", asOfDate: "2026-12-26")
        XCTAssertEqual(store.cards.count, 1)
        store.setAuthenticated(false)
        XCTAssertTrue(store.cards.isEmpty)
        XCTAssertNil(store.vaultID)
    }
}

// MARK: - Test Double

private final class FakeStudyDeckService: NativeStudyDeckService, @unchecked Sendable {
    var statusSnapshot = StudyLearningStatusSnapshot(vaultID: "v1", asOf: "2026-12-26")
    var noteByPath: [String: NativeNoteDocument] = [:]
    var syncOutcomes: [StudyMasterySyncOutcome] = []
    var sentUpdates: [QueuedMasteryUpdate] = []

    func fetchLearningStatus(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        asOfDate: String
    ) async throws -> StudyLearningStatusSnapshot {
        statusSnapshot
    }

    func fetchLessonNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        if let doc = noteByPath[path] {
            return doc
        }
        return NativeNoteDocument(vaultID: vaultID, vaultName: vaultName, hostID: hostID, path: path, content: "# \(path)", version: "aaaaaaaa")
    }

    func syncMastery(
        profile: ServerProfile,
        update: QueuedMasteryUpdate
    ) async -> StudyMasterySyncOutcome {
        sentUpdates.append(update)
        if !syncOutcomes.isEmpty {
            return syncOutcomes.removeFirst()
        }
        return .succeeded(
            newVersion: "9999999999999999",
            mastery: update.mastery,
            lastReviewed: update.lastReviewed,
            nextReview: update.nextReview
        )
    }
}
