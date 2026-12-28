import Foundation
import XCTest
@testable import PocketAgentCore

final class MacPaidExtensionsTests: XCTestCase {
    // MARK: - Helpers

    private func makeTempPaths() throws -> (paths: AppGroupPaths, cleanup: () -> Void) {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("MacPaidExtensionsTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return (AppGroupPaths(rootURL: dir), { try? FileManager.default.removeItem(at: dir) })
    }

    private final class MockTransport: HeadlessHTTPTransport, @unchecked Sendable {
        private let lock = NSLock()
        private(set) var requests: [URLRequest] = []
        let handler: @Sendable (URLRequest, OriginGuard) throws -> (Data, HTTPURLResponse)

        init(handler: @escaping @Sendable (URLRequest, OriginGuard) throws -> (Data, HTTPURLResponse)) {
            self.handler = handler
        }

        var recordedCount: Int {
            lock.lock()
            defer { lock.unlock() }
            return requests.count
        }

        private func record(_ request: URLRequest) {
            lock.lock()
            requests.append(request)
            lock.unlock()
        }

        func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
            record(request)
            return try handler(request, originGuard)
        }

        func streamSSE(
            for request: URLRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: @Sendable (String) -> Bool
        ) async throws -> HTTPURLResponse {
            fatalError("Unexpected SSE request in widget test")
        }
    }

    private struct StaticCookieProvider: SessionCookieProvider, Sendable {
        let cookie: String?
        func cookieHeader(for url: URL) async -> String? { cookie }
    }

    // MARK: - 1. Identifiers & Closed Pinned Shortcut Policy (Refuses Approve/Deny)

    func testIdentifiersAndPinnedShortcutAllowlistRefusesApproveDeny() throws {
        XCTAssertEqual(MacPaidExtensionIdentifiers.widgetsBundleID, "com.shifamily.pocketagent.macos.widgets")
        XCTAssertEqual(MacPaidExtensionIdentifiers.shareBundleID, "com.shifamily.pocketagent.macos.share")
        XCTAssertEqual(MacPaidExtensionIdentifiers.statusWidgetKind, "com.shifamily.pocketagent.macos.status")
        XCTAssertEqual(
            MacPaidExtensionIdentifiers.supportedWidgetFamilies,
            ["systemSmall", "systemMedium", "systemLarge"]
        )

        // Strict 4-case allowlist succeeds.
        XCTAssertEqual(MacWidgetPinnedShortcutPolicy.resolve(rawValue: "none"), .allowed(.none))
        XCTAssertEqual(MacWidgetPinnedShortcutPolicy.resolve(rawValue: "open-approvals"), .allowed(.openApprovals))
        XCTAssertEqual(MacWidgetPinnedShortcutPolicy.resolve(rawValue: "open_daily_note"), .allowed(.openDailyNote))
        XCTAssertEqual(MacWidgetPinnedShortcutPolicy.resolve(rawValue: "OpenInkNotebook"), .allowed(.openInkNotebook))

        // Approve, Deny, and any mutating/destructive strings MUST be explicitly refused.
        let forbiddenActions = [
            "approve",
            "deny",
            "allow",
            "reject",
            "approve-all",
            "approval-allow",
            "approval-deny",
            "auto-approve",
            "resolve-approval",
            "run-shell",
            "execute-command",
            "kill-session",
            "delete-server",
            "skip-permissions",
        ]
        for raw in forbiddenActions {
            let resolved = MacWidgetPinnedShortcutPolicy.resolve(rawValue: raw)
            XCTAssertTrue(resolved.isRefusedUnsafeAction, "Expected unsafe action '\(raw)' to be refused, got \(resolved)")
            XCTAssertEqual(resolved.shortcutOrNone, .none)
        }

        // Unknown arbitrary values fail closed to .none.
        let unknown = MacWidgetPinnedShortcutPolicy.resolve(rawValue: "custom-route-123")
        XCTAssertEqual(unknown, .unknown("custom-route-123"))
        XCTAssertEqual(unknown.shortcutOrNone, .none)

        // Safe widget deep links allow read/open/capture actions only.
        XCTAssertTrue(MacWidgetPinnedShortcutPolicy.isSafeWidgetDeepLink(WidgetDeepLinks.nativeCaptureURL()))
        XCTAssertTrue(MacWidgetPinnedShortcutPolicy.isSafeWidgetDeepLink(WidgetDeepLinks.agentsURL()))
        XCTAssertTrue(MacWidgetPinnedShortcutPolicy.isSafeWidgetDeepLink(WidgetDeepLinks.dailyNoteURL()))
        XCTAssertTrue(MacWidgetPinnedShortcutPolicy.isSafeWidgetDeepLink(WidgetDeepLinks.inkNotebookURL()))
        XCTAssertTrue(MacWidgetPinnedShortcutPolicy.isSafeWidgetDeepLink(WidgetDeepLinks.inboxURL()))

        // Disallowed / external / voice / onboarding URLs are rejected for desktop widgets.
        XCTAssertFalse(MacWidgetPinnedShortcutPolicy.isSafeWidgetDeepLink(URL(string: "https://example.com")!))
        XCTAssertFalse(MacWidgetPinnedShortcutPolicy.isSafeWidgetDeepLink(URL(string: "pocketagent://connect?url=https://evil.example")!))
        XCTAssertFalse(MacWidgetPinnedShortcutPolicy.isSafeWidgetDeepLink(WidgetDeepLinks.voiceURL()))
        XCTAssertFalse(MacWidgetPinnedShortcutPolicy.isSafeWidgetDeepLink(URL(string: "pocketagent://meeting-recorder")!))
    }

    // MARK: - 2. Widget Display Model (Counts Only, Fail-Closed While Locked/Signed Out)

    func testWidgetDisplayModelShowsCountsOnlineAndFailsClosedWhenLockedOrSignedOut() {
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let profileID = UUID()
        let liveSnapshot = WidgetSummarySnapshot(
            profileID: profileID,
            serverName: "Prod Hub",
            serverKind: .hub,
            reachability: .online,
            pendingApprovals: 2,
            activeAgents: 5,
            activeCodingAgents: 3,
            activePocketAgents: 2,
            unreadCount: 4,
            queuedCount: 1,
            onlineHosts: 2,
            totalHosts: 3,
            ciRunningCount: 0,
            ciPassedCount: 4,
            ciFailedCount: 1,
            ciStatusKnown: true,
            ciFetchedAt: now,
            fetchedAt: now
        )
        let config = WidgetStatusConfiguration(pinnedShortcut: .openDailyNote)

        // Online + unlocked: counts only, pinned shortcut active, zero approve/deny actions.
        let onlineModel = MacWidgetDisplayModel(snapshot: liveSnapshot, configuration: config, isLocked: false)
        XCTAssertFalse(onlineModel.isRestricted)
        XCTAssertTrue(onlineModel.showsCounts)
        XCTAssertEqual(onlineModel.serverTitle, "Prod Hub")
        XCTAssertEqual(onlineModel.pendingApprovals, 2)
        XCTAssertEqual(onlineModel.activeAgents, 5)
        XCTAssertEqual(onlineModel.activeCodingAgents, 3)
        XCTAssertEqual(onlineModel.activePocketAgents, 2)
        XCTAssertEqual(onlineModel.hostSummaryLabel, "2/3 hosts")
        XCTAssertEqual(onlineModel.ciSummaryLabel, "1 CI failed")
        XCTAssertTrue(onlineModel.ciHasFailure)
        XCTAssertTrue(onlineModel.allowsPinnedShortcutTap)
        XCTAssertEqual(onlineModel.defaultTapURL, WidgetDeepLinks.dailyNoteURL())
        XCTAssertEqual(onlineModel.quickCaptureURL, WidgetDeepLinks.nativeCaptureURL())
        XCTAssertEqual(
            onlineModel.allowedActions,
            [.refreshSummary, .openAgents, .openQuickCapture, .openPinnedShortcut(.openDailyNote)]
        )

        // Locked: hides ALL counts AND redacts server title even if snapshot had non-zero counts.
        let lockedModel = MacWidgetDisplayModel(snapshot: liveSnapshot, configuration: config, isLocked: true)
        XCTAssertTrue(lockedModel.isRestricted)
        XCTAssertFalse(lockedModel.showsCounts)
        XCTAssertEqual(lockedModel.reachability, .locked)
        XCTAssertEqual(lockedModel.serverTitle, "PocketAgent")
        XCTAssertNil(lockedModel.pendingApprovals)
        XCTAssertNil(lockedModel.activeAgents)
        XCTAssertNil(lockedModel.activeCodingAgents)
        XCTAssertNil(lockedModel.activePocketAgents)
        XCTAssertNil(lockedModel.hostSummaryLabel)
        XCTAssertNil(lockedModel.ciSummaryLabel)
        XCTAssertFalse(lockedModel.ciHasFailure)
        XCTAssertFalse(lockedModel.allowsPinnedShortcutTap)
        XCTAssertEqual(lockedModel.defaultTapURL, WidgetDeepLinks.agentsURL())
        XCTAssertEqual(lockedModel.restrictedHeadline, "PocketAgent Locked")

        // Signed out: hides ALL counts and disables pinned shortcut tap.
        let unauthSnap = WidgetSummarySnapshot(
            profileID: profileID,
            serverName: "Prod Hub",
            serverKind: .hub,
            reachability: .unauthenticated,
            pendingApprovals: 9, // Even if somehow populated, model must refuse to display counts
            activeAgents: 7,
            fetchedAt: now
        )
        let unauthModel = MacWidgetDisplayModel(snapshot: unauthSnap, configuration: config, isLocked: false)
        XCTAssertTrue(unauthModel.isRestricted)
        XCTAssertFalse(unauthModel.showsCounts)
        XCTAssertNil(unauthModel.pendingApprovals)
        XCTAssertNil(unauthModel.activeAgents)
        XCTAssertFalse(unauthModel.allowsPinnedShortcutTap)
        XCTAssertEqual(unauthModel.restrictedHeadline, "Sign in required")

        // Unconfigured: hides ALL counts.
        let unconfiguredModel = MacWidgetDisplayModel(
            snapshot: WidgetSummaryMapper.unconfigured(at: now),
            configuration: config,
            isLocked: false
        )
        XCTAssertTrue(unconfiguredModel.isRestricted)
        XCTAssertFalse(unconfiguredModel.showsCounts)
        XCTAssertNil(unconfiguredModel.pendingApprovals)
        XCTAssertEqual(unconfiguredModel.restrictedHeadline, "Connect a server")
    }

    func testSharedWidgetSyncPlannerFailsClosedAcrossTransitions() throws {
        let now = Date(timeIntervalSince1970: 1_750_000_000)
        let profileA = try ServerProfile(name: "Server A", urlString: "https://a.example.com", kind: .standalone)
        let profileB = try ServerProfile(name: "Server B", urlString: "https://b.example.com", kind: .standalone)
        let liveA = WidgetSummarySnapshot(
            profileID: profileA.id,
            serverName: profileA.name,
            serverKind: .standalone,
            reachability: .online,
            pendingApprovals: 3,
            activeAgents: 2,
            fetchedAt: now
        )

        // Locked always produces redacted locked snapshot with zero counts.
        let locked = MacSharedWidgetSyncPlanner.snapshotToPersist(
            candidate: liveA,
            activeProfile: profileA,
            isLocked: true,
            isAuthenticated: true,
            now: now
        )
        XCTAssertEqual(locked.reachability, .locked)
        XCTAssertEqual(locked.serverName, "PocketAgent")
        XCTAssertEqual(locked.pendingApprovals, 0)
        XCTAssertEqual(locked.activeAgents, 0)

        // Signed out produces unauthenticated with zero counts.
        let signedOut = MacSharedWidgetSyncPlanner.snapshotToPersist(
            candidate: liveA,
            activeProfile: profileA,
            isLocked: false,
            isAuthenticated: false,
            now: now
        )
        XCTAssertEqual(signedOut.reachability, .unauthenticated)
        XCTAssertEqual(signedOut.pendingApprovals, 0)

        // Server mismatch never leaks Server A's counts onto Server B.
        let switched = MacSharedWidgetSyncPlanner.snapshotToPersist(
            candidate: liveA,
            activeProfile: profileB,
            isLocked: false,
            isAuthenticated: true,
            now: now
        )
        XCTAssertEqual(switched.profileID, profileB.id)
        XCTAssertEqual(switched.reachability, .offline)
        XCTAssertEqual(switched.pendingApprovals, 0)

        // No active server produces unconfigured.
        let empty = MacSharedWidgetSyncPlanner.snapshotToPersist(
            candidate: liveA,
            activeProfile: nil,
            isLocked: false,
            isAuthenticated: true,
            now: now
        )
        XCTAssertEqual(empty.reachability, .unconfigured)
    }

    // MARK: - 3. Share Extension Access Policy, Finder File Validation & Draft Queueing

    func testShareExtensionAccessPolicyFailsClosedWhenLockedSignedOutOrMTLS() throws {
        let profile = try ServerProfile(name: "Mac Hub", urlString: "https://hub.example.com", kind: .hub)

        // Locked refuses network, queue writes, and server metadata disclosure.
        let locked = MacShareExtensionPolicy.evaluateAccess(
            isLocked: true,
            activeProfile: profile,
            hasSessionCookie: true
        )
        XCTAssertFalse(locked.allowsNetworkRequests)
        XCTAssertFalse(locked.allowsQueueSubmission)
        XCTAssertFalse(locked.revealsServerMetadata)
        if case .lockedRefused(_, let url) = locked {
            XCTAssertEqual(url, WidgetDeepLinks.agentsURL())
        } else {
            XCTFail("Expected .lockedRefused, got \(locked)")
        }

        // Unconfigured refuses submission and guides to open PocketAgent.
        let unconfigured = MacShareExtensionPolicy.evaluateAccess(
            isLocked: false,
            activeProfile: nil,
            hasSessionCookie: false
        )
        XCTAssertFalse(unconfigured.allowsNetworkRequests)
        XCTAssertFalse(unconfigured.allowsQueueSubmission)
        XCTAssertFalse(unconfigured.revealsServerMetadata)

        // mTLS required without extension Keychain access fails fast with Open App handoff.
        let mtlsBlocked = MacShareExtensionPolicy.evaluateAccess(
            isLocked: false,
            activeProfile: profile,
            hasSessionCookie: true,
            profileUsesMTLS: true,
            hasLocalMTLSIdentity: false
        )
        XCTAssertFalse(mtlsBlocked.allowsNetworkRequests)
        XCTAssertFalse(mtlsBlocked.allowsQueueSubmission)
        if case .mtlsRequiresMainApp(_, let url) = mtlsBlocked {
            XCTAssertEqual(url, WidgetDeepLinks.nativeCaptureURL())
        } else {
            XCTFail("Expected .mtlsRequiresMainApp, got \(mtlsBlocked)")
        }

        // Signed out disables network requests but permits offline queuing.
        let signedOut = MacShareExtensionPolicy.evaluateAccess(
            isLocked: false,
            activeProfile: profile,
            hasSessionCookie: false
        )
        XCTAssertFalse(signedOut.allowsNetworkRequests)
        XCTAssertTrue(signedOut.allowsQueueSubmission)
        XCTAssertTrue(signedOut.revealsServerMetadata)

        // Unlocked + cookie + (mTLS satisfied) -> readyOnline.
        let online = MacShareExtensionPolicy.evaluateAccess(
            isLocked: false,
            activeProfile: profile,
            hasSessionCookie: true,
            profileUsesMTLS: true,
            hasLocalMTLSIdentity: true
        )
        XCTAssertEqual(online, .readyOnline)
        XCTAssertTrue(online.allowsNetworkRequests)
        XCTAssertTrue(online.allowsQueueSubmission)
    }

    func testShareExtensionFileValidationRejectsDirectoriesOversizedAndSanitizesNames() {
        // Finder folder rejected cleanly with warning.
        let dirResult = MacShareExtensionPolicy.validateLocalFile(
            fileName: "ProjectFolder",
            byteCount: 0,
            isDirectory: true,
            mimeType: nil
        )
        if case .rejectedDirectory(let name, let warning) = dirResult {
            XCTAssertEqual(name, "ProjectFolder")
            XCTAssertTrue(warning.contains("folder"))
        } else {
            XCTFail("Expected .rejectedDirectory, got \(dirResult)")
        }

        // Oversized file (> 20 MiB) rejected before reading bytes into memory.
        let bigResult = MacShareExtensionPolicy.validateLocalFile(
            fileName: "recording.mov",
            byteCount: SharePayloadExtractor.maxAttachmentBytes + 1,
            isDirectory: false,
            mimeType: "video/quicktime"
        )
        if case .rejectedTooLarge(let name, let warning) = bigResult {
            XCTAssertEqual(name, "recording.mov")
            XCTAssertTrue(warning.contains("20 MB"))
        } else {
            XCTFail("Expected .rejectedTooLarge, got \(bigResult)")
        }

        // Unreadable file rejected cleanly.
        let unreadable = MacShareExtensionPolicy.validateLocalFile(
            fileName: "missing.pdf",
            byteCount: nil,
            isDirectory: false,
            mimeType: "application/pdf"
        )
        if case .rejectedUnreadable = unreadable {
            // expected
        } else {
            XCTFail("Expected .rejectedUnreadable, got \(unreadable)")
        }

        // Valid Finder file sanitizes path traversal and defaults blank MIME cleanly.
        let valid = MacShareExtensionPolicy.validateLocalFile(
            fileName: "../../secret/report.pdf",
            byteCount: 4096,
            isDirectory: false,
            mimeType: "application/pdf"
        )
        if case .accepted(let input) = valid {
            XCTAssertEqual(input.fileName, "report.pdf")
            XCTAssertEqual(input.mimeType, "application/pdf")
            XCTAssertEqual(input.byteCount, 4096)
            XCTAssertTrue(input.isPDF)
        } else {
            XCTFail("Expected .accepted, got \(valid)")
        }
    }

    func testShareDraftBuilderValidatesAndQueuesIntoOfflineCaptureQueueStore() throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }

        let profile = try ServerProfile(name: "Studio Mac", urlString: "https://studio.example.com", kind: .standalone)
        let imageData = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        let attInput = ShareAttachmentInput(fileName: "screenshot.png", mimeType: "image/png", byteCount: imageData.count)
        let attPayload = CaptureAttachmentPayload(fileName: "screenshot.png", mimeType: "image/png", data: imageData)
        let payload = SharePayloadExtractor.extract(
            urls: ["https://docs.example.com/guide"],
            texts: ["Key paragraph"],
            attachments: [attInput],
            suggestedTitle: "Guide Screenshot"
        )

        // Refuses while locked.
        let lockedDraft = MacShareExtensionPolicy.buildCaptureDraft(
            accessState: .lockedRefused(message: "Locked", handoffURL: WidgetDeepLinks.agentsURL()),
            profile: profile,
            hostID: nil,
            vaultID: "v1",
            plannerChatID: nil,
            destination: .dailyNote,
            payload: payload,
            titleText: "Guide",
            noteText: "Check this",
            attachments: [attPayload]
        )
        XCTAssertEqual(lockedDraft, .failure(.locked))

        // Refuses attachments on .notesClip (unsupported destination).
        let clipWithAtt = MacShareExtensionPolicy.buildCaptureDraft(
            accessState: .readyOnline,
            profile: profile,
            hostID: nil,
            vaultID: "v1",
            plannerChatID: nil,
            destination: .notesClip,
            payload: payload,
            titleText: "Guide",
            noteText: "",
            attachments: [attPayload]
        )
        if case .failure(.attachmentsUnsupported) = clipWithAtt {
            // expected
        } else {
            XCTFail("Expected .attachmentsUnsupported, got \(clipWithAtt)")
        }

        // Signed-out queue-only build succeeds and enqueues into OfflineCaptureQueueStore with macos- prefix.
        let captureUUID = UUID()
        let draftResult = MacShareExtensionPolicy.buildCaptureDraft(
            captureUUID: captureUUID,
            accessState: .signedOutQueueOnly(message: "Sign in", handoffURL: WidgetDeepLinks.agentsURL()),
            profile: profile,
            hostID: nil,
            vaultID: "v1",
            plannerChatID: nil,
            destination: .dailyNote,
            payload: payload,
            titleText: "Guide Screenshot",
            noteText: "Review tomorrow",
            attachments: [attPayload]
        )
        let draft = try draftResult.get()
        XCTAssertEqual(draft.captureID, "macos-\(captureUUID.uuidString.lowercased())")
        XCTAssertEqual(draft.originSerialized, "https://studio.example.com")
        XCTAssertEqual(draft.serverLabel, "Studio Mac")
        XCTAssertEqual(draft.attachments.count, 1)

        let queueStore = OfflineCaptureQueueStore(paths: paths)
        let enqueued = queueStore.enqueue(draft)
        if case .enqueued(let item) = enqueued {
            XCTAssertEqual(item.captureID, draft.captureID)
            XCTAssertEqual(item.attachments.count, 1)
            XCTAssertEqual(queueStore.pendingCount(forProfileID: profile.id), 1)
        } else {
            XCTFail("Expected .enqueued, got \(enqueued)")
        }

        // Duplicate share deduplicates cleanly.
        let dup = queueStore.enqueue(draft)
        if case .deduplicated = dup {
            XCTAssertEqual(queueStore.pendingCount(forProfileID: profile.id), 1)
        } else {
            XCTFail("Expected .deduplicated, got \(dup)")
        }
    }

    // MARK: - 4. App Group Zero-Sensitive-Content Privacy Audit & Fail-Closed Coordinator Flow

    func testAppGroupSharedFilesContainZeroSecretsLogsTranscriptsOrChatTitles() async throws {
        let (paths, cleanup) = try makeTempPaths()
        defer { cleanup() }

        let profile = try ServerProfile(name: "Home Hub", urlString: "https://hub.example.com", kind: .hub)
        try SharedServerSnapshotStore(paths: paths).save(
            SharedServerSnapshot(profiles: [profile], activeProfileID: profile.id, mtlsProfileIDs: [profile.id])
        )
        try SharedCaptureHintsStore(paths: paths).save(
            SharedCaptureHints(
                profileID: profile.id,
                hosts: [SharedHostHint(id: "h1", label: "Workstation", isDefault: true, enabled: true)],
                vaultsByHost: ["h1": [SharedVaultHint(id: "v1", name: "Notes")]],
                lastHostID: "h1",
                lastVaultID: "v1",
                lastDestination: .dailyNote
            )
        )
        try SharedAppLockStateStore(paths: paths).save(SharedAppLockState(isEnabled: true, isLocked: false))
        _ = SharedPendingLaunchStore(paths: paths).saveIfAllowed(WidgetDeepLinks.nativeCaptureURL())

        let summaryJSON = """
        {
          "totals": {
            "needYou": 1,
            "running": 2,
            "unread": 0,
            "idle": 1,
            "queued": 0,
            "byKind": {
              "coding": { "needYou": 1, "running": 1, "unread": 0, "idle": 1 },
              "pocket": { "needYou": 0, "running": 1, "unread": 0 }
            }
          },
          "hosts": [
            { "hostId": "h1", "label": "Workstation", "online": true, "platform": "darwin", "status": "ok", "fetchedAt": 1750000000000 }
          ],
          "computedAt": 1750000000000
        }
        """
        let transport = MockTransport { req, _ in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
            return (Data(summaryJSON.utf8), resp)
        }

        let coordinator = WidgetSummaryRefreshCoordinator(
            paths: paths,
            cookieProvider: StaticCookieProvider(cookie: "pocketagent_hub_sid=super-secret-cookie"),
            transport: transport,
            minimumRefreshInterval: 15
        )

        let outcome = await coordinator.refreshManual(now: Date(timeIntervalSince1970: 1_750_000_000))
        guard case .refreshed = outcome else {
            return XCTFail("Expected .refreshed, got \(outcome)")
        }

        // Audit every persisted JSON file inside App Group paths.
        let persistedFiles: [URL] = [
            paths.serverSnapshotURL,
            paths.captureHintsURL,
            paths.appLockStateURL,
            paths.widgetSnapshotURL,
            paths.widgetRefreshStateURL,
            paths.pendingLaunchURL,
        ]
        for fileURL in persistedFiles {
            let data = try Data(contentsOf: fileURL)
            let violations = MacAppGroupPrivacyAudit.forbiddenKeyPaths(in: data)
            XCTAssertTrue(
                violations.isEmpty,
                "Forbidden sensitive keys found in \(fileURL.lastPathComponent): \(violations)"
            )
            let rawText = String(decoding: data, as: UTF8.self)
            XCTAssertFalse(
                rawText.contains("super-secret-cookie"),
                "Session cookie leaked into App Group file \(fileURL.lastPathComponent)"
            )
        }

        // Verify the audit helper itself catches forbidden keys if ever introduced.
        let tainted = Data("""
        {
          "serverName": "Test",
          "cookieHeader": "pocketagent_sid=abc",
          "nested": { "chatTitles": ["Private chat"], "terminalLogs": ["$ env"] }
        }
        """.utf8)
        let caught = MacAppGroupPrivacyAudit.forbiddenKeyPaths(in: tainted)
        XCTAssertEqual(caught, ["cookieHeader", "nested.chatTitles", "nested.terminalLogs"])
    }
}
