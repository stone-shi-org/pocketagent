import XCTest
@testable import PocketAgentCore

private struct FakeMeetingTranscoder: MeetingAudioTranscoder {
    let handler: @Sendable (URL) async throws -> (pcmData: Data, durationMs: Int)

    func decodeToPCM16Mono16kHz(fileURL: URL) async throws -> (pcmData: Data, durationMs: Int) {
        try await handler(fileURL)
    }
}

private struct FakeMeetingHTTPTransport: HeadlessHTTPTransport {
    typealias DataHandler = @Sendable (URLRequest, OriginGuard) async throws -> (Data, HTTPURLResponse)
    typealias SSEHandler = @Sendable (URLRequest, OriginGuard, Int, @Sendable (String) -> Bool) async throws -> HTTPURLResponse

    let dataHandler: DataHandler
    let sseHandler: SSEHandler?

    init(
        dataHandler: @escaping DataHandler,
        sseHandler: SSEHandler? = nil
    ) {
        self.dataHandler = dataHandler
        self.sseHandler = sseHandler
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        try await dataHandler(request, originGuard)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        if let sseHandler {
            return try await sseHandler(request, originGuard, maxBytes, onLine)
        }
        return HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
    }
}

private struct StaticMeetingCookieProvider: SessionCookieProvider {
    let header: String?
    func cookieHeader(for url: URL) async -> String? { header }
}

private final class RecordedMeetingRequests: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [URLRequest] = []

    func append(_ req: URLRequest) {
        lock.lock()
        items.append(req)
        lock.unlock()
    }

    var all: [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }
}

private final class LockedCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0

    func next() -> Int {
        lock.lock()
        defer { lock.unlock() }
        value += 1
        return value
    }

    var current: Int {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

final class MeetingRecorderStoreTests: XCTestCase {
    private var tempRoot: URL!
    private var stagingDir: URL!
    private var standaloneProfile: ServerProfile!
    private var hubProfile: ServerProfile!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentCoreTests-MeetingRecorder-\(UUID().uuidString)", isDirectory: true)
        stagingDir = tempRoot.appendingPathComponent("meeting-staging", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        standaloneProfile = try ServerProfile(
            name: "Workbox",
            urlString: "https://workbox.example.com",
            kind: .standalone
        )
        hubProfile = try ServerProfile(
            name: "Home Hub",
            urlString: "https://hub.example.com",
            kind: .hub
        )
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempRoot)
    }

    private static func httpResponse(url: URL, status: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
    }

    // MARK: - 1. Chunk Rollover & Sequential Offsets

    func testChunkRolloverCreatesSequentialSegmentsAndPersistsManifestAtomically() throws {
        let store = MeetingRecorderStore(
            stagingDirectoryURL: stagingDir,
            chunkDurationSeconds: 300,
            maxTotalDurationSeconds: 7200,
            maxTotalDiskBytes: 64 * 1024 * 1024
        )
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "vault-1",
            vaultName: "Engineering",
            title: "Architecture Sync",
            destination: .inboxNote,
            isLocked: false,
            now: t0
        )
        XCTAssertEqual(begun.chunk.index, 0)
        XCTAssertEqual(begun.chunk.startOffsetSeconds, 0)
        XCTAssertEqual(begun.chunk.fileName, "chunk-0000.m4a")
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.manifestFileURL.path))

        // Write simulated M4A audio for chunk 0 and roll over at 5 minutes.
        let fakeChunk0 = Data(repeating: 0xA1, count: 4096)
        try fakeChunk0.write(to: begun.fileURL)

        let roll1 = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(300)
        )
        guard case .continued(let chunk1, let chunk1URL) = roll1 else {
            return XCTFail("Expected rollover 1 to continue")
        }
        XCTAssertEqual(chunk1.index, 1)
        XCTAssertEqual(chunk1.startOffsetSeconds, 300, accuracy: 0.01)
        XCTAssertEqual(chunk1.fileName, "chunk-0001.m4a")
        XCTAssertNotEqual(begun.chunk.idempotencyKey, chunk1.idempotencyKey)

        // Write chunk 1 and roll over to chunk 2.
        let fakeChunk1 = Data(repeating: 0xB2, count: 5120)
        try fakeChunk1.write(to: chunk1URL)

        let roll2 = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: chunk1.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(600)
        )
        guard case .continued(let chunk2, let chunk2URL) = roll2 else {
            return XCTFail("Expected rollover 2 to continue")
        }
        XCTAssertEqual(chunk2.index, 2)
        XCTAssertEqual(chunk2.startOffsetSeconds, 600, accuracy: 0.01)

        // Write final 45-second chunk 2 and stop cleanly.
        let fakeChunk2 = Data(repeating: 0xC3, count: 1024)
        try fakeChunk2.write(to: chunk2URL)

        let stopped = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk2.id,
            elapsedChunkSeconds: 45,
            now: t0.addingTimeInterval(645)
        )
        XCTAssertNotNil(stopped)
        XCTAssertEqual(stopped?.state, .pendingUpload)
        XCTAssertEqual(stopped?.chunks.count, 3)
        XCTAssertEqual(stopped?.totalDurationSeconds ?? 0, 645, accuracy: 0.01)
        XCTAssertEqual(stopped?.totalByteCount, Int64(4096 + 5120 + 1024))
    }

    // MARK: - 2. Crash-Recovery Manifest Reload

    func testCrashRecoveryManifestReloadPreservesCompletedAndNonEmptyInFlightSegments() throws {
        let store1 = MeetingRecorderStore(
            stagingDirectoryURL: stagingDir,
            chunkDurationSeconds: 300
        )
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store1.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Lecture 04",
            destination: .knowledgeRaw,
            isLocked: false,
            now: t0
        )
        try Data(repeating: 0x11, count: 2048).write(to: begun.fileURL)

        let roll = try store1.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(300)
        )
        guard case .continued(_, let chunk1URL) = roll else {
            return XCTFail("Expected chunk 1")
        }
        // Simulate partial write to chunk 1 right before OS kill / battery drop (without calling stopSession).
        try Data(repeating: 0x22, count: 8000).write(to: chunk1URL)

        // Also place an orphaned directory to confirm recovery sweeps stale orphans.
        let orphanDir = stagingDir.appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
        try FileManager.default.createDirectory(at: orphanDir, withIntermediateDirectories: true)
        try Data("orphan".utf8).write(to: orphanDir.appendingPathComponent("junk.m4a"))

        // Simulate fresh process launch: construct a brand-new store pointing at the same directory.
        let relaunchedStore = MeetingRecorderStore(
            stagingDirectoryURL: stagingDir,
            chunkDurationSeconds: 300
        )

        let recovered = relaunchedStore.session(id: begun.session.id)
        XCTAssertNotNil(recovered)
        XCTAssertEqual(recovered?.state, .pendingUpload)
        XCTAssertEqual(recovered?.chunks.count, 2)
        XCTAssertEqual(recovered?.chunks[0].status, .staged)
        XCTAssertEqual(recovered?.chunks[0].byteCount, 2048)
        XCTAssertEqual(recovered?.chunks[1].status, .staged)
        XCTAssertEqual(recovered?.chunks[1].byteCount, 8000)
        XCTAssertGreaterThan(recovered?.chunks[1].durationSeconds ?? 0, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphanDir.path))
        XCTAssertNil(relaunchedStore.activeSession())

        // Also test crash when active chunk was 0 bytes: only completed chunk 0 is preserved.
        let begun2 = try relaunchedStore.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Empty Tail Crash",
            isLocked: false,
            now: t0.addingTimeInterval(400)
        )
        try Data(repeating: 0x33, count: 1500).write(to: begun2.fileURL)
        let roll2 = try relaunchedStore.rolloverActiveChunk(
            sessionID: begun2.session.id,
            chunkID: begun2.chunk.id,
            durationSeconds: 120,
            now: t0.addingTimeInterval(520)
        )
        guard case .continued(_, let emptyChunkURL) = roll2 else {
            return XCTFail("Expected second chunk")
        }
        try Data().write(to: emptyChunkURL) // 0-byte stub

        let relaunchedAgain = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        let recovered2 = relaunchedAgain.session(id: begun2.session.id)
        XCTAssertEqual(recovered2?.state, .pendingUpload)
        XCTAssertEqual(recovered2?.chunks.count, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: emptyChunkURL.path))
    }

    // MARK: - 3. Duration & Disk Caps

    func testEnforcesDurationCapAndDiskBudgetWithoutLosingCompletedSegments() throws {
        // Duration cap test: chunk = 300s, maxTotalDuration = 600s (2 chunks max).
        let durationStore = MeetingRecorderStore(
            stagingDirectoryURL: stagingDir.appendingPathComponent("dur", isDirectory: true),
            chunkDurationSeconds: 300,
            maxTotalDurationSeconds: 600,
            maxTotalDiskBytes: 10 * 1024 * 1024
        )
        let begun = try durationStore.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Capped Lecture",
            isLocked: false
        )
        try Data(repeating: 0x55, count: 1024).write(to: begun.fileURL)
        let roll1 = try durationStore.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300
        )
        guard case .continued(let chunk1, let chunk1URL) = roll1 else {
            return XCTFail("Expected first rollover to continue")
        }
        try Data(repeating: 0x66, count: 1024).write(to: chunk1URL)

        let roll2 = try durationStore.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: chunk1.id,
            durationSeconds: 300
        )
        guard case .stoppedAtDurationCap(let capped) = roll2 else {
            return XCTFail("Expected stoppedAtDurationCap at 600s")
        }
        XCTAssertTrue(capped.hitDurationCap)
        XCTAssertEqual(capped.state, .pendingUpload)
        XCTAssertEqual(capped.chunks.count, 2)
        XCTAssertEqual(capped.totalDurationSeconds, 600, accuracy: 0.01)

        // Disk budget cap test: 4096-byte budget stops cleanly after chunk exceeds budget
        // and blocks new sessions until space is freed.
        let diskStore = MeetingRecorderStore(
            stagingDirectoryURL: stagingDir.appendingPathComponent("disk", isDirectory: true),
            chunkDurationSeconds: 60,
            maxTotalDurationSeconds: 7200,
            maxTotalDiskBytes: 4096
        )
        let diskBegun = try diskStore.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Disk Capped",
            isLocked: false
        )
        try Data(repeating: 0x77, count: 5000).write(to: diskBegun.fileURL)
        let diskRoll = try diskStore.rolloverActiveChunk(
            sessionID: diskBegun.session.id,
            chunkID: diskBegun.chunk.id,
            durationSeconds: 60
        )
        guard case .stoppedAtDiskCap(let diskCapped) = diskRoll else {
            return XCTFail("Expected stoppedAtDiskCap")
        }
        XCTAssertTrue(diskCapped.hitDiskCap)
        XCTAssertEqual(diskCapped.state, .pendingUpload)
        XCTAssertEqual(diskCapped.chunks.count, 1)

        XCTAssertThrowsError(
            try diskStore.beginSession(
                profileID: standaloneProfile.id,
                vaultID: "v1",
                title: "Blocked By Budget",
                isLocked: false
            )
        ) { error in
            guard case MeetingRecorderError.diskBudgetExceeded = error else {
                return XCTFail("Expected diskBudgetExceeded, got \(error)")
            }
        }
    }

    // MARK: - 4. Phone-Call Interruption Pause/Resume State Transitions

    func testPhoneCallInterruptionPauseAndResumeStateTransitions() throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Standup",
            isLocked: false,
            now: t0
        )
        try Data(repeating: 0x41, count: 3000).write(to: begun.fileURL)

        // Phone call arrives (.began) -> chunk 0 closed safely, session enters .pausedByInterruption.
        let paused = try store.handleInterruptionBegan(
            sessionID: begun.session.id,
            activeChunkID: begun.chunk.id,
            elapsedChunkSeconds: 92,
            now: t0.addingTimeInterval(92)
        )
        XCTAssertEqual(paused.state, .pausedByInterruption)
        XCTAssertEqual(paused.interruptionCount, 1)
        XCTAssertEqual(paused.chunks.count, 1)
        XCTAssertEqual(paused.chunks[0].status, .staged)
        XCTAssertEqual(paused.chunks[0].durationSeconds, 92, accuracy: 0.01)

        // Interruption ends with shouldResume == false -> remains safely paused.
        let stayed = try store.handleInterruptionEnded(
            sessionID: begun.session.id,
            shouldResume: false,
            now: t0.addingTimeInterval(150)
        )
        guard case .stayedPaused(let stillPaused) = stayed else {
            return XCTFail("Expected stayedPaused when shouldResume is false")
        }
        XCTAssertEqual(stillPaused.state, .pausedByInterruption)
        XCTAssertEqual(stillPaused.chunks.count, 1)

        // Interruption ends with shouldResume == true -> allocates chunk 1 at cumulative offset 92s.
        let resumed = try store.handleInterruptionEnded(
            sessionID: begun.session.id,
            shouldResume: true,
            now: t0.addingTimeInterval(160)
        )
        guard case .resumed(let chunk1, let chunk1URL) = resumed else {
            return XCTFail("Expected resumed with new sequential chunk")
        }
        XCTAssertEqual(chunk1.index, 1)
        XCTAssertEqual(chunk1.startOffsetSeconds, 92, accuracy: 0.01)
        XCTAssertEqual(store.session(id: begun.session.id)?.state, .recording)

        try Data(repeating: 0x42, count: 2500).write(to: chunk1URL)
        let stopped = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk1.id,
            elapsedChunkSeconds: 60,
            now: t0.addingTimeInterval(220)
        )
        XCTAssertEqual(stopped?.chunks.count, 2)
        XCTAssertEqual(stopped?.totalDurationSeconds ?? 0, 152, accuracy: 0.01)
    }

    // MARK: - 5. Sequential Transcription Stitching, Knowledge raw/, Follow-Up & Guaranteed Deletion

    func testSequentialUploadStitchesTimestampedTranscriptSavesToKnowledgeRawTriggersFollowUpAndDeletesAudio() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store.beginSession(
            profileID: hubProfile.id,
            hostID: "homesrv",
            vaultID: "eng-vault",
            vaultName: "Engineering",
            title: "Q4 Roadmap Review",
            destination: .knowledgeRaw,
            triggerFollowUpAgent: true,
            followUpWorkspaceID: "ws-mentor",
            followUpPrompt: "Summarize & extract action items.",
            isLocked: false,
            now: t0
        )
        let chunk0URL = begun.fileURL
        try Data(repeating: 0x01, count: 2000).write(to: chunk0URL)

        let roll = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(300)
        )
        guard case .continued(let chunk1, let chunk1URL) = roll else {
            return XCTFail("Expected chunk 1")
        }
        try Data(repeating: 0x02, count: 2200).write(to: chunk1URL)

        _ = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk1.id,
            elapsedChunkSeconds: 180,
            now: t0.addingTimeInterval(480)
        )

        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport(
            dataHandler: { req, _ in
                recorder.append(req)
                let url = req.url!
                switch url.path {
                case "/h/homesrv/api/voice/transcribe":
                    let key = req.value(forHTTPHeaderField: "Idempotency-Key") ?? ""
                    if key.hasSuffix("-chunk-0") {
                        return (Data("{\"text\":\"First five minutes covering milestones.\"}".utf8), Self.httpResponse(url: url, status: 200))
                    } else {
                        return (Data("{\"text\":\"Next three minutes assigning owners.\"}".utf8), Self.httpResponse(url: url, status: 200))
                    }
                case "/h/homesrv/api/notes/vaults/eng-vault/config":
                    return (
                        Data("{\"config\":{\"knowledge\":{\"folders\":{\"raw\":\"sources/raw\"}}}}".utf8),
                        Self.httpResponse(url: url, status: 200)
                    )
                case "/h/homesrv/api/notes/vaults/eng-vault/note":
                    let body = try JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]
                    let path = body?["path"] as? String ?? "sources/raw/note.md"
                    return (Data("{\"path\":\"\(path)\"}".utf8), Self.httpResponse(url: url, status: 201))
                case "/h/homesrv/api/planner/chats":
                    return (Data("{\"id\":\"chat-followup-1\"}".utf8), Self.httpResponse(url: url, status: 201))
                default:
                    XCTFail("Unexpected request path: \(url.path)")
                    return (Data(), Self.httpResponse(url: url, status: 404))
                }
            },
            sseHandler: { req, _, _, onLine in
                recorder.append(req)
                // Emit a permission_request to prove uploader never auto-approves anything.
                _ = onLine("data: {\"kind\":\"permission_request\",\"approvalId\":\"ap-1\"}")
                return Self.httpResponse(url: req.url!, status: 200)
            }
        )

        let transcoder = FakeMeetingTranscoder { _ in
            (Data(repeating: 0x05, count: 64_000), 2_000)
        }

        let uploader = MeetingRecorderUploader(
            store: store,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_hub_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: transcoder
        )

        let result = try await uploader.upload(sessionID: begun.session.id, profile: hubProfile, now: t0.addingTimeInterval(500))
        XCTAssertEqual(result.transcribedChunkCount, 2)
        XCTAssertEqual(result.totalChunkCount, 2)
        XCTAssertEqual(result.localAudioFilesDeleted, 2)
        XCTAssertTrue(result.savedNotePath.hasPrefix("sources/raw/"))
        XCTAssertTrue(result.savedNotePath.hasSuffix(".md"))
        XCTAssertEqual(result.followUpChatID, "chat-followup-1")
        XCTAssertTrue(result.followUpSent)

        // Verify chronological order + idempotency keys + continuity prompt on chunk 1.
        let transcribeReqs = recorder.all.filter { $0.url?.path == "/h/homesrv/api/voice/transcribe" }
        XCTAssertEqual(transcribeReqs.count, 2)
        XCTAssertTrue((transcribeReqs[0].value(forHTTPHeaderField: "Idempotency-Key") ?? "").hasSuffix("-chunk-0"))
        XCTAssertTrue((transcribeReqs[1].value(forHTTPHeaderField: "Idempotency-Key") ?? "").hasSuffix("-chunk-1"))
        let chunk1Body = try JSONSerialization.jsonObject(with: transcribeReqs[1].httpBody ?? Data()) as? [String: Any]
        XCTAssertEqual(chunk1Body?["target"] as? String, "note")
        XCTAssertTrue((chunk1Body?["prompt"] as? String ?? "").contains("milestones"))

        // Verify stitched timestamped Markdown content saved to Knowledge Studio raw/.
        let noteReq = try XCTUnwrap(recorder.all.first { $0.url?.path == "/h/homesrv/api/notes/vaults/eng-vault/note" })
        let noteBody = try JSONSerialization.jsonObject(with: noteReq.httpBody ?? Data()) as? [String: Any]
        let savedMarkdown = noteBody?["content"] as? String ?? ""
        XCTAssertTrue(savedMarkdown.contains("source: meeting-recorder"))
        XCTAssertTrue(savedMarkdown.contains("### [00:00 – 05:00]"))
        XCTAssertTrue(savedMarkdown.contains("First five minutes covering milestones."))
        XCTAssertTrue(savedMarkdown.contains("### [05:00 – 08:00]"))
        XCTAssertTrue(savedMarkdown.contains("Next three minutes assigning owners."))

        // Verify vault-attached Pocket Agent chat created with docWorkspaceId & workspaceId and ZERO approval endpoints called.
        let createChatReq = try XCTUnwrap(recorder.all.first { $0.url?.path == "/h/homesrv/api/planner/chats" })
        let createChatBody = try JSONSerialization.jsonObject(with: createChatReq.httpBody ?? Data()) as? [String: Any]
        XCTAssertEqual(createChatBody?["docWorkspaceId"] as? String, "eng-vault")
        XCTAssertEqual(createChatBody?["workspaceId"] as? String, "ws-mentor")
        XCTAssertFalse(recorder.all.contains { ($0.url?.path ?? "").contains("/approvals/") })
        XCTAssertFalse(recorder.all.contains { ($0.url?.path ?? "").contains("/permissions/") })

        // Guaranteed local audio chunk deletion + manifest cleanup!
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk0URL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))
        XCTAssertNil(store.session(id: begun.session.id))
        XCTAssertEqual(store.totalStagedDiskBytes(), 0)
    }

    // MARK: - 6. Idempotent Retry After Partial Failure

    func testIdempotentRetryAfterPartialFailureSkipsCompletedChunksAndDeletesAudioAfterRecovery() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "personal-vault",
            title: "Walking Brain Dump",
            destination: .dailyNote,
            triggerFollowUpAgent: false,
            isLocked: false,
            now: t0
        )
        let chunk0URL = begun.fileURL
        try Data(repeating: 0x10, count: 1800).write(to: chunk0URL)

        let roll = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(300)
        )
        guard case .continued(let chunk1, let chunk1URL) = roll else {
            return XCTFail("Expected chunk 1")
        }
        try Data(repeating: 0x20, count: 1800).write(to: chunk1URL)

        _ = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk1.id,
            elapsedChunkSeconds: 120,
            now: t0.addingTimeInterval(420)
        )

        let chunk1Attempts = LockedCounter()
        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            let url = req.url!
            if url.path == "/api/voice/transcribe" {
                let key = req.value(forHTTPHeaderField: "Idempotency-Key") ?? ""
                if key.hasSuffix("-chunk-0") {
                    return (Data("{\"text\":\"Chunk zero succeeded once.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                if chunk1Attempts.next() == 1 {
                    // Simulate transient failure on chunk 1 during first upload attempt.
                    return (
                        Data("{\"error\":{\"message\":\"Voice service busy\"}}".utf8),
                        Self.httpResponse(url: url, status: 503)
                    )
                }
                return (Data("{\"text\":\"Chunk one succeeded on retry.\"}".utf8), Self.httpResponse(url: url, status: 200))
            }
            if url.path == "/api/notes/vaults/personal-vault/capture" {
                return (
                    Data("{\"ok\":true,\"path\":\"Daily/2026-12-25.md\",\"deduplicated\":false}".utf8),
                    Self.httpResponse(url: url, status: 200)
                )
            }
            XCTFail("Unexpected path \(url.path)")
            return (Data(), Self.httpResponse(url: url, status: 404))
        }

        let uploader = MeetingRecorderUploader(
            store: store,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { _ in (Data(repeating: 0x09, count: 32_000), 1_000) }
        )

        // First upload attempt fails on chunk 1; chunk 0 transcript is persisted and audio stays intact for retry/export.
        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected first upload to fail on chunk 1")
        } catch let err as MeetingRecorderError {
            XCTAssertEqual(err, .transcriptionFailed("Voice service busy"))
        }

        let failedSession = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(failedSession.state, .failed)
        XCTAssertEqual(failedSession.transcribedChunkCount, 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunk0URL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunk1URL.path))

        // Retry upload: MUST NOT re-upload chunk 0, MUST transcribe chunk 1, stitch both, and delete all audio!
        let retryResult = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(retryResult.savedNotePath, "Daily/2026-12-25.md")
        XCTAssertEqual(retryResult.localAudioFilesDeleted, 2)

        let chunk0Calls = recorder.all.filter {
            $0.url?.path == "/api/voice/transcribe"
                && ($0.value(forHTTPHeaderField: "Idempotency-Key") ?? "").hasSuffix("-chunk-0")
        }
        let chunk1Calls = recorder.all.filter {
            $0.url?.path == "/api/voice/transcribe"
                && ($0.value(forHTTPHeaderField: "Idempotency-Key") ?? "").hasSuffix("-chunk-1")
        }
        XCTAssertEqual(chunk0Calls.count, 1, "Chunk 0 must not be re-transcribed on retry")
        XCTAssertEqual(chunk1Calls.count, 2, "Chunk 1 should be retried once after 503")

        let captureReq = try XCTUnwrap(recorder.all.first { $0.url?.path == "/api/notes/vaults/personal-vault/capture" })
        let captureBody = try JSONSerialization.jsonObject(with: captureReq.httpBody ?? Data()) as? [String: Any]
        XCTAssertEqual(captureBody?["captureId"] as? String, begun.session.captureID)
        XCTAssertEqual(captureBody?["target"] as? String, "daily")
        let stitchedText = captureBody?["text"] as? String ?? ""
        XCTAssertTrue(stitchedText.contains("Chunk zero succeeded once."))
        XCTAssertTrue(stitchedText.contains("Chunk one succeeded on retry."))

        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk0URL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))
        XCTAssertNil(store.session(id: begun.session.id))
    }

    // MARK: - 7. Explicit Discard Deletes Local Audio Immediately & App Lock Gating

    func testDiscardDeletesLocalAudioImmediatelyAndAppLockGatesStartExportAndUpload() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)

        // App Lock blocks starting a new recording.
        XCTAssertThrowsError(
            try store.beginSession(
                profileID: standaloneProfile.id,
                vaultID: "v1",
                title: "Blocked While Locked",
                isLocked: true
            )
        ) { error in
            XCTAssertEqual(error as? MeetingRecorderError, .appLocked)
        }

        // Start while unlocked -> then lock engages: active recording can still roll over safely in background!
        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Background Safe Session",
            isLocked: false
        )
        XCTAssertTrue(AppLockPolicy.allowsMeetingRecordingBackgroundContinuation(isActivelyRecording: true))
        try Data(repeating: 0xAA, count: 2048).write(to: begun.fileURL)

        let rollWhileLocked = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300
        )
        guard case .continued(let chunk1, let chunk1URL) = rollWhileLocked else {
            return XCTFail("Expected already-running background recording to roll over safely")
        }
        try Data(repeating: 0xBB, count: 2048).write(to: chunk1URL)

        _ = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk1.id,
            elapsedChunkSeconds: 30
        )

        // Export Audio is denied while locked, allowed when unlocked.
        XCTAssertThrowsError(try store.exportableChunkURLs(forSessionID: begun.session.id, isLocked: true)) { error in
            XCTAssertEqual(error as? MeetingRecorderError, .appLocked)
        }
        let exportable = try store.exportableChunkURLs(forSessionID: begun.session.id, isLocked: false)
        XCTAssertEqual(exportable.count, 2)

        // Upload is strictly refused while locked with zero network requests.
        let recorder = RecordedMeetingRequests()
        let lockedUploader = MeetingRecorderUploader(
            store: store,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorder.append(req)
                return (Data(), Self.httpResponse(url: req.url!, status: 200))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: true),
            transcoder: FakeMeetingTranscoder { _ in (Data(repeating: 0x01, count: 32_000), 1_000) }
        )
        do {
            _ = try await lockedUploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected appLocked on upload")
        } catch let err as MeetingRecorderError {
            XCTAssertEqual(err, .appLocked)
        }
        XCTAssertEqual(recorder.all.count, 0)

        // Explicit user discard deletes every chunk file and staging folder immediately.
        XCTAssertTrue(store.discardSession(id: begun.session.id))
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))
        XCTAssertNil(store.session(id: begun.session.id))
        XCTAssertEqual(store.totalStagedDiskBytes(), 0)
    }

    // MARK: - 8. HTTP 413 Fallback Sub-Slicing

    func testHTTP413FallbackSubSlicesPCMAndStitchesChronologically() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Legacy Server Fallback",
            destination: .inboxNote,
            isLocked: false
        )
        try Data(repeating: 0x33, count: 4096).write(to: begun.fileURL)
        _ = try store.stopSession(sessionID: begun.session.id, activeChunkID: begun.chunk.id, elapsedChunkSeconds: 50)

        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            let url = req.url!
            if url.path == "/api/voice/transcribe" {
                let key = req.value(forHTTPHeaderField: "Idempotency-Key") ?? ""
                if !key.contains("-p") {
                    // Simulate older server returning 413 for > 1 MiB body.
                    return (Data(), Self.httpResponse(url: url, status: 413))
                }
                if key.hasSuffix("-p0") {
                    return (Data("{\"text\":\"Part A.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                return (Data("{\"text\":\"Part B.\"}".utf8), Self.httpResponse(url: url, status: 200))
            }
            return (Data("{\"ok\":true,\"path\":\"Inbox/legacy.md\"}".utf8), Self.httpResponse(url: url, status: 201))
        }

        // 1,000,000 bytes PCM16 -> splits into 2 slices under fallback413SlicePCMBytes (640,000 B).
        let uploader = MeetingRecorderUploader(
            store: store,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { _ in (Data(repeating: 0x07, count: 1_000_000), 31_250) }
        )

        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.savedNotePath, "Inbox/legacy.md")
        XCTAssertEqual(result.localAudioFilesDeleted, 1)

        let captureReq = try XCTUnwrap(recorder.all.first { $0.url?.path == "/api/notes/vaults/v1/capture" })
        let body = try JSONSerialization.jsonObject(with: captureReq.httpBody ?? Data()) as? [String: Any]
        let text = body?["text"] as? String ?? ""
        XCTAssertTrue(text.contains("Part A. Part B."))
    }
}
