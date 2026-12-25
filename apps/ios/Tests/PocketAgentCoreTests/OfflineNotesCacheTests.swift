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

    func testTapDuringInFlightFlushSurvivesAndSecondFlushUsesNewBaseVersion() async throws {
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
                version: "v1-initial",
                mastery: 1
            ),
            forServerID: serverID
        ))

        let firstQueued = try XCTUnwrap(queue.enqueue(
            serverId: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/01-ml.md",
            noteTitle: "ML Basics",
            mastery: 2,
            lastReviewed: "2026-12-25",
            nextReview: "2026-12-28",
            baseVersion: "v1-initial"
        ))
        XCTAssertEqual(firstQueued.revision, 1)
        cache.updateLessonMetadata(
            forServerID: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/01-ml.md",
            mastery: 2,
            lastReviewed: "2026-12-25",
            nextReview: "2026-12-28"
        )

        let gatedTransport = GatedStudyTransport(outcome: .succeeded(
            newVersion: "v2-after-first",
            mastery: 2,
            lastReviewed: "2026-12-25",
            nextReview: "2026-12-28"
        ))

        let firstFlushTask = Task {
            await queue.flush(for: profile, transport: gatedTransport, cache: cache)
        }

        // Wait until PATCH #1 (`mastery = 2, baseVersion = v1-initial`) is actively in flight.
        await gatedTransport.waitUntilStarted(count: 1)

        // User taps a newer mastery level (`4`) on the same note while PATCH #1 is still in flight.
        let newerQueued = try XCTUnwrap(queue.enqueue(
            serverId: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/01-ml.md",
            noteTitle: "ML Basics",
            mastery: 4,
            lastReviewed: "2026-12-25",
            nextReview: "2027-01-10",
            baseVersion: "v1-initial"
        ))
        XCTAssertEqual(newerQueued.id, firstQueued.id)
        XCTAssertEqual(newerQueued.revision, 2)
        cache.updateLessonMetadata(
            forServerID: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/01-ml.md",
            mastery: 4,
            lastReviewed: "2026-12-25",
            nextReview: "2027-01-10"
        )

        // Complete PATCH #1.
        await gatedTransport.releaseNext()
        let firstReport = await firstFlushTask.value

        XCTAssertEqual(firstReport.attempted, 1)
        XCTAssertEqual(firstReport.succeeded, 1)
        XCTAssertEqual(firstReport.remainingPending, 1, "Newer local edit must remain pending after older PATCH finishes")

        let remaining = try XCTUnwrap(queue.allItems(forServerID: serverID).first)
        XCTAssertEqual(remaining.id, firstQueued.id)
        XCTAssertEqual(remaining.status, .pending)
        XCTAssertEqual(remaining.mastery, 4)
        XCTAssertEqual(remaining.nextReview, "2027-01-10")
        XCTAssertEqual(remaining.revision, 2)
        XCTAssertEqual(remaining.baseVersion, "v2-after-first", "baseVersion must advance to server's newVersion so next flush avoids a guaranteed 409")

        // Cached note must retain the NEWER local mastery/review values while advancing version.
        let cachedAfterFirst = try XCTUnwrap(cache.notes(forServerID: serverID).first)
        XCTAssertEqual(cachedAfterFirst.mastery, 4)
        XCTAssertEqual(cachedAfterFirst.nextReview, "2027-01-10")
        XCTAssertEqual(cachedAfterFirst.version, "v2-after-first")

        // Second flush sends the newer mastery=4 with baseVersion=v2-after-first and drains cleanly.
        let secondTransport = RecordingStudyTransport(outcomes: [
            .succeeded(
                newVersion: "v3-after-second",
                mastery: 4,
                lastReviewed: "2026-12-25",
                nextReview: "2027-01-10"
            ),
        ])
        let secondReport = await queue.flush(for: profile, transport: secondTransport, cache: cache)
        XCTAssertEqual(secondReport.attempted, 1)
        XCTAssertEqual(secondReport.succeeded, 1)
        XCTAssertEqual(secondReport.remainingPending, 0)
        XCTAssertTrue(queue.allItems(forServerID: serverID).isEmpty)

        let secondSent = await secondTransport.recordedUpdates()
        XCTAssertEqual(secondSent.count, 1)
        XCTAssertEqual(secondSent[0].mastery, 4)
        XCTAssertEqual(secondSent[0].nextReview, "2027-01-10")
        XCTAssertEqual(secondSent[0].baseVersion, "v2-after-first")
        XCTAssertEqual(secondSent[0].revision, 2)

        let cachedAfterSecond = try XCTUnwrap(cache.notes(forServerID: serverID).first)
        XCTAssertEqual(cachedAfterSecond.mastery, 4)
        XCTAssertEqual(cachedAfterSecond.version, "v3-after-second")
    }

    func testConflictAndFailurePathsPreserveNewerInFlightEdit() async throws {
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        cache.setEnabled(true)
        let queue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot)
        let profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let serverID = profile.id.uuidString.lowercased()

        _ = try XCTUnwrap(cache.upsert(
            makeSyncRequest(
                path: "curriculum/03-conflict.md",
                title: "Conflict Study",
                markdown: "# Study",
                version: "v1",
                mastery: 1
            ),
            forServerID: serverID
        ))

        // 1. 409 conflict returning for rev 1 while rev 2 arrives in flight must not clobber rev 2.
        _ = try XCTUnwrap(queue.enqueue(
            serverId: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/03-conflict.md",
            noteTitle: "Conflict Study",
            mastery: 2,
            lastReviewed: "2026-12-25",
            nextReview: "2026-12-28",
            baseVersion: "v1"
        ))
        let conflictGate = GatedStudyTransport(outcome: .versionConflict(
            serverVersion: "v-server-9",
            actorLabel: "desktop",
            message: "Modified on desktop"
        ))
        let conflictFlush = Task {
            await queue.flush(for: profile, transport: conflictGate, cache: cache)
        }
        await conflictGate.waitUntilStarted(count: 1)

        _ = try XCTUnwrap(queue.enqueue(
            serverId: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/03-conflict.md",
            noteTitle: "Conflict Study",
            mastery: 4,
            lastReviewed: "2026-12-25",
            nextReview: "2027-01-15",
            baseVersion: "v1"
        ))
        cache.updateLessonMetadata(
            forServerID: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/03-conflict.md",
            mastery: 4,
            lastReviewed: "2026-12-25",
            nextReview: "2027-01-15"
        )
        await conflictGate.releaseNext()
        let rConflict = await conflictFlush.value

        XCTAssertEqual(rConflict.conflicts, 0, "Stale 409 for superseded revision must not park newer edit as conflict")
        let afterStale409 = try XCTUnwrap(queue.allItems(forServerID: serverID).first)
        XCTAssertEqual(afterStale409.status, .pending)
        XCTAssertEqual(afterStale409.mastery, 4)
        XCTAssertEqual(afterStale409.nextReview, "2027-01-15")
        XCTAssertEqual(afterStale409.baseVersion, "v1")
        XCTAssertEqual(afterStale409.revision, 2)
        XCTAssertEqual(cache.notes(forServerID: serverID).first?.mastery, 4)

        // 2. Permanent failure returning for rev 2 while rev 3 arrives in flight must not kill rev 3.
        let permGate = GatedStudyTransport(outcome: .permanentFailure("HTTP 400 old payload"))
        let permFlush = Task {
            await queue.flush(for: profile, transport: permGate, cache: cache)
        }
        await permGate.waitUntilStarted(count: 1)

        _ = try XCTUnwrap(queue.enqueue(
            serverId: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/03-conflict.md",
            noteTitle: "Conflict Study",
            mastery: 3,
            lastReviewed: "2026-12-25",
            nextReview: "2027-01-05",
            baseVersion: "v1"
        ))
        await permGate.releaseNext()
        let rPerm = await permFlush.value

        XCTAssertEqual(rPerm.permanentFailures, 0)
        let afterStalePerm = try XCTUnwrap(queue.allItems(forServerID: serverID).first)
        XCTAssertEqual(afterStalePerm.status, .pending)
        XCTAssertEqual(afterStalePerm.mastery, 3)
        XCTAssertEqual(afterStalePerm.attemptCount, 0)
        XCTAssertNil(afterStalePerm.lastError)
        XCTAssertEqual(afterStalePerm.revision, 3)

        // 3. Retryable failure returning for rev 3 while rev 4 arrives in flight must not increment attempts.
        let retryGate = GatedStudyTransport(outcome: .retryableFailure("HTTP 503"))
        let retryFlush = Task {
            await queue.flush(for: profile, transport: retryGate, cache: cache)
        }
        await retryGate.waitUntilStarted(count: 1)

        _ = try XCTUnwrap(queue.enqueue(
            serverId: serverID,
            hostId: "dev01",
            vaultId: "vault-1",
            path: "curriculum/03-conflict.md",
            noteTitle: "Conflict Study",
            mastery: 4,
            lastReviewed: "2026-12-25",
            nextReview: "2027-01-20",
            baseVersion: "v1"
        ))
        await retryGate.releaseNext()
        let rRetry = await retryFlush.value

        XCTAssertEqual(rRetry.retryableFailures, 0)
        let afterStaleRetry = try XCTUnwrap(queue.allItems(forServerID: serverID).first)
        XCTAssertEqual(afterStaleRetry.status, .pending)
        XCTAssertEqual(afterStaleRetry.mastery, 4)
        XCTAssertEqual(afterStaleRetry.attemptCount, 0)
        XCTAssertNil(afterStaleRetry.lastError)
        XCTAssertEqual(afterStaleRetry.revision, 4)

        // 4. Subsequent flush on rev 4 with no newer tap parks in `.conflict` showing latest mastery=4.
        let final409 = await queue.flush(
            for: profile,
            transport: FakeStudyTransport(outcome: .versionConflict(
                serverVersion: "v-server-9",
                actorLabel: "desktop",
                message: "Modified on desktop"
            )),
            cache: cache
        )
        XCTAssertEqual(final409.conflicts, 1)
        let parked = try XCTUnwrap(queue.allItems(forServerID: serverID).first)
        XCTAssertEqual(parked.status, .conflict)
        XCTAssertEqual(parked.mastery, 4)
        XCTAssertEqual(parked.nextReview, "2027-01-20")
        XCTAssertEqual(parked.conflictServerVersion, "v-server-9")
    }

    func testSingleFlightPreventsConcurrentFlushDoubleSend() async throws {
        let queue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot)
        let profileA = try ServerProfile(name: "Hub A", urlString: "https://hub-a.example.com", kind: .hub)
        let profileB = try ServerProfile(name: "Hub B", urlString: "https://hub-b.example.com", kind: .hub)
        let serverA = profileA.id.uuidString.lowercased()
        let serverB = profileB.id.uuidString.lowercased()

        _ = try XCTUnwrap(queue.enqueue(
            serverId: serverA,
            vaultId: "vault-1",
            path: "a.md",
            noteTitle: "Note A",
            mastery: 3,
            baseVersion: "v1"
        ))
        _ = try XCTUnwrap(queue.enqueue(
            serverId: serverB,
            vaultId: "vault-1",
            path: "b.md",
            noteTitle: "Note B",
            mastery: 2,
            baseVersion: "v1"
        ))

        let gatedA = GatedStudyTransport(outcome: .succeeded(
            newVersion: "v2",
            mastery: 3,
            lastReviewed: nil,
            nextReview: nil
        ))
        let flushA1 = Task {
            await queue.flush(for: profileA, transport: gatedA)
        }
        await gatedA.waitUntilStarted(count: 1)

        // Concurrent second flush for the SAME server returns immediately without double-sending.
        let reportA2 = await queue.flush(for: profileA, transport: gatedA)
        XCTAssertEqual(reportA2.attempted, 0)
        XCTAssertEqual(reportA2.succeeded, 0)
        XCTAssertEqual(reportA2.remainingPending, 1)
        let callsDuringFlight = await gatedA.startedCount()
        XCTAssertEqual(callsDuringFlight, 1, "Single-flight must prevent double-sending the same server's items")

        // Meanwhile a flush for a DIFFERENT server proceeds independently.
        let reportB = await queue.flush(
            for: profileB,
            transport: FakeStudyTransport(outcome: .succeeded(newVersion: "v2b", mastery: 2, lastReviewed: nil, nextReview: nil))
        )
        XCTAssertEqual(reportB.attempted, 1)
        XCTAssertEqual(reportB.succeeded, 1)
        XCTAssertTrue(queue.allItems(forServerID: serverB).isEmpty)

        // Release first flush for server A.
        await gatedA.releaseNext()
        let reportA1 = await flushA1.value
        XCTAssertEqual(reportA1.attempted, 1)
        XCTAssertEqual(reportA1.succeeded, 1)
        XCTAssertEqual(reportA1.remainingPending, 0)
        let finalCalls = await gatedA.startedCount()
        XCTAssertEqual(finalCalls, 1)
        XCTAssertTrue(queue.allItems(forServerID: serverA).isEmpty)
    }

    func testLegacyPersistedQueueWithoutRevisionDecodesSafelyAndWipeDuringFlightDoesNotResurrect() async throws {
        let cache = OfflineNotesCache(rootDirectoryURL: tempRoot, defaults: defaults)
        cache.setEnabled(true)
        let queue = OfflineStudySyncQueue(rootDirectoryURL: tempRoot)
        let profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
        let serverID = profile.id.uuidString.lowercased()

        // Write legacy JSON missing the `revision` field.
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        let itemID = UUID()
        let legacyJSON = """
        {
          "version": 1,
          "items": [
            {
              "id": "\(itemID.uuidString)",
              "serverId": "\(serverID)",
              "vaultId": "vault-1",
              "path": "legacy.md",
              "noteTitle": "Legacy Lesson",
              "mastery": 2,
              "baseVersion": "v0",
              "status": "pending",
              "attemptCount": 0,
              "createdAt": 1735120800,
              "updatedAt": 1735120800
            }
          ]
        }
        """
        try Data(legacyJSON.utf8).write(to: queue.queueFileURL)

        let decoded = queue.allItems(forServerID: serverID)
        XCTAssertEqual(decoded.count, 1)
        XCTAssertEqual(decoded[0].id, itemID)
        XCTAssertEqual(decoded[0].revision, 1, "Legacy entries without revision must default cleanly to 1")

        // Wiping the server (logout / toggle-off) while a flush is in flight must not resurrect the item or cache.
        let gate = GatedStudyTransport(outcome: .succeeded(newVersion: "v1", mastery: 2, lastReviewed: nil, nextReview: nil))
        let flushTask = Task {
            await queue.flush(for: profile, transport: gate, cache: cache)
        }
        await gate.waitUntilStarted(count: 1)

        queue.wipeServer(serverID: serverID)
        cache.wipeServer(serverID: serverID)
        await gate.releaseNext()
        let report = await flushTask.value

        XCTAssertEqual(report.succeeded, 0)
        XCTAssertTrue(queue.allItems(forServerID: serverID).isEmpty)
        XCTAssertTrue(cache.notes(forServerID: serverID).isEmpty)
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

private actor RecordingStudyTransport: StudyMasteryTransport {
    private var outcomes: [StudyMasterySyncOutcome]
    private var sent: [QueuedMasteryUpdate] = []

    init(outcomes: [StudyMasterySyncOutcome]) {
        self.outcomes = outcomes
    }

    func sync(update: QueuedMasteryUpdate, profile: ServerProfile) async -> StudyMasterySyncOutcome {
        sent.append(update)
        if !outcomes.isEmpty {
            return outcomes.removeFirst()
        }
        return .permanentFailure("No stubbed outcome")
    }

    func recordedUpdates() -> [QueuedMasteryUpdate] {
        sent
    }
}

private actor GatedStudyTransport: StudyMasteryTransport {
    private let outcome: StudyMasterySyncOutcome
    private var started = 0
    private var startWaiters: [(target: Int, continuation: CheckedContinuation<Void, Never>)] = []
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []
    private var pendingReleases = 0

    init(outcome: StudyMasterySyncOutcome) {
        self.outcome = outcome
    }

    func sync(update: QueuedMasteryUpdate, profile: ServerProfile) async -> StudyMasterySyncOutcome {
        started += 1
        var remaining: [(target: Int, continuation: CheckedContinuation<Void, Never>)] = []
        for waiter in startWaiters {
            if started >= waiter.target {
                waiter.continuation.resume()
            } else {
                remaining.append(waiter)
            }
        }
        startWaiters = remaining

        if pendingReleases > 0 {
            pendingReleases -= 1
        } else {
            await withCheckedContinuation { continuation in
                releaseWaiters.append(continuation)
            }
        }
        return outcome
    }

    func waitUntilStarted(count: Int) async {
        if started >= count { return }
        await withCheckedContinuation { continuation in
            startWaiters.append((target: count, continuation: continuation))
        }
    }

    func releaseNext() {
        if !releaseWaiters.isEmpty {
            let next = releaseWaiters.removeFirst()
            next.resume()
        } else {
            pendingReleases += 1
        }
    }

    func startedCount() -> Int {
        started
    }
}
