import XCTest
@testable import PocketAgentCore

private final class FakeCaptureTransport: CaptureTransport, @unchecked Sendable {
    typealias Handler = @Sendable (QueuedCaptureItem, ServerProfile) -> CaptureDeliveryResult
    private let lock = NSLock()
    private var handler: Handler
    private var deliveredIDs: [UUID] = []

    init(handler: @escaping Handler) {
        self.handler = handler
    }

    func setHandler(_ handler: @escaping Handler) {
        lock.lock()
        defer { lock.unlock() }
        self.handler = handler
    }

    func snapshotDeliveredIDs() -> [UUID] {
        lock.lock()
        defer { lock.unlock() }
        return deliveredIDs
    }

    private func recordAndGetHandler(for id: UUID) -> Handler {
        lock.lock()
        defer { lock.unlock() }
        deliveredIDs.append(id)
        return handler
    }

    func deliver(
        item: QueuedCaptureItem,
        profile: ServerProfile,
        store: OfflineCaptureQueueStore
    ) async -> CaptureDeliveryResult {
        let fn = recordAndGetHandler(for: item.id)
        return fn(item, profile)
    }
}

final class OfflineCaptureQueueTests: XCTestCase {
    private var tempRoot: URL!
    private var profile: ServerProfile!
    private let t0 = Date(timeIntervalSince1970: 1_750_000_000)

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentCoreTests-Queue-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempRoot)
    }

    func testEnqueueDedupAndDistinctDestinations() throws {
        let store = OfflineCaptureQueueStore(paths: AppGroupPaths(rootURL: tempRoot))

        let clip1 = CaptureDraft(
            profileID: profile.id,
            hostID: "mac01",
            vaultID: "v1",
            destination: .notesClip,
            urlString: "https://EXAMPLE.COM/post/#section",
            text: "why"
        )
        let clip2Same = CaptureDraft(
            profileID: profile.id,
            hostID: "mac01",
            vaultID: "v1",
            destination: .notesClip,
            urlString: "https://example.com:443/post",
            text: "why"
        )
        let clip3DiffVault = CaptureDraft(
            profileID: profile.id,
            hostID: "mac01",
            vaultID: "v2",
            destination: .notesClip,
            urlString: "https://example.com/post",
            text: "why"
        )

        guard case .enqueued(let first) = store.enqueue(clip1, now: t0) else {
            return XCTFail("Expected first clip to enqueue")
        }
        guard case .deduplicated(let dup) = store.enqueue(clip2Same, now: t0.addingTimeInterval(5)) else {
            return XCTFail("Expected canonical-equivalent clip to deduplicate")
        }
        XCTAssertEqual(first.id, dup.id)

        guard case .enqueued = store.enqueue(clip3DiffVault, now: t0.addingTimeInterval(10)) else {
            return XCTFail("Different vault must not deduplicate")
        }
        XCTAssertEqual(store.pendingCount(), 2)

        // Validation rejections
        let missingVault = CaptureDraft(profileID: profile.id, destination: .dailyNote, text: "hi")
        XCTAssertEqual(store.enqueue(missingVault, now: t0), .rejected(.missingVaultForNotes))

        let missingURL = CaptureDraft(profileID: profile.id, vaultID: "v1", destination: .notesClip, text: "hi")
        XCTAssertEqual(store.enqueue(missingURL, now: t0), .rejected(.missingURLForClip))
    }

    func testAttachmentPersistenceCleanupAndOrphanPruning() throws {
        let paths = AppGroupPaths(rootURL: tempRoot)
        let store = OfflineCaptureQueueStore(paths: paths)
        let bytes = Data("hello-pdf".utf8)
        let draft = CaptureDraft(
            profileID: profile.id,
            vaultID: "v1",
            destination: .inboxNote,
            text: "See attached",
            title: "Doc",
            attachments: [CaptureAttachmentPayload(fileName: "doc.pdf", mimeType: "application/pdf", data: bytes)]
        )

        guard case .enqueued(let item) = store.enqueue(draft, now: t0) else {
            return XCTFail("Expected enqueue")
        }
        let att = try XCTUnwrap(item.attachments.first)
        let fileURL = store.attachmentURL(for: att)
        XCTAssertEqual(try Data(contentsOf: fileURL), bytes)

        // Drop an orphan file: inside grace period it is KEPT; after grace period it is pruned
        let orphanURL = paths.captureAttachmentsDirectoryURL.appendingPathComponent("orphan.bin")
        try Data("x".utf8).write(to: orphanURL)
        XCTAssertEqual(store.pruneOrphanedAttachmentFiles(now: t0, gracePeriodSeconds: 300), 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: orphanURL.path))
        let staleDate = Date().addingTimeInterval(600)
        XCTAssertEqual(store.pruneOrphanedAttachmentFiles(now: staleDate, gracePeriodSeconds: 300), 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphanURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path))

        // Succeeding deletes the staged attachment immediately
        store.markSucceeded(id: item.id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
        XCTAssertEqual(store.pendingCount(), 0)
    }

    func testFlushFIFOBackoffMaxAttemptsAndNeedsAuth() async throws {
        let policy = CaptureRetryPolicy(maxAttempts: 2, baseDelaySeconds: 10, maxDelaySeconds: 60)
        let store = OfflineCaptureQueueStore(paths: AppGroupPaths(rootURL: tempRoot), policy: policy)

        let d1 = CaptureDraft(profileID: profile.id, destination: .pocketAgent, text: "first")
        let d2 = CaptureDraft(profileID: profile.id, destination: .pocketAgent, text: "second")
        guard case .enqueued(let i1) = store.enqueue(d1, now: t0),
              case .enqueued(let i2) = store.enqueue(d2, now: t0.addingTimeInterval(1)) else {
            return XCTFail("Expected enqueue")
        }

        // First flush: i1 hits retryable error -> backoff 10s; i2 succeeds
        let transport = FakeCaptureTransport { item, _ in
            item.id == i1.id ? .retryable("offline") : .succeeded
        }
        let flusher = CaptureQueueFlusher(store: store, transport: transport)
        let r1 = await flusher.flush(for: profile, now: t0.addingTimeInterval(2))
        XCTAssertEqual(transport.snapshotDeliveredIDs(), [i1.id, i2.id])
        XCTAssertEqual(r1, CaptureFlushReport(attempted: 2, succeeded: 1, deduplicated: 0, retryScheduled: 1, permanentFailed: 0, pausedForAuth: false, remainingPending: 1))

        // Not due yet at t0 + 11 (backoff ends at t0 + 12)
        XCTAssertTrue(store.dueItems(at: t0.addingTimeInterval(11)).isEmpty)
        XCTAssertEqual(store.dueItems(at: t0.addingTimeInterval(12)).map(\.id), [i1.id])

        // Needs auth pauses without burning an attempt
        transport.setHandler { _, _ in .needsAuth() }
        let rAuth = await flusher.flush(for: profile, now: t0.addingTimeInterval(12))
        XCTAssertTrue(rAuth.pausedForAuth)
        XCTAssertEqual(store.allItems().first?.attemptCount, 1)
        XCTAssertEqual(store.allItems().first?.status, .pending)

        // Second retryable failure reaches maxAttempts (2) -> failedPermanent
        transport.setHandler { _, _ in .retryable("still down") }
        let r2 = await flusher.flush(for: profile, now: t0.addingTimeInterval(13))
        XCTAssertEqual(r2.permanentFailed, 1)
        XCTAssertEqual(r2.remainingPending, 0)
        XCTAssertEqual(store.allItems().first?.status, .failedPermanent)

        // Immediate retry resets attempts
        _ = store.resetForImmediateRetry(id: i1.id, now: t0.addingTimeInterval(20))
        transport.setHandler { _, _ in .deduplicated }
        let r3 = await flusher.flush(for: profile, now: t0.addingTimeInterval(20))
        XCTAssertEqual(r3.deduplicated, 1)
        XCTAssertTrue(store.allItems().isEmpty)
    }

    func testRecoverInterruptedUploadsCapacityLimitsAndProfileDelete() throws {
        let store = OfflineCaptureQueueStore(
            paths: AppGroupPaths(rootURL: tempRoot),
            maxQueuedItems: 2,
            maxTotalAttachmentBytes: 2048
        )
        let d1 = CaptureDraft(profileID: profile.id, destination: .pocketAgent, text: "one")
        let d2 = CaptureDraft(profileID: profile.id, destination: .pocketAgent, text: "two")
        let d3 = CaptureDraft(profileID: profile.id, destination: .pocketAgent, text: "three")

        guard case .enqueued(let i1) = store.enqueue(d1, now: t0) else { return XCTFail() }
        guard case .enqueued = store.enqueue(d2, now: t0) else { return XCTFail() }
        XCTAssertEqual(store.enqueue(d3, now: t0), .rejected(.queueFull(maxItems: 2)))

        _ = store.markUploading(id: i1.id, now: t0)
        XCTAssertEqual(store.recoverInterruptedUploads(now: t0.addingTimeInterval(5)), 1)
        XCTAssertEqual(store.allItems().first(where: { $0.id == i1.id })?.status, .pending)

        store.removeAll(forProfileID: profile.id)
        XCTAssertTrue(store.allItems().isEmpty)

        // Storage quota check
        let big = CaptureDraft(
            profileID: profile.id,
            destination: .pocketAgent,
            text: "big",
            attachments: [CaptureAttachmentPayload(fileName: "a.bin", mimeType: "application/octet-stream", data: Data(count: 2049))]
        )
        XCTAssertEqual(store.enqueue(big, now: t0), .rejected(.storageQuotaExceeded(maxBytes: 2048)))
    }

    func testCaptureRequestBuilderStandaloneAndHubPaths() throws {
        let clip = try XCTUnwrap(CaptureRequestBuilder.clipURLRequest(
            baseURLString: "https://hub.example.com/",
            hostID: "mac01",
            vaultID: "v1",
            urlString: "https://example.com",
            note: "read",
            cookieHeader: "pocketagent_hub_sid=xyz"
        ))
        XCTAssertEqual(clip.url?.absoluteString, "https://hub.example.com/h/mac01/api/notes/vaults/v1/clip")
        XCTAssertFalse(clip.httpShouldHandleCookies)
        XCTAssertEqual(clip.value(forHTTPHeaderField: "Cookie"), "pocketagent_hub_sid=xyz")
        XCTAssertNil(clip.value(forHTTPHeaderField: "Origin"))

        let cap = try XCTUnwrap(CaptureRequestBuilder.noteCaptureRequest(
            baseURLString: "http://192.168.1.5:8787",
            hostID: nil,
            vaultID: "v2",
            target: "daily",
            captureID: "ios-12345678",
            text: "hello",
            title: nil,
            attachmentIDs: ["att_abcdefghijklmnop"],
            timeZone: TimeZone(identifier: "UTC")!,
            cookieHeader: "pocketagent_sid=abc"
        ))
        XCTAssertEqual(cap.url?.absoluteString, "http://192.168.1.5:8787/api/notes/vaults/v2/capture")
        let bodyJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(cap.httpBody)) as? [String: Any])
        XCTAssertEqual(bodyJSON["target"] as? String, "daily")
        XCTAssertEqual(bodyJSON["captureId"] as? String, "ios-12345678")
        XCTAssertEqual(bodyJSON["attachmentIds"] as? [String], ["att_abcdefghijklmnop"])
    }

    func testConnectivityFailuresDoNotCountTowardRetryCap() async throws {
        XCTAssertTrue(URLSessionCaptureTransport.isConnectivityError(NSError(domain: NSURLErrorDomain, code: NSURLErrorNotConnectedToInternet)))
        XCTAssertTrue(URLSessionCaptureTransport.isConnectivityError(NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut)))
        XCTAssertTrue(URLSessionCaptureTransport.isConnectivityError(NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotConnectToHost)))
        XCTAssertFalse(URLSessionCaptureTransport.isConnectivityError(NSError(domain: NSURLErrorDomain, code: NSURLErrorServerCertificateUntrusted)))
        XCTAssertFalse(URLSessionCaptureTransport.isConnectivityError(NSError(domain: "Other", code: 1)))

        let policy = CaptureRetryPolicy(maxAttempts: 2, baseDelaySeconds: 5, maxDelaySeconds: 20)
        let store = OfflineCaptureQueueStore(paths: AppGroupPaths(rootURL: tempRoot), policy: policy)
        let d1 = CaptureDraft(profileID: profile.id, destination: .pocketAgent, text: "flight note")
        let d2 = CaptureDraft(profileID: profile.id, destination: .pocketAgent, text: "second note")
        guard case .enqueued(let i1) = store.enqueue(d1, now: t0),
              case .enqueued = store.enqueue(d2, now: t0.addingTimeInterval(1)) else {
            return XCTFail("Expected enqueue")
        }

        let transport = FakeCaptureTransport { _, _ in
            .connectivityFailure("The Internet connection appears to be offline.")
        }
        let flusher = CaptureQueueFlusher(store: store, transport: transport)

        var clock = t0.addingTimeInterval(2)
        for step in 1...10 {
            let report = await flusher.flush(for: profile, now: clock)
            XCTAssertTrue(report.pausedForOffline, "step \(step)")
            XCTAssertEqual(report.attempted, 1, "Should stop flush early while offline")
            XCTAssertEqual(report.permanentFailed, 0, "Offline must never permanently fail (step \(step))")
            XCTAssertEqual(report.remainingPending, 2)
            let updated = try XCTUnwrap(store.allItems().first(where: { $0.id == i1.id }))
            XCTAssertEqual(updated.attemptCount, 0)
            XCTAssertEqual(updated.connectivityFailureCount, step)
            XCTAssertEqual(updated.status, .failedRetryable)
            clock = (updated.nextRetryAt ?? clock).addingTimeInterval(1)
        }

        // Once server-side retryable errors happen, attemptCount increments and caps at maxAttempts (2)
        transport.setHandler { _, _ in .retryable("HTTP 503") }
        let r1 = await flusher.flush(for: profile, now: clock)
        XCTAssertFalse(r1.pausedForOffline)
        XCTAssertEqual(store.allItems().first(where: { $0.id == i1.id })?.attemptCount, 1)
        XCTAssertEqual(store.allItems().first(where: { $0.id == i1.id })?.connectivityFailureCount, 0)
        clock = clock.addingTimeInterval(100)
        let r2 = await flusher.flush(for: profile, now: clock)
        XCTAssertEqual(r2.permanentFailed, 2)
        XCTAssertEqual(store.allItems().first(where: { $0.id == i1.id })?.status, .failedPermanent)
    }

    func testPreservesCaptureIDChatIDAndAttachmentIDsAcrossRetries() async throws {
        let store = OfflineCaptureQueueStore(
            paths: AppGroupPaths(rootURL: tempRoot),
            policy: CaptureRetryPolicy(maxAttempts: 5, baseDelaySeconds: 1, maxDelaySeconds: 5)
        )
        let customUUID = UUID()
        let customCaptureID = "ios-custom-keep-me"
        let draft = CaptureDraft(
            id: customUUID,
            captureID: customCaptureID,
            profileID: profile.id,
            destination: .pocketAgent,
            text: "analyze PDF",
            attachments: [
                CaptureAttachmentPayload(
                    fileName: "a.pdf",
                    mimeType: "application/pdf",
                    data: Data("pdf".utf8),
                    uploadedAttachmentID: "att_from_share_ext_123456"
                ),
            ]
        )
        guard case .enqueued(let item) = store.enqueue(draft, now: t0) else {
            return XCTFail("Expected enqueue")
        }
        XCTAssertEqual(item.id, customUUID)
        XCTAssertEqual(item.captureID, customCaptureID)
        XCTAssertEqual(item.attachments.first?.uploadedAttachmentID, "att_from_share_ext_123456")

        // Enqueueing a second draft with the same captureID deduplicates cleanly
        let dupDraft = CaptureDraft(
            captureID: customCaptureID,
            profileID: profile.id,
            destination: .pocketAgent,
            text: "slightly different text"
        )
        guard case .deduplicated(let dup) = store.enqueue(dupDraft, now: t0.addingTimeInterval(1)) else {
            return XCTFail("Same captureID should deduplicate")
        }
        XCTAssertEqual(dup.id, customUUID)

        // First flush records newly created plannerChatID on connectivity failure
        let transport = FakeCaptureTransport { claimed, _ in
            XCTAssertEqual(claimed.captureID, customCaptureID)
            XCTAssertEqual(claimed.attachments.first?.uploadedAttachmentID, "att_from_share_ext_123456")
            return .connectivityFailure(
                "timed out after creating chat",
                progress: CaptureDeliveryProgress(
                    uploadedAttachmentIDs: [0: "att_from_share_ext_123456"],
                    resolvedPlannerChatID: "chat_created_once"
                )
            )
        }
        let flusher = CaptureQueueFlusher(store: store, transport: transport)
        _ = await flusher.flush(for: profile, now: t0.addingTimeInterval(2))
        let afterFail = try XCTUnwrap(store.allItems().first)
        XCTAssertEqual(afterFail.plannerChatID, "chat_created_once")
        XCTAssertEqual(afterFail.captureID, customCaptureID)
        XCTAssertEqual(afterFail.attachments.first?.uploadedAttachmentID, "att_from_share_ext_123456")

        // Next flush sees the persisted chat ID and can clear expired attachment IDs on request
        transport.setHandler { claimed, _ in
            XCTAssertEqual(claimed.plannerChatID, "chat_created_once")
            return .retryable(
                "attachment expired",
                progress: CaptureDeliveryProgress(
                    resolvedPlannerChatID: "chat_created_once",
                    clearStagedAttachmentIDs: true
                )
            )
        }
        _ = await flusher.flush(for: profile, now: t0.addingTimeInterval(10))
        let afterReset = try XCTUnwrap(store.allItems().first)
        XCTAssertEqual(afterReset.plannerChatID, "chat_created_once")
        XCTAssertNil(afterReset.attachments.first?.uploadedAttachmentID)
    }

    func testCorruptIndexIsQuarantinedAndPreservesAttachments() throws {
        let paths = AppGroupPaths(rootURL: tempRoot)
        try paths.ensureDirectoriesExist()
        let store = OfflineCaptureQueueStore(paths: paths)
        let attFile = paths.captureAttachmentsDirectoryURL.appendingPathComponent("keep-me.pdf")
        try Data("important".utf8).write(to: attFile)
        try Data("{not valid json!!!".utf8).write(to: paths.captureQueueIndexURL)

        // Enqueue rejects with corruptIndex and quarantines the broken file instead of wiping it
        let draft = CaptureDraft(profileID: profile.id, destination: .pocketAgent, text: "new")
        let res = store.enqueue(draft, now: t0)
        guard case .rejected(.corruptIndex(let quarantinedName)) = res else {
            return XCTFail("Expected corruptIndex rejection, got \(res)")
        }
        XCTAssertNotNil(quarantinedName)
        XCTAssertFalse(FileManager.default.fileExists(atPath: paths.captureQueueIndexURL.path))
        XCTAssertEqual(store.quarantinedIndexFiles().count, 1)

        // Corrupt index must also never cause prune to delete staged attachments
        try Data("corrupt-again".utf8).write(to: paths.captureQueueIndexURL)
        XCTAssertEqual(store.pruneOrphanedAttachmentFiles(now: Date().addingTimeInterval(9999), gracePeriodSeconds: 0), 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: attFile.path))
        XCTAssertThrowsError(try {
            try Data("corrupt-3".utf8).write(to: paths.captureQueueIndexURL)
            _ = try store.loadAllItems()
        }())
    }

    func testTwoStoreInstancesInterleaveSafelyUnderFileLock() async throws {
        let paths = AppGroupPaths(rootURL: tempRoot)
        let appStore = OfflineCaptureQueueStore(paths: paths)
        let extStore = OfflineCaptureQueueStore(paths: paths)
        let profileID = profile.id
        let baseTime = t0

        // Concurrently enqueue 20 distinct items from two separate store instances (simulating app + extension)
        await withTaskGroup(of: Void.self) { group in
            for idx in 0..<10 {
                group.addTask {
                    let d = CaptureDraft(profileID: profileID, destination: .pocketAgent, text: "app-\(idx)")
                    _ = appStore.enqueue(d, now: baseTime.addingTimeInterval(Double(idx)))
                }
                group.addTask {
                    let d = CaptureDraft(profileID: profileID, destination: .pocketAgent, text: "ext-\(idx)")
                    _ = extStore.enqueue(d, now: baseTime.addingTimeInterval(Double(idx)))
                }
            }
        }
        XCTAssertEqual(try appStore.loadAllItems().count, 20)
        XCTAssertEqual(try extStore.loadAllItems().count, 20)

        // Concurrently claiming the same item via markUploading succeeds for exactly one instance
        let targetID = try XCTUnwrap(appStore.allItems().first?.id)
        async let claimA = Task.detached { appStore.markUploading(id: targetID, now: baseTime.addingTimeInterval(30)) }.value
        async let claimB = Task.detached { extStore.markUploading(id: targetID, now: baseTime.addingTimeInterval(30)) }.value
        let (resA, resB) = await (claimA, claimB)
        XCTAssertEqual([resA != nil, resB != nil].filter { $0 }.count, 1)

        // Active upload is NOT stolen by a sibling flush before staleUploadSeconds
        let transport = FakeCaptureTransport { _, _ in .succeeded }
        let siblingFlusher = CaptureQueueFlusher(store: extStore, transport: transport)
        let report = await siblingFlusher.flush(for: profile, now: baseTime.addingTimeInterval(40), staleUploadSeconds: 180)
        XCTAssertEqual(report.succeeded, 19)
        XCTAssertFalse(transport.snapshotDeliveredIDs().contains(targetID))
        XCTAssertEqual(appStore.allItems().map(\.id), [targetID])
    }
}
