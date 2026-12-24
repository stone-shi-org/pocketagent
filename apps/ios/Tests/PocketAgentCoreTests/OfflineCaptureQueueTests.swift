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

        // Drop an orphan file and verify pruning leaves live attachment intact
        let orphanURL = paths.captureAttachmentsDirectoryURL.appendingPathComponent("orphan.bin")
        try Data("x".utf8).write(to: orphanURL)
        XCTAssertEqual(store.pruneOrphanedAttachmentFiles(), 1)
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
        transport.setHandler { _, _ in .needsAuth }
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
}
