import XCTest
@testable import PocketAgentCore

final class OfflineNotesCacheTests: XCTestCase {
    private var tempRoot: URL!
    private var defaultsSuiteName: String!
    private var defaults: UserDefaults!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa-offline-notes-tests-\(UUID().uuidString)", isDirectory: true)
        defaultsSuiteName = "com.shifamily.pocketagent.tests.offlineNotes.\(UUID().uuidString)"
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

    func testOptInDefaultOffInvariantNeverWritesDiskUntilEnabled() {
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        XCTAssertFalse(cache.isEnabled, "Offline Notes Cache must be strictly OFF by default")

        let req = makeSyncRequest(path: "curriculum/01-intro.md", title: "Intro", markdown: "# Intro\nHello")
        XCTAssertNil(cache.upsert(req, forServerID: "srv-1"))
        XCTAssertTrue(cache.notes(forServerID: "srv-1").isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: tempRoot.path))
    }

    func testLRUEvictionByCountAndByteCapAndBackupExclusion() throws {
        let cache = OfflineNotesCache(
            rootDirectoryURL: tempRoot,
            defaults: defaults,
            maxNotesPerServer: 3,
            maxBytesPerServer: 10 * 1024 * 1024
        )
        cache.setEnabled(true)

        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        let n1 = try XCTUnwrap(cache.upsert(makeSyncRequest(path: "a.md", title: "A", markdown: "Alpha"), forServerID: "srv-1", now: t0))
        _ = try XCTUnwrap(cache.upsert(makeSyncRequest(path: "b.md", title: "B", markdown: "Beta"), forServerID: "srv-1", now: t0.addingTimeInterval(10)))
        _ = try XCTUnwrap(cache.upsert(makeSyncRequest(path: "c.md", title: "C", markdown: "Gamma"), forServerID: "srv-1", now: t0.addingTimeInterval(20)))

        // Touch oldest note A so B becomes least recently used.
        XCTAssertNotNil(cache.touch(noteID: n1.id, forServerID: "srv-1", now: t0.addingTimeInterval(25)))

        // Inserting D evicts B, keeping A, C, D.
        _ = try XCTUnwrap(cache.upsert(makeSyncRequest(path: "d.md", title: "D", markdown: "Delta"), forServerID: "srv-1", now: t0.addingTimeInterval(30)))
        let remainingPaths = Set(cache.notes(forServerID: "srv-1").map(\.path))
        XCTAssertEqual(remainingPaths, ["a.md", "c.md", "d.md"])

        // Verify directory is excluded from iCloud backups.
        let serverDir = cache.serverDirectoryURL(forServerID: "srv-1")
        let resourceValues = try serverDir.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(resourceValues.isExcludedFromBackup, true)

        // Byte-budget LRU eviction.
        let smallByteCache = OfflineNotesCache(
            rootDirectoryURL: tempRoot.appendingPathComponent("byte-cap", isDirectory: true),
            defaults: defaults,
            maxNotesPerServer: 50,
            maxBytesPerServer: 2200
        )
        let body800 = String(repeating: "x", count: 800)
        _ = try XCTUnwrap(smallByteCache.upsert(makeSyncRequest(path: "one.md", title: "One", markdown: body800), forServerID: "srv-b", now: t0))
        _ = try XCTUnwrap(smallByteCache.upsert(makeSyncRequest(path: "two.md", title: "Two", markdown: body800), forServerID: "srv-b", now: t0.addingTimeInterval(5)))
        _ = try XCTUnwrap(smallByteCache.upsert(makeSyncRequest(path: "three.md", title: "Three", markdown: body800), forServerID: "srv-b", now: t0.addingTimeInterval(10)))
        let byteRemaining = Set(smallByteCache.notes(forServerID: "srv-b").map(\.path))
        XCTAssertFalse(byteRemaining.contains("one.md"))
        XCTAssertTrue(byteRemaining.contains("three.md"))
        XCTAssertLessThanOrEqual(smallByteCache.stats(forServerID: "srv-b").totalBytes, 2200)
    }

    func testPerServerWipeOnLogoutAndFullWipeOnToggleOff() throws {
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        cache.setEnabled(true)

        _ = try XCTUnwrap(cache.upsert(makeSyncRequest(path: "s1.md", title: "Server 1 Note", markdown: "# S1"), forServerID: "srv-1"))
        _ = try XCTUnwrap(cache.upsert(makeSyncRequest(path: "s2.md", title: "Server 2 Note", markdown: "# S2"), forServerID: "srv-2"))

        // Logout / delete wipes only srv-1, keeping srv-2 intact.
        cache.wipeServer(serverID: "srv-1")
        XCTAssertTrue(cache.notes(forServerID: "srv-1").isEmpty)
        XCTAssertEqual(cache.notes(forServerID: "srv-2").count, 1)

        // Toggle OFF immediately wipes all servers from disk.
        cache.setEnabled(false)
        XCTAssertFalse(cache.isEnabled)
        XCTAssertTrue(cache.notes(forServerID: "srv-2").isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: tempRoot.path))
    }

    func testOfflineNoteRequestValidatorRejectsDisallowedFieldsNonMarkdownAndBadValues() throws {
        let valid = try OfflineNoteRequestValidator.decode(from: [
            "type": "syncOfflineNote",
            "serverId": "srv-1",
            "hostId": "homesrv",
            "vaultId": "vault-ml",
            "vaultName": "ML Wiki",
            "path": "curriculum/01-basics/01-linear-algebra.md",
            "title": "Linear Algebra 📐",
            "markdown": "# Linear Algebra\n- [ ] Review SVD",
            "version": "abcdef0123456789abcdef0123456789",
            "mastery": 2,
            "lastReviewed": "2026-12-20",
            "nextReview": "2026-12-27",
            "track": "01-basics",
            "trackTitle": "Foundations",
            "updatedAt": 1_735_150_000_000,
        ])
        XCTAssertEqual(valid.mastery, 2)
        XCTAssertEqual(valid.lastReviewed, "2026-12-20")
        XCTAssertEqual(valid.nextReview, "2026-12-27")
        XCTAssertEqual(valid.title, "Linear Algebra 📐")

        // Rejects disallowed extra keys (terminal logs, transcripts, secrets).
        for key in ["transcript", "terminalOutput", "secret", "token", "cookie", "messages"] {
            XCTAssertThrowsError(try OfflineNoteRequestValidator.decode(from: [
                "type": "syncOfflineNote",
                "serverId": "srv-1",
                "vaultId": "v1",
                "path": "a.md",
                "title": "A",
                "markdown": "# A",
                "updatedAt": 1_700_000_000_000,
                key: "nope",
            ])) { error in
                XCTAssertEqual(error as? BridgeMessageError, .disallowedField(key))
            }
        }

        // Rejects non-Markdown paths, `.obsidian/`, traversal, out-of-range/bool mastery, and oversized markdown.
        let invalidPaths = ["notes.txt", "doc.pdf", ".obsidian/app.json", ".git/config.md", "../secret.md", "/abs.md"]
        for badPath in invalidPaths {
            XCTAssertThrowsError(try OfflineNoteRequestValidator.decode(from: [
                "type": "syncOfflineNote",
                "serverId": "srv-1",
                "vaultId": "v1",
                "path": badPath,
                "title": "A",
                "markdown": "# A",
                "updatedAt": 1_700_000_000_000,
            ]), "Expected invalidField(path) for \(badPath)") { error in
                XCTAssertEqual(error as? BridgeMessageError, .invalidField("path"))
            }
        }

        // Boolean mastery must NOT silently coerce to 1.
        XCTAssertThrowsError(try OfflineNoteRequestValidator.decode(from: [
            "type": "syncOfflineNote",
            "serverId": "srv-1",
            "vaultId": "v1",
            "path": "a.md",
            "title": "A",
            "markdown": "# A",
            "mastery": true,
            "updatedAt": 1_700_000_000_000,
        ])) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("mastery"))
        }

        // Mastery out of 0...4 range rejected.
        XCTAssertThrowsError(try OfflineNoteRequestValidator.decode(from: [
            "type": "syncOfflineNote",
            "serverId": "srv-1",
            "vaultId": "v1",
            "path": "a.md",
            "title": "A",
            "markdown": "# A",
            "mastery": 5,
            "updatedAt": 1_700_000_000_000,
        ])) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("mastery"))
        }

        // Surrogate-plane emoji title boundary (120 allowed, 121 rejected).
        let okEmoji = String(repeating: "📘", count: OfflineNotesLimits.maxTitleLength)
        _ = try OfflineNoteRequestValidator.decode(from: [
            "type": "syncOfflineNote",
            "serverId": "srv-1",
            "vaultId": "v1",
            "path": "a.md",
            "title": okEmoji,
            "markdown": "# A",
            "updatedAt": 1_700_000_000_000,
        ])
        XCTAssertThrowsError(try OfflineNoteRequestValidator.decode(from: [
            "type": "syncOfflineNote",
            "serverId": "srv-1",
            "vaultId": "v1",
            "path": "a.md",
            "title": okEmoji + "📘",
            "markdown": "# A",
            "updatedAt": 1_700_000_000_000,
        ])) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("title"))
        }
    }

    func testOfflineStudySyncQueueCoalesceFlushAndConflictHandling() async throws {
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        cache.setEnabled(true)
        let queue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot)
        let profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let serverID = profile.id.uuidString.lowercased()

        _ = try XCTUnwrap(cache.upsert(
            makeSyncRequest(
                path: "curriculum/01-ml.md",
                title: "ML Basics",
                markdown: "# ML",
                version: "1111111111111111",
                mastery: 1
            ),
            forServerID: serverID
        ))

        // Enqueue two offline updates for the same note: coalesces while preserving original baseVersion.
        let first = try XCTUnwrap(queue.enqueue(
            serverId: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/01-ml.md",
            noteTitle: "ML Basics",
            mastery: 2,
            lastReviewed: "2026-12-24",
            nextReview: "2026-12-27",
            baseVersion: "1111111111111111"
        ))
        let second = try XCTUnwrap(queue.enqueue(
            serverId: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/01-ml.md",
            noteTitle: "ML Basics",
            mastery: 3,
            lastReviewed: "2026-12-25",
            nextReview: "2027-01-01",
            baseVersion: "9999999999999999"
        ))
        XCTAssertEqual(first.id, second.id)
        XCTAssertEqual(queue.allItems(forServerID: serverID).count, 1)
        XCTAssertEqual(second.mastery, 3)
        XCTAssertEqual(second.baseVersion, "1111111111111111", "Coalescing must preserve original baseVersion")

        // Verify exact PATCH request URL and JSON payload match server `PATCH /api/notes/vaults/:id/learning/mastery`.
        let patchReq = try XCTUnwrap(StudyMasteryRequestBuilder.makePatchRequest(
            baseURLString: profile.urlString,
            update: second,
            cookieHeader: "pocketagent_hub_sid=secret"
        ))
        XCTAssertEqual(patchReq.httpMethod, "PATCH")
        XCTAssertEqual(patchReq.url?.absoluteString, "https://hub.example.com/h/dev01/api/notes/vaults/vault-1/learning/mastery")
        XCTAssertEqual(patchReq.value(forHTTPHeaderField: "Cookie"), "pocketagent_hub_sid=secret")
        let bodyDict = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(patchReq.httpBody)) as? [String: Any])
        XCTAssertEqual(bodyDict["path"] as? String, "curriculum/01-ml.md")
        XCTAssertEqual(bodyDict["mastery"] as? Int, 3)
        XCTAssertEqual(bodyDict["baseVersion"] as? String, "1111111111111111")

        // 1. Flush hits 409 version_conflict -> parked in .conflict, never silently overwritten.
        let conflictTransport = FakeStudyTransport(outcome: .versionConflict(
            serverVersion: "2222222222222222",
            actorLabel: "desktop",
            message: "Note changed on disk."
        ))
        let conflictReport = await queue.flush(for: profile, transport: conflictTransport, cache: cache)
        XCTAssertEqual(conflictReport.conflicts, 1)
        XCTAssertEqual(conflictReport.succeeded, 0)
        let parked = try XCTUnwrap(queue.allItems(forServerID: serverID).first)
        XCTAssertEqual(parked.status, .conflict)
        XCTAssertEqual(parked.conflictServerVersion, "2222222222222222")
        XCTAssertEqual(parked.conflictActorLabel, "desktop")

        // Subsequent automatic flush does NOT touch a parked conflict until user confirms.
        let autoReport = await queue.flush(for: profile, transport: FakeStudyTransport(outcome: .succeeded(newVersion: "3333333333333333", mastery: 3, lastReviewed: "2026-12-25", nextReview: "2027-01-01")), cache: cache)
        XCTAssertEqual(autoReport.attempted, 0)

        // 2. Explicit user resolution ("Apply Mine") adopts serverVersion and succeeds cleanly.
        let resolved = try XCTUnwrap(queue.resolveConflictApplyMine(id: parked.id))
        XCTAssertEqual(resolved.status, .pending)
        XCTAssertEqual(resolved.baseVersion, "2222222222222222")

        let okTransport = FakeStudyTransport(outcome: .succeeded(
            newVersion: "3333333333333333",
            mastery: 3,
            lastReviewed: "2026-12-25",
            nextReview: "2027-01-01"
        ))
        let okReport = await queue.flush(for: profile, transport: okTransport, cache: cache)
        XCTAssertEqual(okReport.succeeded, 1)
        XCTAssertEqual(okReport.remainingPending, 0)
        XCTAssertTrue(queue.allItems(forServerID: serverID).isEmpty)

        // Cache metadata updated with the server's confirmed new version and mastery.
        let cached = try XCTUnwrap(cache.notes(forServerID: serverID).first)
        XCTAssertEqual(cached.version, "3333333333333333")
        XCTAssertEqual(cached.mastery, 3)

        // 3. Auth failure pauses flush without burning attempts.
        _ = queue.enqueue(
            serverId: serverID,
            vaultId: "vault-1",
            path: "curriculum/02-opt.md",
            noteTitle: "Optimization",
            mastery: 4
        )
        let authReport = await queue.flush(for: profile, transport: FakeStudyTransport(outcome: .needsAuth), cache: cache)
        XCTAssertTrue(authReport.pausedForAuth)
        XCTAssertEqual(queue.allItems(forServerID: serverID).first?.attemptCount, 0)

        // 4. Logout / delete wipes queued study updates for that server.
        queue.wipeServer(serverID: serverID)
        XCTAssertTrue(queue.allItems(forServerID: serverID).isEmpty)
    }

    private func makeSyncRequest(
        path: String,
        title: String,
        markdown: String,
        version: String? = "aaaa1111bbbb2222",
        mastery: Int? = nil
    ) -> OfflineNoteSyncRequest {
        OfflineNoteSyncRequest(
            serverId: "srv-1",
            hostId: "dev01",
            vaultId: "vault-1",
            vaultName: "Notes",
            path: path,
            title: title,
            markdown: markdown,
            version: version,
            mastery: mastery,
            updatedAtMs: 1_735_150_000_000
        )
    }
}

private struct FakeStudyTransport: StudyMasteryTransport {
    let outcome: StudyMasterySyncOutcome

    func sync(update: QueuedMasteryUpdate, profile: ServerProfile) async -> StudyMasterySyncOutcome {
        outcome
    }
}
