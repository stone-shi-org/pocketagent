import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
import AVFoundation
@testable import PocketAgentUI
#endif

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

private final class LockedBoolBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Bool

    init(_ initial: Bool) {
        self.value = initial
    }

    var current: Bool {
        get {
            lock.lock()
            defer { lock.unlock() }
            return value
        }
        set {
            lock.lock()
            value = newValue
            lock.unlock()
        }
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
        XCTAssertEqual(begun.chunk.fileName, "chunk-0000.caf")
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.manifestFileURL.path))

        // Write simulated CAF audio for chunk 0 and roll over at 5 minutes.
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
        XCTAssertEqual(chunk1.fileName, "chunk-0001.caf")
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

    // MARK: - 9. Undecodable Crash-Recovered Chunk Recovery (Finding 1)

    func testCrashRecoveredUndecodableChunkInsertsPlaceholderDeletesBadChunkAndIngestsGoodChunks() async throws {
        let store1 = MeetingRecorderStore(
            stagingDirectoryURL: stagingDir,
            chunkDurationSeconds: 300
        )
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store1.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "eng-vault",
            title: "Crash Interrupted Architecture Review",
            destination: .inboxNote,
            isLocked: false,
            now: t0
        )
        try Data(repeating: 0x11, count: 2048).write(to: begun.fileURL)

        let roll1 = try store1.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(300)
        )
        guard case .continued(let chunk1, let chunk1URL) = roll1 else {
            return XCTFail("Expected chunk 1")
        }
        try Data(repeating: 0x22, count: 2048).write(to: chunk1URL)

        let roll2 = try store1.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: chunk1.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(600)
        )
        guard case .continued(let chunk2, let chunk2URL) = roll2 else {
            return XCTFail("Expected chunk 2")
        }
        // Simulate OS kill writing un-finalized / truncated garbage bytes into chunk 2 (never calling stopSession).
        try Data("truncated-unfinalized-audio-missing-moov".utf8).write(to: chunk2URL)

        // Relaunch store to trigger crash recovery.
        let recoveredStore = MeetingRecorderStore(
            stagingDirectoryURL: stagingDir,
            chunkDurationSeconds: 300
        )
        let recovered = try XCTUnwrap(recoveredStore.session(id: begun.session.id))
        XCTAssertEqual(recovered.state, .pendingUpload)
        XCTAssertEqual(recovered.chunks.count, 3)
        XCTAssertFalse(recovered.chunks[0].recoveredFromCrash)
        XCTAssertFalse(recovered.chunks[1].recoveredFromCrash)
        XCTAssertTrue(recovered.chunks[2].recoveredFromCrash)
        XCTAssertEqual(recovered.chunks[2].id, chunk2.id)

        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            let url = req.url!
            if url.path == "/api/voice/transcribe" {
                let key = req.value(forHTTPHeaderField: "Idempotency-Key") ?? ""
                if key.hasSuffix("-chunk-0") {
                    return (Data("{\"text\":\"Opening remarks and goals.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                if key.hasSuffix("-chunk-1") {
                    return (Data("{\"text\":\"Detailed API migration plan.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                XCTFail("Undecodable chunk 2 must not be uploaded to /api/voice/transcribe")
                return (Data(), Self.httpResponse(url: url, status: 500))
            }
            if url.path == "/api/notes/vaults/eng-vault/capture" {
                return (Data("{\"ok\":true,\"path\":\"Inbox/crash-review.md\"}".utf8), Self.httpResponse(url: url, status: 201))
            }
            XCTFail("Unexpected path \(url.path)")
            return (Data(), Self.httpResponse(url: url, status: 404))
        }

        // Simulate AVFoundation failing to open the un-finalized chunk 2.
        let transcoder = FakeMeetingTranscoder { fileURL in
            if fileURL.lastPathComponent == chunk2.fileName {
                throw MeetingRecorderError.corruptAudioSegment("Missing container header / moov atom.")
            }
            return (Data(repeating: 0x05, count: 32_000), 1_000)
        }

        let uploader = MeetingRecorderUploader(
            store: recoveredStore,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: transcoder
        )

        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.transcribedChunkCount, 2)
        XCTAssertEqual(result.unrecoverableChunkCount, 1)
        XCTAssertEqual(result.totalChunkCount, 3)
        XCTAssertEqual(result.localAudioFilesDeleted, 3)
        XCTAssertEqual(result.savedNotePath, "Inbox/crash-review.md")

        let captureReq = try XCTUnwrap(recorder.all.first { $0.url?.path == "/api/notes/vaults/eng-vault/capture" })
        let body = try JSONSerialization.jsonObject(with: captureReq.httpBody ?? Data()) as? [String: Any]
        let stitched = body?["text"] as? String ?? ""
        XCTAssertTrue(stitched.contains("Opening remarks and goals."))
        XCTAssertTrue(stitched.contains("Detailed API migration plan."))
        XCTAssertTrue(stitched.contains("[audio segment 3 unrecoverable]"))

        // Every chunk file (including the corrupt chunk 2) is deleted from disk and manifest cleaned up.
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk2URL.path))
        XCTAssertNil(recoveredStore.session(id: begun.session.id))
        XCTAssertEqual(recoveredStore.totalStagedDiskBytes(), 0)
    }

    func testNonCrashChunkCorruptErrorNeverAutoDeletesAudioOrMarksUnrecoverable() async throws {
        let store1 = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store1.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Cleanly Closed Chunks Must Never Auto Delete",
            destination: .dailyNote,
            isLocked: false,
            now: t0
        )
        try Data("clean-closed-chunk-0".utf8).write(to: begun.fileURL)
        let roll = try store1.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(300)
        )
        guard case .continued(let chunk1, let chunk1URL) = roll else {
            return XCTFail("Expected chunk 1")
        }
        try Data(repeating: 0x44, count: 2048).write(to: chunk1URL)
        _ = try store1.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk1.id,
            elapsedChunkSeconds: 90,
            now: t0.addingTimeInterval(390)
        )

        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            return (Data("{\"text\":\"Should not ingest\"}".utf8), Self.httpResponse(url: req.url!, status: 200))
        }

        let transcoder = FakeMeetingTranscoder { fileURL in
            if fileURL.lastPathComponent == begun.chunk.fileName {
                throw MeetingRecorderError.corruptAudioSegment("Unreadable audio frames")
            }
            return (Data(repeating: 0x05, count: 32_000), 1_000)
        }

        let uploader = MeetingRecorderUploader(
            store: store1,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: transcoder
        )

        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected corruptAudioSegment error on non-crash-recovered chunk")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .corruptAudioSegment("Unreadable audio frames"))
        }

        // Neither chunk may be marked unrecoverable or deleted, and no note may be saved!
        XCTAssertEqual(recorder.all.count, 0)
        let failed = try XCTUnwrap(store1.session(id: begun.session.id))
        XCTAssertEqual(failed.state, .failed)
        XCTAssertEqual(failed.unrecoverableChunkCount, 0)
        XCTAssertEqual(failed.chunks[0].status, .failed)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunk1URL.path))
    }

    func testCrashRecoveredFirstChunkCorruptSkipsItWithoutLeakingPlaceholderIntoNextChunkPrompt() async throws {
        // Construct a manifest where chunk 0 was crash-recovered (recoveredFromCrash == true)
        // and chunk 1 is a valid staged chunk, proving placeholder never leaks into chunk 1's prompt.
        let store1 = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store1.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Crash Recovered First Segment",
            destination: .dailyNote,
            isLocked: false,
            now: t0
        )
        try Data("corrupt-recovered-chunk-0".utf8).write(to: begun.fileURL)
        let roll = try store1.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(300)
        )
        guard case .continued(let chunk1, let chunk1URL) = roll else {
            return XCTFail("Expected chunk 1")
        }
        try Data(repeating: 0x44, count: 2048).write(to: chunk1URL)
        _ = try store1.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk1.id,
            elapsedChunkSeconds: 90,
            now: t0.addingTimeInterval(390)
        )

        // Mark chunk 0 as recoveredFromCrash in manifest.json and reload.
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        var manifest = try decoder.decode(MeetingRecorderManifest.self, from: Data(contentsOf: store1.manifestFileURL))
        manifest.sessions[0].chunks[0].recoveredFromCrash = true
        try encoder.encode(manifest).write(to: store1.manifestFileURL)

        let reloaded = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            let url = req.url!
            if url.path == "/api/voice/transcribe" {
                return (Data("{\"text\":\"Second segment decoded cleanly.\"}".utf8), Self.httpResponse(url: url, status: 200))
            }
            return (Data("{\"ok\":true,\"path\":\"Daily/2026-12-26.md\"}".utf8), Self.httpResponse(url: url, status: 200))
        }

        let transcoder = FakeMeetingTranscoder { fileURL in
            if fileURL.lastPathComponent == begun.chunk.fileName {
                throw MeetingRecorderError.corruptAudioSegment("Unreadable audio frames")
            }
            return (Data(repeating: 0x05, count: 32_000), 1_000)
        }

        let uploader = MeetingRecorderUploader(
            store: reloaded,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: transcoder
        )

        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.transcribedChunkCount, 1)
        XCTAssertEqual(result.unrecoverableChunkCount, 1)
        XCTAssertEqual(result.localAudioFilesDeleted, 2)

        let transcribeReq = try XCTUnwrap(recorder.all.first { $0.url?.path == "/api/voice/transcribe" })
        let transcribeBody = try JSONSerialization.jsonObject(with: transcribeReq.httpBody ?? Data()) as? [String: Any]
        let prompt = transcribeBody?["prompt"] as? String ?? ""
        XCTAssertFalse(prompt.contains("unrecoverable"))

        let captureReq = try XCTUnwrap(recorder.all.first { $0.url?.path == "/api/notes/vaults/v1/capture" })
        let captureBody = try JSONSerialization.jsonObject(with: captureReq.httpBody ?? Data()) as? [String: Any]
        let stitched = captureBody?["text"] as? String ?? ""
        XCTAssertTrue(stitched.contains("[audio segment 1 unrecoverable]"))
        XCTAssertTrue(stitched.contains("Second segment decoded cleanly."))
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))
    }

    // MARK: - 10. Server Profile Mismatch Protection (Finding 2)

    func testUploadRefusesMismatchedServerProfileWithZeroRequestsAndKeepsRecordingPending() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "work-vault",
            title: "Confidential Board Sync",
            destination: .inboxNote,
            isLocked: false
        )
        try Data(repeating: 0x7A, count: 2048).write(to: begun.fileURL)
        _ = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: begun.chunk.id,
            elapsedChunkSeconds: 45
        )

        let recorder = RecordedMeetingRequests()
        let transcoderCalls = LockedCounter()
        let uploader = MeetingRecorderUploader(
            store: store,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorder.append(req)
                let url = req.url!
                if url.path.hasSuffix("/api/voice/transcribe") {
                    return (Data("{\"text\":\"Uploaded to the right server.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                return (Data("{\"ok\":true,\"path\":\"Inbox/board.md\"}".utf8), Self.httpResponse(url: url, status: 201))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { _ in
                _ = transcoderCalls.next()
                return (Data(repeating: 0x05, count: 32_000), 1_000)
            }
        )

        // Attempting to upload standaloneProfile's recording using hubProfile MUST be refused!
        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: hubProfile)
            XCTFail("Expected serverProfileMismatch error")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .serverProfileMismatch)
        }

        XCTAssertEqual(recorder.all.count, 0, "Zero network requests may be issued for mismatched server")
        XCTAssertEqual(transcoderCalls.current, 0, "Audio must not even be transcoded for mismatched server")
        let pending = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(pending.state, .pendingUpload)
        XCTAssertEqual(pending.profileID, standaloneProfile.id)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))

        // Direct store guard also enforces expectedProfileID.
        XCTAssertThrowsError(
            try store.markUploading(sessionID: begun.session.id, expectedProfileID: hubProfile.id)
        ) { error in
            XCTAssertEqual(error as? MeetingRecorderError, .serverProfileMismatch)
        }

        // Switching back to the originating profile uploads cleanly.
        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.savedNotePath, "Inbox/board.md")
        XCTAssertEqual(result.localAudioFilesDeleted, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
    }

    // MARK: - 11. Dynamic Mid-Upload App Lock Re-Checking (Finding 3)

    func testMidUploadAppLockStopsBeforeNextChunkAndResumesIdempotentlyAfterUnlock() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Lock Mid Upload",
            destination: .inboxNote,
            isLocked: false,
            now: t0
        )
        try Data(repeating: 0x01, count: 2048).write(to: begun.fileURL)
        let roll = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(300)
        )
        guard case .continued(let chunk1, let chunk1URL) = roll else {
            return XCTFail("Expected chunk 1")
        }
        try Data(repeating: 0x02, count: 2048).write(to: chunk1URL)
        _ = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk1.id,
            elapsedChunkSeconds: 120,
            now: t0.addingTimeInterval(420)
        )

        let lockState = LockedBoolBox(false)
        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            let url = req.url!
            if url.path == "/api/voice/transcribe" {
                let key = req.value(forHTTPHeaderField: "Idempotency-Key") ?? ""
                if key.hasSuffix("-chunk-0") {
                    // Simulate App Lock engaging right as chunk 0 completes (before chunk 1 starts).
                    lockState.current = true
                    return (Data("{\"text\":\"Chunk zero before lock.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                return (Data("{\"text\":\"Chunk one after unlock.\"}".utf8), Self.httpResponse(url: url, status: 200))
            }
            return (Data("{\"ok\":true,\"path\":\"Inbox/resumed.md\"}".utf8), Self.httpResponse(url: url, status: 201))
        }

        let uploader = MeetingRecorderUploader(
            store: store,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: ClosureHeadlessAppLockChecker { lockState.current },
            transcoder: FakeMeetingTranscoder { _ in (Data(repeating: 0x04, count: 32_000), 1_000) }
        )

        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected appLocked when App Lock engaged mid-upload")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .appLocked)
        }

        // Only chunk 0 was uploaded; chunk 1 and /capture were NOT called; session returned to .pendingUpload.
        XCTAssertEqual(recorder.all.count, 1)
        let paused = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(paused.state, .pendingUpload)
        XCTAssertEqual(paused.transcribedChunkCount, 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunk1URL.path))

        // Unlock and retry: chunk 0 is skipped, chunk 1 uploads, Notes saves, and all audio is deleted.
        lockState.current = false
        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.savedNotePath, "Inbox/resumed.md")
        XCTAssertEqual(result.localAudioFilesDeleted, 2)

        let chunk0Calls = recorder.all.filter {
            ($0.value(forHTTPHeaderField: "Idempotency-Key") ?? "").hasSuffix("-chunk-0")
        }
        let chunk1Calls = recorder.all.filter {
            ($0.value(forHTTPHeaderField: "Idempotency-Key") ?? "").hasSuffix("-chunk-1")
        }
        XCTAssertEqual(chunk0Calls.count, 1)
        XCTAssertEqual(chunk1Calls.count, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))
    }

    func testMidUploadAppLockBeforeNotesIngestStopsBeforeSavingAndCompletesAfterUnlock() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Lock Before Save",
            destination: .dailyNote,
            isLocked: false
        )
        try Data(repeating: 0x09, count: 2048).write(to: begun.fileURL)
        _ = try store.stopSession(sessionID: begun.session.id, activeChunkID: begun.chunk.id, elapsedChunkSeconds: 30)

        let lockState = LockedBoolBox(false)
        let recorder = RecordedMeetingRequests()
        let uploader = MeetingRecorderUploader(
            store: store,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorder.append(req)
                let url = req.url!
                if url.path == "/api/voice/transcribe" {
                    // App Lock engages after final chunk transcribes, right before Notes ingest!
                    lockState.current = true
                    return (Data("{\"text\":\"Final chunk text.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                return (Data("{\"ok\":true,\"path\":\"Daily/2026-12-26.md\"}".utf8), Self.httpResponse(url: url, status: 200))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: ClosureHeadlessAppLockChecker { lockState.current },
            transcoder: FakeMeetingTranscoder { _ in (Data(repeating: 0x05, count: 32_000), 1_000) }
        )

        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected appLocked before Notes ingest")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .appLocked)
        }

        XCTAssertFalse(recorder.all.contains { ($0.url?.path ?? "").contains("/capture") })
        let paused = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(paused.state, .pendingUpload)
        XCTAssertEqual(paused.transcribedChunkCount, 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))

        // Unlock & retry: zero additional transcribe calls, /capture succeeds, audio deleted.
        lockState.current = false
        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.savedNotePath, "Daily/2026-12-26.md")
        XCTAssertEqual(result.localAudioFilesDeleted, 1)
        let transcribeCalls = recorder.all.filter { $0.url?.path == "/api/voice/transcribe" }
        XCTAssertEqual(transcribeCalls.count, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
    }

    // MARK: - 12. Corrupt Manifest Quarantine & Orphan Sweep Protection (Finding 4)

    func testCorruptManifestQuarantinesFileAndSkipsOrphanSweepAcrossSubsequentLaunches() throws {
        let store1 = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let begun1 = try store1.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Precious Prior Lecture",
            isLocked: false
        )
        let priorAudioBytes = Data(repeating: 0xAB, count: 4096)
        try priorAudioBytes.write(to: begun1.fileURL)
        _ = try store1.stopSession(
            sessionID: begun1.session.id,
            activeChunkID: begun1.chunk.id,
            elapsedChunkSeconds: 180
        )
        let priorSessionDir = begun1.fileURL.deletingLastPathComponent()

        // Corrupt manifest.json on disk.
        let corruptPayload = Data("{corrupt-manifest-truncated".utf8)
        try corruptPayload.write(to: store1.manifestFileURL)

        // Relaunch #1: corrupt manifest MUST be quarantined and prior session directory preserved!
        let store2 = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        XCTAssertTrue(store2.allSessions().isEmpty)
        let quarantineName = try XCTUnwrap(store2.lastManifestQuarantineFileName)
        XCTAssertTrue(quarantineName.hasPrefix(MeetingRecorderLimits.corruptManifestPrefix))
        XCTAssertFalse(FileManager.default.fileExists(atPath: store2.manifestFileURL.path))

        let quarantinedURLs = store2.quarantinedManifestURLs()
        XCTAssertEqual(quarantinedURLs.count, 1)
        XCTAssertEqual(try Data(contentsOf: quarantinedURLs[0]), corruptPayload)
        XCTAssertTrue(FileManager.default.fileExists(atPath: priorSessionDir.path))
        XCTAssertEqual(try Data(contentsOf: begun1.fileURL), priorAudioBytes)

        // Next recording writes a fresh manifest.json; subsequent launch MUST STILL skip orphan sweep
        // while the quarantined manifest exists so older recordings are never deleted!
        let begun2 = try store2.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "New Recording After Corruption",
            isLocked: false
        )
        try Data(repeating: 0xCD, count: 2048).write(to: begun2.fileURL)
        _ = try store2.stopSession(
            sessionID: begun2.session.id,
            activeChunkID: begun2.chunk.id,
            elapsedChunkSeconds: 60
        )

        // Relaunch #2: new recording recovers AND older recording from before corruption is STILL intact!
        let store3 = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        XCTAssertEqual(store3.allSessions().count, 1)
        XCTAssertEqual(store3.session(id: begun2.session.id)?.state, .pendingUpload)
        XCTAssertTrue(FileManager.default.fileExists(atPath: priorSessionDir.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun1.fileURL.path))
        XCTAssertEqual(store3.quarantinedManifestURLs().count, 1)
    }

    // MARK: - 13. Long Transcript Multi-Part Splitting Under 128 Ki Cap (Finding 5)

    func testSplitMarkdownForCaptureSplitsRealOver128KiTranscriptUnderCapWithDeterministicIDs() {
        let paragraphUnit = "Discussion point covering distributed caching, latency budgets, and rollout checkpoints 🚀. "
        let segmentBody = String(repeating: paragraphUnit, count: 40) // ~3,600+ UTF-16 units per segment
        var blocks: [String] = [
            "# All-Hands Deep Dive Architecture Review",
            "_Recorded 2026-12-26T00:00:00Z · Duration 1h 55m · 40 segments_"
        ]
        for idx in 1...42 {
            blocks.append("### [\(String(format: "%02d", idx)):00 – \(String(format: "%02d", idx + 1)):00]\n\nMARKER-\(idx) \(segmentBody) END-\(idx)")
        }
        let hugeMarkdown = blocks.joined(separator: "\n\n") + "\n"
        XCTAssertGreaterThan(hugeMarkdown.utf16.count, 131_072, "Test input must exceed server's 128 Ki char cap")

        let baseCaptureID = "meeting-\(UUID().uuidString.lowercased())"
        let parts = MeetingTranscriptStitcher.splitMarkdownForCapture(
            markdown: hugeMarkdown,
            title: "All-Hands Deep Dive Architecture Review",
            baseCaptureID: baseCaptureID
        )

        XCTAssertGreaterThanOrEqual(parts.count, 2)
        var seenCaptureIDs = Set<String>()
        for (idx, part) in parts.enumerated() {
            let expectedNumber = idx + 1
            XCTAssertEqual(part.partIndex, expectedNumber)
            XCTAssertEqual(part.totalParts, parts.count)
            XCTAssertLessThanOrEqual(part.text.utf16.count, MeetingRecorderLimits.maxCapturePartUTF16Length)
            XCTAssertLessThan(part.text.utf16.count, 128 * 1024)
            XCTAssertLessThanOrEqual(part.title.utf16.count, MeetingRecorderLimits.maxCaptureTitleChars)
            XCTAssertTrue(part.title.hasSuffix("(part \(expectedNumber)/\(parts.count))"))
            XCTAssertTrue(part.text.hasPrefix("# \(part.title)\n\n"))
            XCTAssertEqual(part.captureID, "\(baseCaptureID)-part-\(expectedNumber)-of-\(parts.count)")
            XCTAssertLessThanOrEqual(part.captureID.count, 128)
            XCTAssertTrue(seenCaptureIDs.insert(part.captureID).inserted)
        }

        // Verify zero dropped segments from beginning, middle, and end.
        let recombined = parts.map(\.text).joined(separator: "\n")
        for idx in [1, 10, 21, 35, 42] {
            XCTAssertTrue(recombined.contains("MARKER-\(idx)"))
            XCTAssertTrue(recombined.contains("END-\(idx)"))
        }

        // Verify deterministic repeat output.
        let repeatParts = MeetingTranscriptStitcher.splitMarkdownForCapture(
            markdown: hugeMarkdown,
            title: "All-Hands Deep Dive Architecture Review",
            baseCaptureID: baseCaptureID
        )
        XCTAssertEqual(parts, repeatParts)
    }

    func testUploaderSplitsLongInboxTranscriptIntoOrderedPartsAndRetriesIdempotentlyAfterMidSplitFailure() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "notes-vault",
            title: "Long Lecture Transcript",
            destination: .inboxNote,
            isLocked: false
        )
        try Data(repeating: 0x55, count: 2048).write(to: begun.fileURL)
        _ = try store.stopSession(sessionID: begun.session.id, activeChunkID: begun.chunk.id, elapsedChunkSeconds: 180)

        let longSegmentTranscript = [
            "ALPHA_START " + String(repeating: "Alpha content sentence. ", count: 14),
            "BETA_MIDDLE " + String(repeating: "Beta content sentence. ", count: 14),
            "GAMMA_FINAL " + String(repeating: "Gamma content sentence. ", count: 14)
        ].joined(separator: "\n\n")

        let captureAttempts = LockedCounter()
        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            let url = req.url!
            if url.path == "/api/voice/transcribe" {
                return (
                    Data(try JSONSerialization.data(withJSONObject: ["text": longSegmentTranscript])),
                    Self.httpResponse(url: url, status: 200)
                )
            }
            if url.path == "/api/notes/vaults/notes-vault/capture" {
                let attempt = captureAttempts.next()
                let body = try JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]
                let captureID = body?["captureId"] as? String ?? ""
                // Fail on part 2 during the first attempt to prove idempotent resume!
                if attempt == 2 && captureID.contains("-part-2-of-") {
                    return (
                        Data("{\"error\":{\"message\":\"Temporary vault write error\"}}".utf8),
                        Self.httpResponse(url: url, status: 503)
                    )
                }
                return (
                    Data("{\"ok\":true,\"path\":\"Inbox/long-lecture.md\",\"deduplicated\":false}".utf8),
                    Self.httpResponse(url: url, status: 201)
                )
            }
            XCTFail("Unexpected path \(url.path)")
            return (Data(), Self.httpResponse(url: url, status: 404))
        }

        // Use a small 450 UTF-16 char part cap to exercise full multi-part upload + retry cleanly.
        let uploader = MeetingRecorderUploader(
            store: store,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { _ in (Data(repeating: 0x03, count: 32_000), 1_000) },
            maxCapturePartUTF16Length: 450
        )

        // First attempt: part 1 succeeds, part 2 fails -> local audio MUST remain on disk!
        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected notesSaveFailed on part 2")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .notesSaveFailed("Temporary vault write error"))
        }

        let failedSession = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(failedSession.state, .failed)
        XCTAssertEqual(failedSession.savedCapturePartCount, 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))

        // Second attempt: skips part 1, saves remaining parts in order, and deletes local audio!
        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertGreaterThanOrEqual(result.savedPartCount, 3)
        XCTAssertEqual(result.savedNotePath, "Inbox/long-lecture.md")
        XCTAssertEqual(result.localAudioFilesDeleted, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertNil(store.session(id: begun.session.id))

        let captureRequests = recorder.all.filter { $0.url?.path == "/api/notes/vaults/notes-vault/capture" }
        let part1Requests = captureRequests.filter { req in
            let body = try? JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]
            return (body?["captureId"] as? String ?? "").contains("-part-1-of-")
        }
        XCTAssertEqual(part1Requests.count, 1, "Part 1 must not be re-sent on retry")

        // Verify all parts respect the 450 UTF-16 cap and carry ordered headings/titles.
        let sentBodies = try captureRequests.compactMap { req -> [String: Any]? in
            try JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]
        }
        let allSentText = sentBodies.compactMap { $0["text"] as? String }.joined(separator: "\n")
        XCTAssertTrue(allSentText.contains("ALPHA_START"))
        XCTAssertTrue(allSentText.contains("BETA_MIDDLE"))
        XCTAssertTrue(allSentText.contains("GAMMA_FINAL"))
        for body in sentBodies {
            let text = body["text"] as? String ?? ""
            let title = body["title"] as? String ?? ""
            XCTAssertLessThanOrEqual(text.utf16.count, 450)
            XCTAssertTrue(title.contains("(part "))
            XCTAssertTrue(text.contains("(part "))
        }
    }

    func testDailyNoteMultiPartSplitSendsOrderedPartsWithoutTitleFieldAndResumesAfterLock() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "daily-vault",
            title: "Daily Brain Dump",
            destination: .dailyNote,
            isLocked: false
        )
        try Data(repeating: 0x66, count: 2048).write(to: begun.fileURL)
        _ = try store.stopSession(sessionID: begun.session.id, activeChunkID: begun.chunk.id, elapsedChunkSeconds: 90)

        let longTranscript = [
            "PART1_MARKER " + String(repeating: "Daily note paragraph one. ", count: 14),
            "PART2_MARKER " + String(repeating: "Daily note paragraph two. ", count: 14),
            "PART3_MARKER " + String(repeating: "Daily note paragraph three. ", count: 14)
        ].joined(separator: "\n\n")

        let lockState = LockedBoolBox(false)
        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            let url = req.url!
            if url.path == "/api/voice/transcribe" {
                return (
                    Data(try JSONSerialization.data(withJSONObject: ["text": longTranscript])),
                    Self.httpResponse(url: url, status: 200)
                )
            }
            if url.path == "/api/notes/vaults/daily-vault/capture" {
                let body = try JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]
                let captureID = body?["captureId"] as? String ?? ""
                if captureID.contains("-part-1-of-") {
                    // Lock right after part 1 saves, before part 2 is sent.
                    lockState.current = true
                }
                return (
                    Data("{\"ok\":true,\"path\":\"Daily/2026-12-26.md\",\"deduplicated\":false}".utf8),
                    Self.httpResponse(url: url, status: 200)
                )
            }
            return (Data(), Self.httpResponse(url: url, status: 404))
        }

        let uploader = MeetingRecorderUploader(
            store: store,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: ClosureHeadlessAppLockChecker { lockState.current },
            transcoder: FakeMeetingTranscoder { _ in (Data(repeating: 0x05, count: 32_000), 1_000) },
            maxCapturePartUTF16Length: 450
        )

        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected appLocked between multi-part daily captures")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .appLocked)
        }

        let paused = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(paused.state, .pendingUpload)
        XCTAssertEqual(paused.savedCapturePartCount, 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))

        // Unlock and finish remaining parts without re-sending part 1 or re-transcribing.
        lockState.current = false
        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertGreaterThanOrEqual(result.savedPartCount, 3)
        XCTAssertEqual(result.savedNotePath, "Daily/2026-12-26.md")
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))

        let transcribeReqs = recorder.all.filter { $0.url?.path == "/api/voice/transcribe" }
        XCTAssertEqual(transcribeReqs.count, 1)
        let captureReqs = recorder.all.filter { $0.url?.path == "/api/notes/vaults/daily-vault/capture" }
        XCTAssertEqual(captureReqs.count, result.savedPartCount)
        for req in captureReqs {
            let body = try JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]
            XCTAssertEqual(body?["target"] as? String, "daily")
            XCTAssertNil(body?["title"])
        }
    }

    #if canImport(UIKit)
    func testAVFoundationTranscoderDecodesValidCAFAndMarksCorruptUnfinalizedFileAsCorruptAudioSegment() async throws {
        // 1. Write a real short audio CAF file via AVAudioFile and prove AVFoundationMeetingAudioTranscoder decodes it cleanly.
        let goodCAFURL = tempRoot.appendingPathComponent("good-chunk.caf")
        let pcmFormat = try XCTUnwrap(
            AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 44_100, channels: 1, interleaved: false)
        )
        do {
            let audioFile = try AVAudioFile(
                forWriting: goodCAFURL,
                settings: [
                    AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                    AVSampleRateKey: 44_100,
                    AVNumberOfChannelsKey: 1,
                    AVEncoderBitRateKey: 64_000,
                ]
            )
            let frameCount: AVAudioFrameCount = 22_050 // 0.5 seconds
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frameCount))
            buffer.frameLength = frameCount
            if let channel = buffer.floatChannelData?[0] {
                for i in 0..<Int(frameCount) {
                    channel[i] = sinf(Float(i) * 2.0 * .pi * 440.0 / 44_100.0) * 0.2
                }
            }
            try audioFile.write(from: buffer)
        }

        let transcoder = AVFoundationMeetingAudioTranscoder()
        let decoded = try await transcoder.decodeToPCM16Mono16kHz(fileURL: goodCAFURL)
        XCTAssertGreaterThan(decoded.pcmData.count, 1_000)
        XCTAssertGreaterThan(decoded.durationMs, 100)

        // 2. Write a simulated un-finalized / corrupt M4A (missing moov atom) and prove transcoder throws .corruptAudioSegment.
        let corruptURL = tempRoot.appendingPathComponent("corrupt-unfinalized.m4a")
        try Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4D, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00]).write(to: corruptURL)
        do {
            _ = try await transcoder.decodeToPCM16Mono16kHz(fileURL: corruptURL)
            XCTFail("Expected corruptAudioSegment for un-finalized/corrupt audio file")
        } catch let error as MeetingRecorderError {
            guard case .corruptAudioSegment = error else {
                return XCTFail("Expected .corruptAudioSegment, got \(error)")
            }
        }

        // 2b. Unopenable/missing file must throw retryable .fileAccessUnavailable (NOT .corruptAudioSegment).
        let missingURL = tempRoot.appendingPathComponent("inaccessible-locked-chunk.caf")
        do {
            _ = try await transcoder.decodeToPCM16Mono16kHz(fileURL: missingURL)
            XCTFail("Expected fileAccessUnavailable when file cannot be opened")
        } catch let error as MeetingRecorderError {
            guard case .fileAccessUnavailable = error else {
                return XCTFail("Expected .fileAccessUnavailable, got \(error)")
            }
        }

        // 2c. Real header-only CAF file (opened for writing, zero audio frames written) must throw
        // `.emptyAudioSegment` (NOT `.corruptAudioSegment`), and uploading 1 good CAF + 1 header-only CAF
        // ingests the good chunk neutrally without placeholder noise and deletes both files after save!
        let headerOnlyCAFURL = tempRoot.appendingPathComponent("header-only.caf")
        do {
            _ = try AVAudioFile(
                forWriting: headerOnlyCAFURL,
                settings: [
                    AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                    AVSampleRateKey: 44_100,
                    AVNumberOfChannelsKey: 1,
                    AVEncoderBitRateKey: 64_000,
                ]
            )
        }
        let headerOnlyBytes = try Data(contentsOf: headerOnlyCAFURL)
        XCTAssertGreaterThan(headerOnlyBytes.count, 0, "Header-only CAF must be non-empty on disk")
        XCTAssertTrue(
            MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: Int64(headerOnlyBytes.count)),
            "Real header-only CAF (\(headerOnlyBytes.count) bytes) must fit strictly within maxHeaderOnlyFileBytes (\(MeetingEmptySegmentClassifier.maxHeaderOnlyFileBytes))"
        )
        do {
            _ = try await transcoder.decodeToPCM16Mono16kHz(fileURL: headerOnlyCAFURL)
            XCTFail("Expected emptyAudioSegment for header-only CAF with zero audio frames")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .emptyAudioSegment)
        }

        // 2d. Large (> maxHeaderOnlyFileBytes) CAF that still reports length == 0 MUST throw
        // `.corruptAudioSegment` (NOT `.emptyAudioSegment`) so multi-second damaged audio is
        // never silently dropped or auto-deleted!
        let largeZeroLengthCAFURL = tempRoot.appendingPathComponent("large-zero-length-damaged.caf")
        var paddedZeroLengthCAF = headerOnlyBytes
        paddedZeroLengthCAF.append(Data(repeating: 0x5A, count: Int(MeetingEmptySegmentClassifier.maxHeaderOnlyFileBytes) + 4096))
        try paddedZeroLengthCAF.write(to: largeZeroLengthCAFURL)
        XCTAssertFalse(MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: Int64(paddedZeroLengthCAF.count)))
        do {
            _ = try await transcoder.decodeToPCM16Mono16kHz(fileURL: largeZeroLengthCAFURL)
            XCTFail("Expected corruptAudioSegment for oversized (> limit) zero-length CAF")
        } catch let error as MeetingRecorderError {
            guard case .corruptAudioSegment = error else {
                return XCTFail("Expected .corruptAudioSegment for large zero-length CAF, got \(error)")
            }
        }

        // End-to-end uploader with real AVFoundation transcoder: 1 good CAF + 1 cleanly-closed header-only CAF!
        let emptyTestStore = MeetingRecorderStore(
            stagingDirectoryURL: stagingDir.appendingPathComponent("av-header-only", isDirectory: true)
        )
        let emptyBegun = try emptyTestStore.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Good Plus Header Only CAF",
            destination: .inboxNote,
            isLocked: false
        )
        try Data(contentsOf: goodCAFURL).write(to: emptyBegun.fileURL)
        let emptyRoll = try emptyTestStore.rolloverActiveChunk(
            sessionID: emptyBegun.session.id,
            chunkID: emptyBegun.chunk.id,
            durationSeconds: 120
        )
        guard case .continued(let emptyChunk1, let emptyChunk1URL) = emptyRoll else {
            return XCTFail("Expected chunk 1")
        }
        try headerOnlyBytes.write(to: emptyChunk1URL)
        _ = try emptyTestStore.stopSession(
            sessionID: emptyBegun.session.id,
            activeChunkID: emptyChunk1.id,
            elapsedChunkSeconds: 0.1
        )

        let emptyRecorder = RecordedMeetingRequests()
        let emptyUploader = MeetingRecorderUploader(
            store: emptyTestStore,
            transport: FakeMeetingHTTPTransport { req, _ in
                emptyRecorder.append(req)
                let url = req.url!
                if url.path == "/api/voice/transcribe" {
                    return (Data("{\"text\":\"Clean audio before empty tail.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                return (Data("{\"ok\":true,\"path\":\"Inbox/good-plus-empty.md\"}".utf8), Self.httpResponse(url: url, status: 201))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: transcoder
        )
        let emptyResult = try await emptyUploader.upload(sessionID: emptyBegun.session.id, profile: standaloneProfile)
        XCTAssertEqual(emptyResult.transcribedChunkCount, 1)
        XCTAssertEqual(emptyResult.emptyChunkCount, 1)
        XCTAssertEqual(emptyResult.unrecoverableChunkCount, 0)
        XCTAssertEqual(emptyResult.localAudioFilesDeleted, 2)
        let emptyCaptureReq = try XCTUnwrap(emptyRecorder.all.first { $0.url?.path == "/api/notes/vaults/v1/capture" })
        let emptyCaptureBody = try JSONSerialization.jsonObject(with: emptyCaptureReq.httpBody ?? Data()) as? [String: Any]
        let emptyStitched = emptyCaptureBody?["text"] as? String ?? ""
        XCTAssertTrue(emptyStitched.contains("Clean audio before empty tail."))
        XCTAssertFalse(emptyStitched.contains("unrecoverable"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: emptyBegun.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: emptyChunk1URL.path))

        // 3. End-to-end uploader run with the real AVFoundation transcoder: good CAF + corrupt crash-recovered chunk!
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Real AVFoundation Recovery",
            destination: .inboxNote,
            isLocked: false
        )
        try Data(contentsOf: goodCAFURL).write(to: begun.fileURL)
        let roll = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300
        )
        guard case .continued(_, let chunk1URL) = roll else {
            return XCTFail("Expected chunk 1")
        }
        try Data(contentsOf: corruptURL).write(to: chunk1URL)

        let relaunched = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let recorder = RecordedMeetingRequests()
        let uploader = MeetingRecorderUploader(
            store: relaunched,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorder.append(req)
                let url = req.url!
                if url.path == "/api/voice/transcribe" {
                    return (Data("{\"text\":\"Real CAF audio decoded cleanly.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                return (Data("{\"ok\":true,\"path\":\"Inbox/av-recovery.md\"}".utf8), Self.httpResponse(url: url, status: 201))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: transcoder
        )

        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.transcribedChunkCount, 1)
        XCTAssertEqual(result.unrecoverableChunkCount, 1)
        XCTAssertEqual(result.localAudioFilesDeleted, 2)
        let captureReq = try XCTUnwrap(recorder.all.first { $0.url?.path == "/api/notes/vaults/v1/capture" })
        let captureBody = try JSONSerialization.jsonObject(with: captureReq.httpBody ?? Data()) as? [String: Any]
        let text = captureBody?["text"] as? String ?? ""
        XCTAssertTrue(text.contains("Real CAF audio decoded cleanly."))
        XCTAssertTrue(text.contains("[audio segment 2 unrecoverable]"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))
    }
    #endif

    // MARK: - 14. Protected Data Availability, Retryable File Access & No-Decodable-Chunks Guard (Round 2 Finding 1)

    func testProtectedDataUnavailableBlocksUploadEvenWhenAppLockIsOffAndSucceedsAfterUnlock() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Pocket Walk Locked Phone",
            destination: .inboxNote,
            isLocked: false,
            now: t0
        )
        try Data(repeating: 0x31, count: 2048).write(to: begun.fileURL)
        let roll = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(300)
        )
        guard case .continued(let chunk1, let chunk1URL) = roll else {
            return XCTFail("Expected chunk 1")
        }
        try Data(repeating: 0x32, count: 2048).write(to: chunk1URL)
        _ = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk1.id,
            elapsedChunkSeconds: 90,
            now: t0.addingTimeInterval(390)
        )

        let protectedDataAvailable = LockedBoolBox(false)
        let transcoderCalls = LockedCounter()
        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            let url = req.url!
            if url.path == "/api/voice/transcribe" {
                let key = req.value(forHTTPHeaderField: "Idempotency-Key") ?? ""
                if key.hasSuffix("-chunk-0") {
                    // Simulate device locking again mid-upload right before chunk 1 opens!
                    protectedDataAvailable.current = false
                    return (Data("{\"text\":\"Chunk zero while unlocked.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                return (Data("{\"text\":\"Chunk one after second unlock.\"}".utf8), Self.httpResponse(url: url, status: 200))
            }
            return (Data("{\"ok\":true,\"path\":\"Inbox/pocket-walk.md\"}".utf8), Self.httpResponse(url: url, status: 201))
        }

        // App Lock is OFF (`locked: false`), simulating the default user config while the iPhone itself is locked!
        let uploader = MeetingRecorderUploader(
            store: store,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { _ in
                _ = transcoderCalls.next()
                return (Data(repeating: 0x05, count: 32_000), 1_000)
            },
            protectedDataChecker: ClosureProtectedDataAvailabilityChecker { protectedDataAvailable.current }
        )

        // While phone is locked: uploadAllPending does nothing, direct upload throws .protectedDataUnavailable,
        // ZERO transcoder calls, ZERO network requests, audio intact, session remains .pendingUpload.
        let batchWhileLocked = await uploader.uploadAllPending(for: standaloneProfile)
        XCTAssertTrue(batchWhileLocked.isEmpty)
        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected protectedDataUnavailable while device is locked")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .protectedDataUnavailable)
        }
        XCTAssertEqual(transcoderCalls.current, 0)
        XCTAssertEqual(recorder.all.count, 0)
        XCTAssertEqual(store.session(id: begun.session.id)?.state, .pendingUpload)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunk1URL.path))

        // Unlock #1: chunk 0 uploads, then phone locks right before chunk 1 -> pauses cleanly!
        protectedDataAvailable.current = true
        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected protectedDataUnavailable before chunk 1")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .protectedDataUnavailable)
        }
        XCTAssertEqual(transcoderCalls.current, 1)
        let pausedMid = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(pausedMid.state, .pendingUpload)
        XCTAssertEqual(pausedMid.transcribedChunkCount, 1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunk1URL.path))

        // Unlock #2: resumes from chunk 1, saves complete stitched note, deletes all audio!
        protectedDataAvailable.current = true
        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.transcribedChunkCount, 2)
        XCTAssertEqual(result.unrecoverableChunkCount, 0)
        XCTAssertEqual(result.localAudioFilesDeleted, 2)
        XCTAssertEqual(result.savedNotePath, "Inbox/pocket-walk.md")
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))
    }

    func testFileOpenAndPermissionErrorsAreRetryableEvenOnCrashRecoveredChunkAndKeepAudioIntact() async throws {
        // Simulate a crash-recovered chunk where opening the file fails with permission/Data Protection errors.
        let store1 = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        let begun = try store1.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Crash Recovered Locked File",
            destination: .inboxNote,
            isLocked: false
        )
        try Data(repeating: 0x51, count: 4096).write(to: begun.fileURL)
        // Relaunch without stopSession -> chunk 0 has recoveredFromCrash == true.
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        XCTAssertTrue(store.session(id: begun.session.id)?.chunks.first?.recoveredFromCrash == true)

        let retryableErrors: [Error] = [
            MeetingRecorderError.fileAccessUnavailable("completeUnlessOpen locked"),
            NSError(domain: NSCocoaErrorDomain, code: NSFileReadNoPermissionError),
            NSError(domain: NSPOSIXErrorDomain, code: Int(EPERM)),
            NSError(domain: NSOSStatusErrorDomain, code: -25308), // errSecInteractionNotAllowed
        ]

        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            let url = req.url!
            if url.path == "/api/voice/transcribe" {
                return (Data("{\"text\":\"Recovered after file became readable.\"}".utf8), Self.httpResponse(url: url, status: 200))
            }
            return (Data("{\"ok\":true,\"path\":\"Inbox/readable.md\"}".utf8), Self.httpResponse(url: url, status: 201))
        }

        for simulatedError in retryableErrors {
            let uploader = MeetingRecorderUploader(
                store: store,
                transport: transport,
                cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
                lockChecker: StaticHeadlessAppLockChecker(locked: false),
                transcoder: FakeMeetingTranscoder { _ in throw simulatedError }
            )
            do {
                _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
                XCTFail("Expected retryable fileAccessUnavailable error for \(simulatedError)")
            } catch let error as MeetingRecorderError {
                guard case .fileAccessUnavailable = error else {
                    return XCTFail("Expected .fileAccessUnavailable, got \(error)")
                }
            }
            let pending = try XCTUnwrap(store.session(id: begun.session.id))
            XCTAssertEqual(pending.state, .pendingUpload, "File access error must return session cleanly to .pendingUpload")
            XCTAssertEqual(pending.chunks[0].status, .staged, "Chunk must NOT be marked .unrecoverable on open/permission error")
            XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path), "Audio file must stay intact")
        }
        XCTAssertEqual(recorder.all.count, 0)

        // Once the file becomes readable, the exact same crash-recovered chunk transcribes and ingests cleanly!
        let workingUploader = MeetingRecorderUploader(
            store: store,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { _ in (Data(repeating: 0x05, count: 32_000), 1_000) }
        )
        let result = try await workingUploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.transcribedChunkCount, 1)
        XCTAssertEqual(result.unrecoverableChunkCount, 0)
        XCTAssertEqual(result.localAudioFilesDeleted, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
    }

    func testGenericNonCorruptionErrorOnCrashRecoveredChunkDoesNotMarkUnrecoverableOrDeleteAudio() async throws {
        let store1 = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let begun = try store1.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Generic Error On Crash Chunk",
            destination: .inboxNote,
            isLocked: false
        )
        try Data(repeating: 0x61, count: 2048).write(to: begun.fileURL)
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        XCTAssertTrue(store.session(id: begun.session.id)?.chunks.first?.recoveredFromCrash == true)

        let recorder = RecordedMeetingRequests()
        let uploader = MeetingRecorderUploader(
            store: store,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorder.append(req)
                return (Data(), Self.httpResponse(url: req.url!, status: 200))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { _ in
                throw NSError(domain: "TransientAudioEngineError", code: 42, userInfo: [NSLocalizedDescriptionKey: "Audio engine busy"])
            }
        )

        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected transcriptionFailed for non-corruption error")
        } catch let error as MeetingRecorderError {
            guard case .transcriptionFailed = error else {
                return XCTFail("Expected .transcriptionFailed, got \(error)")
            }
        }

        XCTAssertEqual(recorder.all.count, 0)
        let session = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(session.state, .failed)
        XCTAssertEqual(session.unrecoverableChunkCount, 0)
        XCTAssertEqual(session.chunks[0].status, .failed)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
    }

    func testSessionWithNoDecodableChunksRefusesPlaceholderOnlyIngestAndPreservesAudio() async throws {
        // Single crash-recovered chunk whose content is genuinely corrupt -> zero chunks decode!
        // Must NEVER save a placeholder-only note and must NEVER delete the audio file.
        let store1 = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let begun = try store1.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "All Segments Corrupt",
            destination: .inboxNote,
            isLocked: false
        )
        try Data("unrecoverable-garbage".utf8).write(to: begun.fileURL)
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        XCTAssertTrue(store.session(id: begun.session.id)?.chunks.first?.recoveredFromCrash == true)

        let recorder = RecordedMeetingRequests()
        let uploader = MeetingRecorderUploader(
            store: store,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorder.append(req)
                return (Data("{\"ok\":true,\"path\":\"Inbox/bad.md\"}".utf8), Self.httpResponse(url: req.url!, status: 201))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { _ in
                throw MeetingRecorderError.corruptAudioSegment("Corrupt audio header")
            }
        )

        // Attempt 1: refuses placeholder-only ingest, keeps audio on disk for export/discard.
        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected noDecodableAudio error when zero chunks decoded")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .noDecodableAudio)
        }

        XCTAssertEqual(recorder.all.count, 0, "Placeholder-only note must never be saved")
        let failed = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(failed.state, .failed)
        XCTAssertEqual(failed.lastError, MeetingRecorderError.noDecodableAudio.localizedDescription)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
        let exportable = try store.exportableChunkURLs(forSessionID: begun.session.id, isLocked: false)
        XCTAssertEqual(exportable.count, 1)

        // Attempt 2 (retry): still refuses placeholder-only ingest and preserves audio on disk!
        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected noDecodableAudio on retry too")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .noDecodableAudio)
        }
        XCTAssertEqual(recorder.all.count, 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
    }

    // MARK: - 15. Manifest Read Failure vs Decode Failure (Round 2 Finding 2)

    func testManifestReadFailureWhileProtectedDataUnavailableDefersReloadWithoutQuarantineOrOrphanSweep() throws {
        // Create a valid pending recording plus an extra directory to confirm orphan sweep is skipped.
        let initialStore = MeetingRecorderStore(stagingDirectoryURL: stagingDir)
        let begun = try initialStore.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Pending Recording Across Locked Launch",
            isLocked: false
        )
        let audioBytes = Data(repeating: 0x77, count: 4096)
        try audioBytes.write(to: begun.fileURL)
        _ = try initialStore.stopSession(
            sessionID: begun.session.id,
            activeChunkID: begun.chunk.id,
            elapsedChunkSeconds: 120
        )
        let originalManifestBytes = try Data(contentsOf: initialStore.manifestFileURL)
        let extraDir = stagingDir.appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
        try FileManager.default.createDirectory(at: extraDir, withIntermediateDirectories: true)

        // Sub-case A: Background launch while device is locked (`isProtectedDataAvailable == false`).
        let protectedAvailable = LockedBoolBox(false)
        let lockedStore = MeetingRecorderStore(
            stagingDirectoryURL: stagingDir,
            protectedDataChecker: ClosureProtectedDataAvailabilityChecker { protectedAvailable.current }
        )

        XCTAssertTrue(lockedStore.isManifestReadDeferred)
        XCTAssertNil(lockedStore.lastManifestQuarantineFileName, "Locked launch must NEVER quarantine manifest.json")
        XCTAssertTrue(lockedStore.quarantinedManifestURLs().isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: lockedStore.manifestFileURL.path))
        XCTAssertEqual(try Data(contentsOf: lockedStore.manifestFileURL), originalManifestBytes)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: extraDir.path), "Orphan sweep must be skipped when read is deferred")

        // Attempting to start a new session while manifest read is deferred must refuse rather than overwriting manifest.json.
        XCTAssertThrowsError(
            try lockedStore.beginSession(
                profileID: standaloneProfile.id,
                vaultID: "v1",
                title: "Must Not Overwrite Deferred Manifest",
                isLocked: false
            )
        ) { error in
            XCTAssertEqual(error as? MeetingRecorderError, .protectedDataUnavailable)
        }
        XCTAssertEqual(try Data(contentsOf: lockedStore.manifestFileURL), originalManifestBytes)

        // Device unlocks -> protectedDataDidBecomeAvailable triggers reloadIfManifestDeferred()!
        protectedAvailable.current = true
        XCTAssertTrue(lockedStore.reloadIfManifestDeferred())
        XCTAssertFalse(lockedStore.isManifestReadDeferred)
        XCTAssertNil(lockedStore.lastManifestQuarantineFileName)
        let restored = try XCTUnwrap(lockedStore.session(id: begun.session.id))
        XCTAssertEqual(restored.title, "Pending Recording Across Locked Launch")
        XCTAssertEqual(restored.state, .pendingUpload)
        XCTAssertEqual(try Data(contentsOf: begun.fileURL), audioBytes)

        // Sub-case B: Manifest READ throws NSFileReadNoPermissionError even when protectedDataChecker is true.
        let extraDir2 = stagingDir.appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
        try FileManager.default.createDirectory(at: extraDir2, withIntermediateDirectories: true)

        let failManifestRead = LockedBoolBox(true)
        let permissionFailStore = MeetingRecorderStore(
            stagingDirectoryURL: stagingDir,
            manifestDataReader: { url in
                if failManifestRead.current {
                    throw NSError(domain: NSCocoaErrorDomain, code: NSFileReadNoPermissionError)
                }
                return try Data(contentsOf: url)
            }
        )

        XCTAssertTrue(permissionFailStore.isManifestReadDeferred)
        XCTAssertNil(permissionFailStore.lastManifestQuarantineFileName, "Read permission error must NEVER quarantine manifest.json")
        XCTAssertTrue(permissionFailStore.quarantinedManifestURLs().isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: permissionFailStore.manifestFileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: extraDir2.path), "Orphan sweep must be skipped on manifest read failure")

        // Once readable, reloadIfManifestDeferred() restores the recording cleanly!
        failManifestRead.current = false
        XCTAssertTrue(permissionFailStore.reloadIfManifestDeferred())
        XCTAssertFalse(permissionFailStore.isManifestReadDeferred)
        XCTAssertEqual(permissionFailStore.session(id: begun.session.id)?.state, .pendingUpload)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
    }

    // MARK: - 16. Failed-Start Chunk Drop & Header-Only Empty Segment Handling (Round 3 Finding 1)

    func testFailedStartPathDropsHeaderOnlyChunkFileAndManifestEntryPreservingPriorSegments() throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        // Record chunk 0 cleanly and pause.
        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Resume During Phone Call",
            isLocked: false,
            now: t0
        )
        try Data(repeating: 0x11, count: 4096).write(to: begun.fileURL)
        _ = try store.pauseByUser(
            sessionID: begun.session.id,
            activeChunkID: begun.chunk.id,
            elapsedChunkSeconds: 95,
            now: t0.addingTimeInterval(95)
        )

        // 1. User taps Resume while phone call holds the audio session: prepareToRecord() writes
        // a non-empty header-only file, then record() fails -> discardFailedStartChunk drops it completely!
        let resumed = try store.resumeByUser(sessionID: begun.session.id, isLocked: false, now: t0.addingTimeInterval(120))
        try Data("CAF-header-only-stub".utf8).write(to: resumed.fileURL)
        XCTAssertTrue(FileManager.default.fileExists(atPath: resumed.fileURL.path))

        let afterResumeFail = try store.discardFailedStartChunk(
            sessionID: begun.session.id,
            chunkID: resumed.chunk.id,
            fallbackState: .pausedByUser,
            now: t0.addingTimeInterval(121)
        )
        XCTAssertEqual(afterResumeFail.state, .pausedByUser)
        XCTAssertEqual(afterResumeFail.chunks.count, 1)
        XCTAssertEqual(afterResumeFail.chunks[0].id, begun.chunk.id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: resumed.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))

        // 2. Resume succeeds, rolls over to chunk 2, and chunk 2 fails to start -> drop chunk 2!
        let resumed2 = try store.resumeByUser(sessionID: begun.session.id, isLocked: false, now: t0.addingTimeInterval(140))
        try Data(repeating: 0x22, count: 4096).write(to: resumed2.fileURL)
        let roll = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: resumed2.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(440)
        )
        guard case .continued(let chunk2, let chunk2URL) = roll else {
            return XCTFail("Expected rollover chunk 2")
        }
        try Data("CAF-header-only-rollover".utf8).write(to: chunk2URL)
        let afterRolloverFail = try store.discardFailedStartChunk(
            sessionID: begun.session.id,
            chunkID: chunk2.id,
            fallbackState: .pausedByUser,
            now: t0.addingTimeInterval(441)
        )
        XCTAssertEqual(afterRolloverFail.state, .pausedByUser)
        XCTAssertEqual(afterRolloverFail.chunks.count, 2)
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk2URL.path))

        // 3. Interruption restart fails -> drop unstarted chunk 3 and remain `.pausedByInterruption`.
        let resumed3 = try store.resumeByUser(sessionID: begun.session.id, isLocked: false, now: t0.addingTimeInterval(460))
        try Data(repeating: 0x33, count: 4096).write(to: resumed3.fileURL)
        _ = try store.handleInterruptionBegan(
            sessionID: begun.session.id,
            activeChunkID: resumed3.chunk.id,
            elapsedChunkSeconds: 45,
            now: t0.addingTimeInterval(505)
        )
        let intEnd = try store.handleInterruptionEnded(
            sessionID: begun.session.id,
            shouldResume: true,
            now: t0.addingTimeInterval(530)
        )
        guard case .resumed(let chunk4, let chunk4URL) = intEnd else {
            return XCTFail("Expected interruption resume chunk")
        }
        try Data("CAF-header-only-interruption".utf8).write(to: chunk4URL)
        let afterIntFail = try store.discardFailedStartChunk(
            sessionID: begun.session.id,
            chunkID: chunk4.id,
            fallbackState: .pausedByInterruption,
            now: t0.addingTimeInterval(531)
        )
        XCTAssertEqual(afterIntFail.state, .pausedByInterruption)
        XCTAssertEqual(afterIntFail.chunks.count, 3)
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk4URL.path))

        // Stopping preserves all 3 good chunks with zero header-only leftovers in the persisted manifest.
        let stopped = try XCTUnwrap(
            try store.stopSession(
                sessionID: begun.session.id,
                activeChunkID: nil,
                elapsedChunkSeconds: 0,
                now: t0.addingTimeInterval(540)
            )
        )
        XCTAssertEqual(stopped.chunks.count, 3)
        let reloaded = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        XCTAssertEqual(reloaded.session(id: begun.session.id)?.chunks.count, 3)
    }

    func testGoodChunkPlusHeaderOnlyEmptyChunkUploadsGoodChunkOmitsEmptyNeutrallyAndDeletesBothOnlyAfterIngest() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        let t0 = Date(timeIntervalSince1970: 1_750_000_000)

        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Good Segment Plus Header Only",
            destination: .inboxNote,
            isLocked: false,
            now: t0
        )
        try Data(repeating: 0xAA, count: 4096).write(to: begun.fileURL)
        let roll1 = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 300,
            now: t0.addingTimeInterval(300)
        )
        guard case .continued(let chunk1, let chunk1URL) = roll1 else {
            return XCTFail("Expected chunk 1")
        }
        try Data("header-only-caf".utf8).write(to: chunk1URL)
        let roll2 = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: chunk1.id,
            durationSeconds: 0.1,
            now: t0.addingTimeInterval(300.1)
        )
        guard case .continued(let chunk2, let chunk2URL) = roll2 else {
            return XCTFail("Expected chunk 2")
        }
        try Data("zero-pcm-header".utf8).write(to: chunk2URL)
        _ = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk2.id,
            elapsedChunkSeconds: 0.1,
            now: t0.addingTimeInterval(300.2)
        )

        // All 3 chunks are cleanly closed (`recoveredFromCrash == false`).
        XCTAssertTrue(store.session(id: begun.session.id)?.chunks.allSatisfy { !$0.recoveredFromCrash } == true)

        let captureAttempts = LockedCounter()
        let recorder = RecordedMeetingRequests()
        let transport = FakeMeetingHTTPTransport { req, _ in
            recorder.append(req)
            let url = req.url!
            if url.path == "/api/voice/transcribe" {
                return (Data("{\"text\":\"Full discussion from segment one.\"}".utf8), Self.httpResponse(url: url, status: 200))
            }
            if url.path == "/api/notes/vaults/v1/capture" {
                if captureAttempts.next() == 1 {
                    // Fail Notes ingest on attempt 1 to prove empty chunks are NOT deleted before confirmed save!
                    return (Data("{\"error\":{\"message\":\"Server busy\"}}".utf8), Self.httpResponse(url: url, status: 503))
                }
                return (Data("{\"ok\":true,\"path\":\"Inbox/good-plus-empty.md\"}".utf8), Self.httpResponse(url: url, status: 201))
            }
            return (Data(), Self.httpResponse(url: url, status: 404))
        }

        // Chunk 1 throws `.emptyAudioSegment`, chunk 2 returns clean empty PCM `(Data(), 0)`.
        let transcoder = FakeMeetingTranscoder { fileURL in
            if fileURL.lastPathComponent == chunk1.fileName {
                throw MeetingRecorderError.emptyAudioSegment
            }
            if fileURL.lastPathComponent == chunk2.fileName {
                return (Data(), 0)
            }
            return (Data(repeating: 0x05, count: 32_000), 1_000)
        }

        let uploader = MeetingRecorderUploader(
            store: store,
            transport: transport,
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: transcoder
        )

        // Attempt 1 fails on /capture -> verify empty chunk files were NOT deleted early!
        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected notesSaveFailed on attempt 1")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .notesSaveFailed("Server busy"))
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunk1URL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunk2URL.path))
        let midSession = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(midSession.transcribedChunkCount, 1)
        XCTAssertEqual(midSession.emptyChunkCount, 2)

        // Attempt 2 succeeds -> good chunk ingests cleanly without placeholder noise, and ALL 3 files delete together!
        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.transcribedChunkCount, 1)
        XCTAssertEqual(result.emptyChunkCount, 2)
        XCTAssertEqual(result.unrecoverableChunkCount, 0)
        XCTAssertEqual(result.localAudioFilesDeleted, 3)
        XCTAssertEqual(result.savedNotePath, "Inbox/good-plus-empty.md")

        let transcribeReqs = recorder.all.filter { $0.url?.path == "/api/voice/transcribe" }
        XCTAssertEqual(transcribeReqs.count, 1, "Empty segments must not be uploaded to /api/voice/transcribe")

        let captureReq = try XCTUnwrap(recorder.all.last { $0.url?.path == "/api/notes/vaults/v1/capture" })
        let captureBody = try JSONSerialization.jsonObject(with: captureReq.httpBody ?? Data()) as? [String: Any]
        let stitched = captureBody?["text"] as? String ?? ""
        XCTAssertTrue(stitched.contains("Full discussion from segment one."))
        XCTAssertFalse(stitched.contains("unrecoverable"), "Empty segments must be omitted neutrally without placeholder noise")
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk2URL.path))
        XCTAssertNil(store.session(id: begun.session.id))
    }

    func testSessionOfOnlyEmptyChunksRefusesIngestAndStaysPendingWithAudioIntact() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Only Empty Header Segments",
            destination: .inboxNote,
            isLocked: false
        )
        try Data("header-only-0".utf8).write(to: begun.fileURL)
        let roll = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 0.1
        )
        guard case .continued(let chunk1, let chunk1URL) = roll else {
            return XCTFail("Expected chunk 1")
        }
        try Data("header-only-1".utf8).write(to: chunk1URL)
        _ = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk1.id,
            elapsedChunkSeconds: 0.1
        )

        let recorder = RecordedMeetingRequests()
        let uploader = MeetingRecorderUploader(
            store: store,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorder.append(req)
                return (Data("{\"ok\":true,\"path\":\"Inbox/never.md\"}".utf8), Self.httpResponse(url: req.url!, status: 201))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { _ in
                throw MeetingRecorderError.emptyAudioSegment
            }
        )

        // Attempt 1: refuses ingest, makes ZERO network calls, keeps session pending/failed & preserves audio!
        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected noDecodableAudio when every chunk is empty")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .noDecodableAudio)
        }
        XCTAssertEqual(recorder.all.count, 0)
        let failed = try XCTUnwrap(store.session(id: begun.session.id))
        XCTAssertEqual(failed.state, .failed)
        XCTAssertEqual(failed.emptyChunkCount, 2)
        XCTAssertEqual(failed.transcribedChunkCount, 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunk1URL.path))

        // Attempt 2: still refuses ingest and preserves all audio files on disk!
        do {
            _ = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
            XCTFail("Expected noDecodableAudio on retry too")
        } catch let error as MeetingRecorderError {
            XCTAssertEqual(error, .noDecodableAudio)
        }
        XCTAssertEqual(recorder.all.count, 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunk1URL.path))
    }

    // MARK: - 17. Header-Only Classifier Boundary & Oversized Zero-Frame Protection (Round 4 Finding 1)

    func testEmptySegmentClassifierBoundary() {
        let limit = MeetingEmptySegmentClassifier.maxHeaderOnlyFileBytes
        XCTAssertEqual(limit, 32 * 1024)
        XCTAssertFalse(MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: -1))
        XCTAssertTrue(MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: 0))
        XCTAssertTrue(MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: 28_672))
        XCTAssertTrue(MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: limit))
        XCTAssertFalse(MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: limit + 1))
        XCTAssertFalse(MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: 2_400_000))
    }

    func testLargeZeroFrameSegmentTreatedAsCorruptKeepingNonCrashAudioAndAddingPlaceholderForCrashRecovered() async throws {
        let oversizedBytes = Data(repeating: 0x4E, count: Int(MeetingEmptySegmentClassifier.maxHeaderOnlyFileBytes) + 8192)
        XCTAssertFalse(MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: Int64(oversizedBytes.count)))

        // Sub-case A: Cleanly closed (`recoveredFromCrash == false`) oversized chunk reporting zero frames
        // MUST fail the session with `.corruptAudioSegment`, keep ALL audio intact, and NOT save a note.
        let nonCrashDir = stagingDir.appendingPathComponent("oversized-non-crash", isDirectory: true)
        let nonCrashStore = MeetingRecorderStore(stagingDirectoryURL: nonCrashDir, chunkDurationSeconds: 300)
        let begunA = try nonCrashStore.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Oversized Non-Crash Damaged Chunk",
            destination: .inboxNote,
            isLocked: false
        )
        try Data(repeating: 0x11, count: 4096).write(to: begunA.fileURL)
        let rollA = try nonCrashStore.rolloverActiveChunk(
            sessionID: begunA.session.id,
            chunkID: begunA.chunk.id,
            durationSeconds: 300
        )
        guard case .continued(let chunkA1, let chunkA1URL) = rollA else {
            return XCTFail("Expected chunk A1")
        }
        try oversizedBytes.write(to: chunkA1URL)
        _ = try nonCrashStore.stopSession(
            sessionID: begunA.session.id,
            activeChunkID: chunkA1.id,
            elapsedChunkSeconds: 240
        )

        let recorderA = RecordedMeetingRequests()
        let uploaderA = MeetingRecorderUploader(
            store: nonCrashStore,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorderA.append(req)
                let url = req.url!
                if url.path == "/api/voice/transcribe" {
                    return (Data("{\"text\":\"Chunk zero good audio.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                return (Data("{\"ok\":true,\"path\":\"Inbox/should-not-save.md\"}".utf8), Self.httpResponse(url: url, status: 201))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { fileURL in
                if fileURL.lastPathComponent == chunkA1.fileName {
                    throw MeetingRecorderError.emptyAudioSegment
                }
                return (Data(repeating: 0x05, count: 32_000), 1_000)
            }
        )

        do {
            _ = try await uploaderA.upload(sessionID: begunA.session.id, profile: standaloneProfile)
            XCTFail("Expected corruptAudioSegment when oversized non-crash chunk reports zero frames")
        } catch let error as MeetingRecorderError {
            guard case .corruptAudioSegment = error else {
                return XCTFail("Expected .corruptAudioSegment, got \(error)")
            }
        }
        XCTAssertFalse(recorderA.all.contains { ($0.url?.path ?? "").contains("/capture") })
        let failedA = try XCTUnwrap(nonCrashStore.session(id: begunA.session.id))
        XCTAssertEqual(failedA.state, .failed)
        XCTAssertEqual(failedA.emptyChunkCount, 0)
        XCTAssertEqual(failedA.unrecoverableChunkCount, 0)
        XCTAssertEqual(failedA.chunks[1].status, .failed)
        XCTAssertTrue(FileManager.default.fileExists(atPath: begunA.fileURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunkA1URL.path))

        // Also test clean `(Data(), 0)` return on an oversized non-crash chunk -> must ALSO fail as `.corruptAudioSegment`!
        let uploaderAZeroPCM = MeetingRecorderUploader(
            store: nonCrashStore,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorderA.append(req)
                return (Data("{\"ok\":true,\"path\":\"Inbox/never.md\"}".utf8), Self.httpResponse(url: req.url!, status: 201))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { fileURL in
                if fileURL.lastPathComponent == chunkA1.fileName {
                    return (Data(), 0)
                }
                return (Data(repeating: 0x05, count: 32_000), 1_000)
            }
        )
        do {
            _ = try await uploaderAZeroPCM.upload(sessionID: begunA.session.id, profile: standaloneProfile)
            XCTFail("Expected corruptAudioSegment when oversized non-crash chunk returns empty PCM")
        } catch let error as MeetingRecorderError {
            guard case .corruptAudioSegment = error else {
                return XCTFail("Expected .corruptAudioSegment, got \(error)")
            }
        }
        XCTAssertTrue(FileManager.default.fileExists(atPath: chunkA1URL.path))

        // Sub-case B: Crash-recovered (`recoveredFromCrash == true`) oversized chunk reporting zero frames
        // MUST be marked `.unrecoverable` (emitting visible "[audio segment 2 unrecoverable]" marker, NOT `.empty`).
        let crashDir = stagingDir.appendingPathComponent("oversized-crash", isDirectory: true)
        let crashStore1 = MeetingRecorderStore(stagingDirectoryURL: crashDir, chunkDurationSeconds: 300)
        let begunB = try crashStore1.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Oversized Crash-Recovered Chunk",
            destination: .inboxNote,
            isLocked: false
        )
        try Data(repeating: 0x22, count: 4096).write(to: begunB.fileURL)
        let rollB = try crashStore1.rolloverActiveChunk(
            sessionID: begunB.session.id,
            chunkID: begunB.chunk.id,
            durationSeconds: 300
        )
        guard case .continued(let chunkB1, let chunkB1URL) = rollB else {
            return XCTFail("Expected chunk B1")
        }
        // Leave chunk B1 `.recording` (crash!) with > 8 KiB on disk.
        try oversizedBytes.write(to: chunkB1URL)

        let crashStore = MeetingRecorderStore(stagingDirectoryURL: crashDir, chunkDurationSeconds: 300)
        XCTAssertTrue(crashStore.session(id: begunB.session.id)?.chunks[1].recoveredFromCrash == true)

        let recorderB = RecordedMeetingRequests()
        let uploaderB = MeetingRecorderUploader(
            store: crashStore,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorderB.append(req)
                let url = req.url!
                if url.path == "/api/voice/transcribe" {
                    return (Data("{\"text\":\"First five minutes intact.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                return (Data("{\"ok\":true,\"path\":\"Inbox/crash-oversized.md\"}".utf8), Self.httpResponse(url: url, status: 201))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { fileURL in
                if fileURL.lastPathComponent == chunkB1.fileName {
                    throw MeetingRecorderError.emptyAudioSegment
                }
                return (Data(repeating: 0x05, count: 32_000), 1_000)
            }
        )

        let resultB = try await uploaderB.upload(sessionID: begunB.session.id, profile: standaloneProfile)
        XCTAssertEqual(resultB.transcribedChunkCount, 1)
        XCTAssertEqual(resultB.unrecoverableChunkCount, 1)
        XCTAssertEqual(resultB.emptyChunkCount, 0)
        XCTAssertEqual(resultB.localAudioFilesDeleted, 2)

        let captureReqB = try XCTUnwrap(recorderB.all.first { $0.url?.path == "/api/notes/vaults/v1/capture" })
        let bodyB = try JSONSerialization.jsonObject(with: captureReqB.httpBody ?? Data()) as? [String: Any]
        let stitchedB = bodyB?["text"] as? String ?? ""
        XCTAssertTrue(stitchedB.contains("First five minutes intact."))
        XCTAssertTrue(stitchedB.contains("[audio segment 2 unrecoverable]"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: begunB.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunkB1URL.path))
    }

    func testPreExistingFailedSessionWithGenuineHeaderOnlyChunkResolvesAsEmptyAndIngestsOnRetry() async throws {
        let store = MeetingRecorderStore(stagingDirectoryURL: stagingDir, chunkDurationSeconds: 300)
        let begun = try store.beginSession(
            profileID: standaloneProfile.id,
            vaultID: "v1",
            title: "Previously Failed With Header-Only Chunk",
            destination: .inboxNote,
            isLocked: false
        )
        try Data(repeating: 0x33, count: 4096).write(to: begun.fileURL)
        let roll = try store.rolloverActiveChunk(
            sessionID: begun.session.id,
            chunkID: begun.chunk.id,
            durationSeconds: 180
        )
        guard case .continued(let chunk1, let chunk1URL) = roll else {
            return XCTFail("Expected chunk 1")
        }
        // Genuine header-only file (4 KiB <= 8 KiB ceiling).
        try Data(repeating: 0x00, count: 4096).write(to: chunk1URL)
        _ = try store.stopSession(
            sessionID: begun.session.id,
            activeChunkID: chunk1.id,
            elapsedChunkSeconds: 0.1
        )
        // Simulate session left in `.failed` state by an older build on chunk 1.
        store.recordChunkFailed(
            sessionID: begun.session.id,
            chunkID: chunk1.id,
            error: "Recorded audio segment contains no audio frames."
        )
        XCTAssertEqual(store.session(id: begun.session.id)?.state, .failed)
        XCTAssertEqual(store.session(id: begun.session.id)?.chunks[1].status, .failed)

        let recorder = RecordedMeetingRequests()
        let uploader = MeetingRecorderUploader(
            store: store,
            transport: FakeMeetingHTTPTransport { req, _ in
                recorder.append(req)
                let url = req.url!
                if url.path == "/api/voice/transcribe" {
                    return (Data("{\"text\":\"Good segment recovered on retry.\"}".utf8), Self.httpResponse(url: url, status: 200))
                }
                return (Data("{\"ok\":true,\"path\":\"Inbox/recovered-failed.md\"}".utf8), Self.httpResponse(url: url, status: 201))
            },
            cookieProvider: StaticMeetingCookieProvider(header: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            transcoder: FakeMeetingTranscoder { fileURL in
                if fileURL.lastPathComponent == chunk1.fileName {
                    throw MeetingRecorderError.emptyAudioSegment
                }
                return (Data(repeating: 0x05, count: 32_000), 1_000)
            }
        )

        let result = try await uploader.upload(sessionID: begun.session.id, profile: standaloneProfile)
        XCTAssertEqual(result.transcribedChunkCount, 1)
        XCTAssertEqual(result.emptyChunkCount, 1)
        XCTAssertEqual(result.unrecoverableChunkCount, 0)
        XCTAssertEqual(result.localAudioFilesDeleted, 2)

        let captureReq = try XCTUnwrap(recorder.all.first { $0.url?.path == "/api/notes/vaults/v1/capture" })
        let body = try JSONSerialization.jsonObject(with: captureReq.httpBody ?? Data()) as? [String: Any]
        let stitched = body?["text"] as? String ?? ""
        XCTAssertTrue(stitched.contains("Good segment recovered on retry."))
        XCTAssertFalse(stitched.contains("unrecoverable"))
        XCTAssertFalse(FileManager.default.fileExists(atPath: begun.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: chunk1URL.path))
    }
}
