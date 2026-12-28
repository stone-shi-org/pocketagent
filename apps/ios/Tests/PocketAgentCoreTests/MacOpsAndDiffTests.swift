import Foundation
@testable import PocketAgentCore
import XCTest

// MARK: - Deterministic Stubs (Zero Network, Strictly In-Memory)

private final class StubMacDiffService: DiffViewerService, @unchecked Sendable {
    private let lock = NSLock()
    var diffCallCount = 0
    var artifactsCallCount = 0
    var diffDelayNs: UInt64 = 0
    var diffResult: Result<SessionDiffResponseDTO, Error> = .success(SessionDiffResponseDTO(
        cwd: "/srv/repo",
        status: "M Sources/App.swift",
        files: [SessionDiffStatusFileDTO(path: "Sources/App.swift", code: "M", status: "modified", unstaged: true, additions: 1, deletions: 1)],
        diff: """
        diff --git a/Sources/App.swift b/Sources/App.swift
        --- a/Sources/App.swift
        +++ b/Sources/App.swift
        @@ -1,3 +1,3 @@
         import Foundation
        -let greeting = "old"
        +let greeting = "new"
         print(greeting)
        """,
        truncated: false
    ))
    var artifactsResult: Result<(supported: Bool, items: [DiffViewerArtifactItem]), Error> = .success((
        supported: true,
        items: [
            DiffViewerArtifactItem(
                name: "report.md",
                size: 512,
                modifiedAtMs: 1_700_000_000_000,
                kind: "markdown",
                summary: "Build summary",
                scratch: false,
                mimeType: "text/markdown",
                fileURLString: "https://hub.example.com/h/h1/api/sessions/s-1/artifacts/file?name=report.md"
            ),
        ]
    ))

    func fetchDiff(
        profile: ServerProfile,
        request: DiffViewerOpenRequest,
        maxChars: Int
    ) async throws -> SessionDiffResponseDTO {
        let delay = lock.withLock { () -> UInt64 in
            diffCallCount += 1
            return diffDelayNs
        }
        if delay > 0 {
            try? await Task.sleep(nanoseconds: delay)
        }
        return try lock.withLock { diffResult }.get()
    }

    func fetchArtifacts(
        profile: ServerProfile,
        request: DiffViewerOpenRequest
    ) async throws -> (supported: Bool, items: [DiffViewerArtifactItem]) {
        lock.withLock { artifactsCallCount += 1 }
        return try lock.withLock { artifactsResult }.get()
    }
}

private final class StubM1EFileBrowserService: NativeFileBrowserService, @unchecked Sendable {
    private let lock = NSLock()
    var listCalls = 0
    var readCalls = 0

    func listFiles(
        profile: ServerProfile,
        source: FileBrowserSource,
        dirPath: String,
        recursive: Bool,
        limit: Int
    ) async throws -> WorkspaceFileListResponseDTO {
        lock.withLock { listCalls += 1 }
        return WorkspaceFileListResponseDTO(
            cwd: "/srv/repo",
            path: dirPath,
            entries: [
                WorkspaceFileEntryDTO(path: "README.md", name: "README.md", kind: .file, size: 120, extension: "md"),
            ],
            truncated: false
        )
    }

    func readFile(
        profile: ServerProfile,
        source: FileBrowserSource,
        filePath: String,
        maxBytes: Int
    ) async throws -> WorkspaceFilePreviewResponseDTO {
        lock.withLock { readCalls += 1 }
        return WorkspaceFilePreviewResponseDTO(
            cwd: "/srv/repo",
            path: filePath,
            name: (filePath as NSString).lastPathComponent,
            size: 12,
            language: "markdown",
            content: "# Secret Doc\n",
            truncated: false,
            lineCount: 1,
            mtimeMs: 1_700_000_000_000
        )
    }
}

private final class StubM1EOpsService: NativeOpsService, @unchecked Sendable {
    private let lock = NSLock()
    var sendFailureCalls = 0
    var triggerRunCalls = 0
    var toggleCalls: [(String, Bool)] = []

    func fetchCiBuilds(profile: ServerProfile, hostID: String?) async throws -> [OpsCiBuildWatchItem] {
        [OpsCiBuildWatchItem(watchID: "w-1", hostID: hostID, repoName: "repo", branch: "main", sha: "abcdef12", state: .failed)]
    }

    func fetchCiBuildLogs(
        profile: ServerProfile,
        hostID: String?,
        watchID: String,
        buildKey: String?,
        maxLines: Int
    ) async throws -> CiBuildLogsResponseDTO {
        CiBuildLogsResponseDTO(
            watchId: watchID,
            buildKey: buildKey ?? "PROJ-1",
            kind: "forgejo",
            state: .failed,
            repoName: "repo",
            branch: "main",
            sha: "abcdef12",
            ciUrl: nil,
            jobs: ["test"],
            logs: "step 1 ok\nerror: unit test failed\n",
            truncated: false,
            lineCount: 2,
            byteCount: 34,
            fetchedAt: 1_700_000_000_000
        )
    }

    func sendCiFailureToAgent(
        profile: ServerProfile,
        hostID: String?,
        watchID: String,
        buildKey: String?
    ) async throws -> CiSendFailureOutcomeDTO {
        lock.withLock { sendFailureCalls += 1 }
        return try JSONDecoder().decode(
            CiSendFailureOutcomeDTO.self,
            from: Data("""
            {"ok":true,"watchId":"\(watchID)","buildKey":"PROJ-1","chatKind":"session","sessionId":"s-1","chatId":null,"resumed":false,"delivery":"sent","position":null,"truncated":false,"lineCount":2,"byteCount":34,"jobs":["test"]}
            """.utf8)
        )
    }

    func fetchCronJobs(profile: ServerProfile, hostID: String?) async throws -> [OpsCronJobItem] {
        [OpsCronJobItem(
            id: "cron-1",
            name: "Nightly Audit",
            enabled: true,
            cronExpr: "0 2 * * *",
            timeZone: "UTC",
            cwd: "/srv/repo",
            workspaceLabel: "repo",
            agent: "claude",
            agentDisplayName: "Claude",
            skipPermissionsEnabled: true
        )]
    }

    func fetchCronJobRuns(profile: ServerProfile, hostID: String?, jobID: String, limit: Int) async throws -> [OpsCronRunItem] {
        []
    }

    func setCronJobEnabled(profile: ServerProfile, hostID: String?, jobID: String, enabled: Bool) async throws -> OpsCronJobItem {
        lock.withLock { toggleCalls.append((jobID, enabled)) }
        return OpsCronJobItem(
            id: jobID,
            name: "Nightly Audit",
            enabled: enabled,
            cronExpr: "0 2 * * *",
            timeZone: "UTC",
            cwd: "/srv/repo",
            workspaceLabel: "repo",
            agent: "claude",
            agentDisplayName: "Claude",
            skipPermissionsEnabled: true
        )
    }

    func triggerCronJobRun(profile: ServerProfile, hostID: String?, jobID: String) async throws -> OpsCronRunItem {
        lock.withLock { triggerRunCalls += 1 }
        return OpsCronRunItem(
            id: "run-1",
            jobId: jobID,
            jobName: "Nightly Audit",
            agent: "claude",
            status: "starting",
            trigger: "manual",
            scheduledFor: 0,
            startedAt: 1_700_000_000_000
        )
    }

    func fetchWebhooks(profile: ServerProfile, hostID: String?) async throws -> [OpsWebhookItem] {
        [OpsWebhookItem(
            id: "wh-1",
            name: "Forgejo Push",
            slug: "forgejo-push",
            enabled: true,
            type: "generic",
            deliveryPath: "/api/hooks/forgejo-push",
            authMode: "hmac"
        )]
    }

    func fetchWebhookDeliveries(profile: ServerProfile, hostID: String?, webhookID: String, limit: Int) async throws -> [OpsWebhookDeliveryItem] {
        []
    }
}

// MARK: - PA-421 macOS M1E Tests

final class MacOpsAndDiffTests: XCTestCase {
    private func makeProfile(kind: ServerKind = .hub) throws -> ServerProfile {
        try ServerProfile(
            name: kind == .hub ? "Home Hub" : "Local Server",
            urlString: "https://hub.example.com",
            kind: kind
        )
    }

    // MARK: - Capabilities & Deep Links

    func testMacOSDefaultCapabilitiesAdvertiseDiffViewerAndQuickLook() {
        let caps = BridgeCapabilities.macOSDefault()
        XCTAssertTrue(caps.diffViewer)
        XCTAssertTrue(caps.quickLook)
        XCTAssertTrue(caps.attentionInbox)
        XCTAssertTrue(caps.commandPalette)
        XCTAssertTrue(caps.multiWindow)
        XCTAssertFalse(caps.apns)
        XCTAssertFalse(caps.liveActivities)
    }

    func testDiffDeepLinkParsesAndDefersWhileLocked() throws {
        let url = try XCTUnwrap(URL(string: "pocketagent://diff?session=sess-99&host=h1&path=src/app.swift&tab=artifacts&kind=session&transport=terminal"))
        guard case .openDiffViewer(let req)? = PocketAgentDeepLink.parse(url) else {
            return XCTFail("Expected .openDiffViewer")
        }
        XCTAssertEqual(req.sessionId, "sess-99")
        XCTAssertEqual(req.hostId, "h1")
        XCTAssertEqual(req.initialPath, "src/app.swift")
        XCTAssertEqual(req.initialTab, .artifacts)
        XCTAssertEqual(req.kind, .session)
        XCTAssertEqual(req.transport, .terminal)

        XCTAssertEqual(
            AppLockPolicy.evaluate(deepLink: .openDiffViewer(req), isLocked: true),
            .deferUntilUnlocked
        )
        XCTAssertEqual(
            AppLockPolicy.evaluate(bridgeMessage: .openDiffViewer(req), isLocked: true),
            .deny
        )
        let qlReq = QuickLookRequest(
            requestId: "req-1",
            url: "https://hub.example.com/api/sessions/s1/artifacts/file?name=a.pdf",
            filename: "a.pdf",
            mimeType: "application/pdf"
        )
        XCTAssertEqual(
            AppLockPolicy.evaluate(bridgeMessage: .openQuickLook(qlReq), isLocked: true),
            .deny
        )

        // Path traversal is rejected.
        let badURL = try XCTUnwrap(URL(string: "pocketagent://diff?session=s1&path=../secret.env"))
        XCTAssertNil(PocketAgentDeepLink.parse(badURL))
    }

    // MARK: - MacDiffViewerStore

    @MainActor
    func testMacDiffViewerStoreLoadsCachesPlannerSkipsDiffAndWipes() async throws {
        let profile = try makeProfile(kind: .hub)
        let service = StubMacDiffService()
        let store = MacDiffViewerStore(service: service)
        let req = DiffViewerOpenRequest(sessionId: "s-1", hostId: "h1", kind: .session, initialTab: .diff)

        await store.load(profile: profile, request: req, forceRefresh: false)
        XCTAssertEqual(service.diffCallCount, 1)
        XCTAssertEqual(service.artifactsCallCount, 1)
        XCTAssertEqual(store.document.files.count, 1)
        XCTAssertEqual(store.document.totalAdditions, 1)
        XCTAssertEqual(store.document.totalDeletions, 1)
        XCTAssertEqual(store.artifacts.count, 1)
        XCTAssertTrue(store.artifactsSupported)
        XCTAssertEqual(store.cachedEntryCount, 1)

        // Second load without forceRefresh hits memory cache.
        await store.load(profile: profile, request: req, forceRefresh: false)
        XCTAssertEqual(service.diffCallCount, 1)
        XCTAssertEqual(service.artifactsCallCount, 1)

        // Planner chat skips fetchDiff and loads artifacts only.
        let plannerReq = DiffViewerOpenRequest(sessionId: "chat-1", hostId: "h1", kind: .plannerChat, initialTab: .artifacts)
        await store.load(profile: profile, request: plannerReq, forceRefresh: true)
        XCTAssertEqual(service.diffCallCount, 1)
        XCTAssertEqual(service.artifactsCallCount, 2)
        XCTAssertTrue(store.document.files.isEmpty)
        XCTAssertEqual(store.artifacts.count, 1)
        XCTAssertEqual(store.cachedEntryCount, 2)
        store.clearAll()
        XCTAssertEqual(store.cachedEntryCount, 0)

        // Lifecycle wipes clear state and memory cache immediately.
        for lifecycle in ["lock", "logout", "switch", "delete", "clear"] {
            store.setLocked(false)
            store.setAuthenticated(true)
            await store.load(profile: profile, request: req, forceRefresh: true)
            XCTAssertEqual(store.document.files.count, 1)
            XCTAssertEqual(store.cachedEntryCount, 1)

            switch lifecycle {
            case "lock": store.setLocked(true)
            case "logout": store.setAuthenticated(false)
            case "switch": store.handleServerSwitched()
            case "delete": store.handleServerDeleted()
            default: store.clearAll()
            }

            XCTAssertTrue(store.document.files.isEmpty, "diff must wipe on \(lifecycle)")
            XCTAssertTrue(store.artifacts.isEmpty, "artifacts must wipe on \(lifecycle)")
            XCTAssertEqual(store.cwd, "", "cwd must wipe on \(lifecycle)")
            XCTAssertEqual(store.cachedEntryCount, 0, "cache must wipe on \(lifecycle)")
        }

        // Loading while locked performs zero network requests.
        let callsBeforeLocked = service.diffCallCount
        store.setLocked(true)
        await store.load(profile: profile, request: req, forceRefresh: true)
        XCTAssertEqual(service.diffCallCount, callsBeforeLocked)
    }

    @MainActor
    func testMacDiffViewerStoreDiscardsStaleResponseWhenLockedMidFlight() async throws {
        let profile = try makeProfile()
        let service = StubMacDiffService()
        service.diffDelayNs = 80_000_000
        let store = MacDiffViewerStore(service: service)
        let req = DiffViewerOpenRequest(sessionId: "s-1", hostId: "h1", kind: .session)

        let task = Task {
            await store.load(profile: profile, request: req, forceRefresh: true)
        }
        try? await Task.sleep(nanoseconds: 15_000_000)
        store.setLocked(true)
        await task.value

        XCTAssertTrue(store.isLocked)
        XCTAssertTrue(store.document.files.isEmpty)
        XCTAssertEqual(store.cachedEntryCount, 0)
    }

    @MainActor
    func testMacDiffViewerStoreMarksRequiresWebLoginOnSignedOut() async throws {
        let profile = try makeProfile()
        let service = StubMacDiffService()
        service.diffResult = .failure(DiffViewerClientError.signedOut)
        service.artifactsResult = .failure(DiffViewerClientError.signedOut)
        let store = MacDiffViewerStore(service: service)
        let req = DiffViewerOpenRequest(sessionId: "s-1", kind: .session)

        await store.load(profile: profile, request: req, forceRefresh: true)
        XCTAssertTrue(store.requiresWebLogin)
        XCTAssertNotNil(store.diffError)
        XCTAssertEqual(store.cachedEntryCount, 0)
    }

    // MARK: - MacOpsPolicy Routing, Selection & Quick Look

    func testFileBrowserRequestResolution() {
        let coding = FastPathTargetSelection.codingSession(
            sessionID: "s-1",
            hostID: "h1",
            title: "Build",
            agentDisplayName: "Claude",
            cwd: "/srv/repo",
            isLive: true
        )
        let codingReq = MacOpsPolicy.resolveFileBrowserRequest(for: coding)
        XCTAssertEqual(codingReq?.source.askAgentSessionID, "s-1")
        XCTAssertEqual(codingReq?.source.askAgentTransport, .structured)
        XCTAssertEqual(codingReq?.source.hostID, "h1")

        let terminal = FastPathTargetSelection.terminalSession(
            sessionID: "s-2",
            hostID: nil,
            title: "zsh",
            agentDisplayName: "Shell",
            cwd: "/srv/repo",
            isLive: true
        )
        let termReq = MacOpsPolicy.resolveFileBrowserRequest(for: terminal)
        XCTAssertEqual(termReq?.source.askAgentSessionID, "s-2")
        XCTAssertEqual(termReq?.source.askAgentTransport, .terminal)

        let planner = FastPathTargetSelection.plannerChat(
            chatID: "p-1",
            hostID: nil,
            title: "Plan",
            workspaceName: "Default"
        )
        XCTAssertNil(MacOpsPolicy.resolveFileBrowserRequest(for: planner))

        // Project prefers live structured session over live terminal session.
        let project = FleetProjectItem(
            cwd: "/srv/app",
            name: "app",
            workspaceLabel: "app",
            hostID: "h2",
            chats: [
                FleetProjectChatRef(id: "c1", sessionID: "s-dead", title: "Old", agentDisplayName: "Claude", transport: .structured, isLive: false, isBusy: false, cwd: "/srv/app"),
                FleetProjectChatRef(id: "c2", sessionID: "s-term", title: "sh", agentDisplayName: "Shell", transport: .terminal, isLive: true, isBusy: false, cwd: "/srv/app"),
                FleetProjectChatRef(id: "c3", sessionID: "s-live", title: "Fix", agentDisplayName: "Claude", transport: .structured, isLive: true, isBusy: false, cwd: "/srv/app"),
            ]
        )
        let projReq = MacOpsPolicy.resolveFileBrowserRequest(for: project)
        XCTAssertEqual(projReq?.source.askAgentSessionID, "s-live")
        XCTAssertEqual(projReq?.source.askAgentTransport, .structured)
        XCTAssertEqual(projReq?.source.hostID, "h2")

        // Mission Control card.
        let card = MissionControlCard(
            kind: .terminalSession,
            itemID: "s-mc",
            hostID: "h1",
            title: "Runner",
            agentDisplayName: "Shell",
            cwd: "/srv/repo"
        )
        let cardReq = MacOpsPolicy.resolveFileBrowserRequest(for: card)
        XCTAssertEqual(cardReq?.source.askAgentSessionID, "s-mc")
        XCTAssertEqual(cardReq?.source.askAgentTransport, .terminal)

        // URL fallback when Fast-Path is off.
        let webURL = URL(string: "https://hub.example.com/#/h/h3/s/sess-7")
        let diffFromWeb = MacOpsPolicy.resolveDiffRequest(
            fromInspectorURL: webURL,
            selectedTarget: coding,
            isShowingNativeFastPath: false
        )
        XCTAssertEqual(diffFromWeb?.sessionId, "sess-7")
        XCTAssertEqual(diffFromWeb?.hostId, "h3")

        let filesFromWeb = MacOpsPolicy.resolveFileBrowserRequest(
            fromInspectorURL: webURL,
            selectedTarget: coding,
            isShowingNativeFastPath: false
        )
        XCTAssertEqual(filesFromWeb?.source.askAgentSessionID, "sess-7")
        XCTAssertEqual(filesFromWeb?.source.hostID, "h3")

        // When Fast-Path is active, selectedTarget takes precedence.
        let diffFromNative = MacOpsPolicy.resolveDiffRequest(
            fromInspectorURL: webURL,
            selectedTarget: coding,
            isShowingNativeFastPath: true
        )
        XCTAssertEqual(diffFromNative?.sessionId, "s-1")
    }

    func testHunkStepLineSelectionAndTerminalAskAgentGuard() {
        XCTAssertNil(MacOpsPolicy.stepHunkIndex(current: 0, delta: 1, count: 0))
        XCTAssertEqual(MacOpsPolicy.stepHunkIndex(current: 0, delta: -1, count: 3), 2)
        XCTAssertEqual(MacOpsPolicy.stepHunkIndex(current: 2, delta: 1, count: 3), 0)
        XCTAssertEqual(MacOpsPolicy.stepHunkIndex(current: 1, delta: 1, count: 3), 2)

        let first = MacOpsPolicy.nextLineSelection(currentStart: nil, currentEnd: nil, tappedLine: 10, extendRange: false)
        XCTAssertEqual(first.start, 10)
        XCTAssertNil(first.end)

        let toggledOff = MacOpsPolicy.nextLineSelection(currentStart: 10, currentEnd: nil, tappedLine: 10, extendRange: false)
        XCTAssertNil(toggledOff.start)
        XCTAssertNil(toggledOff.end)

        let range = MacOpsPolicy.nextLineSelection(currentStart: 10, currentEnd: nil, tappedLine: 18, extendRange: false)
        XCTAssertEqual(range.start, 10)
        XCTAssertEqual(range.end, 18)

        let capped = MacOpsPolicy.nextLineSelection(currentStart: 10, currentEnd: nil, tappedLine: 250, extendRange: true, maxSpan: 80)
        XCTAssertEqual(capped.start, 10)
        XCTAssertEqual(capped.end, 90)

        let activeTerm = FastPathTargetSelection.terminalSession(
            sessionID: "s-term",
            hostID: "h1",
            title: "zsh",
            agentDisplayName: "Shell",
            cwd: "/repo",
            isLive: true
        )
        let matching = DiffViewerAskAgentPayload(sessionId: "s-term", hostId: "h1", kind: .session, filePath: "a.swift", lineNumber: 3, promptText: "hi")
        let wrongHost = DiffViewerAskAgentPayload(sessionId: "s-term", hostId: "h2", kind: .session, filePath: "a.swift", lineNumber: 3, promptText: "hi")
        let plannerPayload = DiffViewerAskAgentPayload(sessionId: "s-term", hostId: "h1", kind: .plannerChat, filePath: "a.swift", lineNumber: 3, promptText: "hi")

        XCTAssertTrue(MacOpsPolicy.shouldAcceptAskAgentForTerminal(payload: matching, activeTarget: activeTerm, isLocked: false))
        XCTAssertFalse(MacOpsPolicy.shouldAcceptAskAgentForTerminal(payload: matching, activeTarget: activeTerm, isLocked: true))
        XCTAssertFalse(MacOpsPolicy.shouldAcceptAskAgentForTerminal(payload: wrongHost, activeTarget: activeTerm, isLocked: false))
        XCTAssertFalse(MacOpsPolicy.shouldAcceptAskAgentForTerminal(payload: plannerPayload, activeTarget: activeTerm, isLocked: false))
    }

    func testQuickLookRequestValidationAndStagingCleanup() throws {
        let profile = try makeProfile(kind: .hub)
        let validItem = DiffViewerArtifactItem(
            name: "dir/report.pdf",
            size: 2048,
            modifiedAtMs: 0,
            kind: "other",
            mimeType: "application/pdf",
            fileURLString: "https://hub.example.com/api/sessions/s1/artifacts/file?name=report.pdf"
        )
        switch MacOpsPolicy.resolveQuickLookRequest(for: validItem, profile: profile) {
        case .success(let req):
            XCTAssertEqual(req.filename, "report.pdf")
            XCTAssertEqual(req.mimeType, "application/pdf")
            XCTAssertFalse(req.allowMarkup)
        case .failure(let err):
            XCTFail("Expected success, got \(err)")
        }

        let crossOrigin = DiffViewerArtifactItem(
            name: "evil.pdf",
            size: 100,
            modifiedAtMs: 0,
            kind: "other",
            mimeType: "application/pdf",
            fileURLString: "https://attacker.example.com/evil.pdf"
        )
        if case .success = MacOpsPolicy.resolveQuickLookRequest(for: crossOrigin, profile: profile) {
            XCTFail("Must reject cross-origin artifact URL")
        }

        let unsupportedMime = DiffViewerArtifactItem(
            name: "app.dmg",
            size: 100,
            modifiedAtMs: 0,
            kind: "other",
            mimeType: "application/x-apple-diskimage",
            fileURLString: "https://hub.example.com/api/sessions/s1/artifacts/file?name=app.dmg"
        )
        if case .success = MacOpsPolicy.resolveQuickLookRequest(for: unsupportedMime, profile: profile) {
            XCTFail("Must reject disallowed MIME type")
        }

        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa-m1e-ql-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let staging = QuickLookTempStaging(baseDirectoryURL: tempRoot)
        let staged1 = try staging.stage(data: Data("hello".utf8), filename: "../nested/note.md", mimeType: "text/markdown")
        let staged2 = try staging.stage(data: Data("world".utf8), filename: "second.txt", mimeType: "text/plain")
        XCTAssertTrue(FileManager.default.fileExists(atPath: staged1.fileURL.path))
        XCTAssertEqual(staged1.fileURL.lastPathComponent, "note.md")
        XCTAssertNotEqual(staged1.directoryURL, staged2.directoryURL)

        #if os(macOS)
        let baseMode = (try FileManager.default.attributesOfItem(atPath: tempRoot.path)[.posixPermissions] as? NSNumber)?.intValue
        let dirMode = (try FileManager.default.attributesOfItem(atPath: staged1.directoryURL.path)[.posixPermissions] as? NSNumber)?.intValue
        let fileMode = (try FileManager.default.attributesOfItem(atPath: staged1.fileURL.path)[.posixPermissions] as? NSNumber)?.intValue
        XCTAssertEqual(baseMode, MacFileProtection.directoryMode)
        XCTAssertEqual(dirMode, MacFileProtection.directoryMode)
        XCTAssertEqual(fileMode, MacFileProtection.fileMode)
        XCTAssertEqual(try staged1.fileURL.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        #endif

        staging.cleanup(directoryURL: staged1.directoryURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: staged1.directoryURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: staged2.directoryURL.path))

        let removed = staging.removeAll()
        XCTAssertEqual(removed, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: staged2.directoryURL.path))
    }

    // MARK: - Ops Host Resolution, Strict Cron PATCH & Lifecycle Wipes

    func testOpsHostResolutionAndStrictCronPatchBody() throws {
        let hub = try makeProfile(kind: .hub)
        let standalone = try makeProfile(kind: .standalone)
        let hosts = [
            FleetHostItem(id: "h1", label: "Host 1", enabled: true, online: true),
            FleetHostItem(id: "h2", label: "Host 2", enabled: false, online: false),
        ]

        XCTAssertNil(MacOpsPolicy.resolveOpsHostID(for: standalone, candidateHostID: "h1", availableHosts: hosts))
        XCTAssertEqual(MacOpsPolicy.resolveOpsHostID(for: hub, candidateHostID: "h1", availableHosts: hosts), "h1")
        XCTAssertNil(MacOpsPolicy.resolveOpsHostID(for: hub, candidateHostID: "h2", availableHosts: hosts))
        XCTAssertNil(MacOpsPolicy.resolveOpsHostID(for: hub, candidateHostID: nil, availableHosts: hosts))
        XCTAssertEqual(MacOpsPolicy.resolveOpsHostID(for: hub, candidateHostID: "h1", availableHosts: []), "h1")

        // Cron pause/resume PATCH body contains STRICTLY {"enabled": ...} (no skipPermissions).
        let req = try XCTUnwrap(NativeOpsRequestBuilder.patchCronJobEnabledRequest(
            baseURLString: hub.urlString,
            hostID: "h1",
            jobID: "cron-1",
            enabled: false,
            cookieHeader: "pocketagent_hub_sid=abc"
        ))
        XCTAssertEqual(req.httpMethod, "PATCH")
        XCTAssertEqual(req.url?.path, "/h/h1/api/cron/jobs/cron-1")
        let bodyData = try XCTUnwrap(req.httpBody)
        let jsonObj = try XCTUnwrap(JSONSerialization.jsonObject(with: bodyData) as? [String: Any])
        XCTAssertEqual(Set(jsonObj.keys), ["enabled"])
        XCTAssertEqual(jsonObj["enabled"] as? Bool, false)

        // Byte formatting.
        XCTAssertEqual(MacOpsPolicy.formatByteCount(512), "512 B")
        XCTAssertEqual(MacOpsPolicy.formatByteCount(2048), "2.0 KB")
        XCTAssertEqual(MacOpsPolicy.formatByteCount(2 * 1024 * 1024), "2.00 MB")
    }

    @MainActor
    func testM1EStoresEnforceExplicitActionsAndWipeOnLifecycleEvents() async throws {
        let profile = try makeProfile(kind: .hub)
        let fileService = StubM1EFileBrowserService()
        let fileStore = NativeFileBrowserStore(service: fileService)
        let opsService = StubM1EOpsService()
        let ciStore = NativeCiLogStore(service: opsService)
        let opsStore = NativeOpsConsoleStore(service: opsService)

        let source = FileBrowserSource.session(sessionID: "s-1", hostID: "h1", title: "repo", cwd: "/srv/repo", transport: .structured)
        let ciItem = AttentionCIFailureItem(
            watchID: "w-1",
            hostID: "h1",
            hostLabel: "Host 1",
            repoName: "repo",
            branch: "main",
            buildKey: "PROJ-1",
            chatTitle: "Fix",
            sessionID: "s-1",
            chatRoute: "#/h/h1/s/s-1"
        )
        let ciReq = MacOpsPolicy.ciLogRequest(from: ciItem)
        XCTAssertEqual(ciReq.watchID, "w-1")
        XCTAssertEqual(ciReq.state, .failed)

        // Hub ops requires explicit host selection before listing cron/webhooks.
        await opsStore.refresh(profile: profile, hostID: nil)
        XCTAssertTrue(opsStore.requiresHostSelection)
        XCTAssertTrue(opsStore.cronJobs.isEmpty)
        XCTAssertTrue(opsStore.webhooks.isEmpty)
        XCTAssertEqual(opsStore.ciBuilds.count, 1)

        await opsStore.refresh(profile: profile, hostID: "h1")
        XCTAssertFalse(opsStore.requiresHostSelection)
        XCTAssertEqual(opsStore.cronJobs.count, 1)
        XCTAssertEqual(opsStore.webhooks.count, 1)

        // Unconfirmed manual run is refused; confirmed succeeds.
        let deniedRun = await opsStore.triggerManualCronRun(jobID: "cron-1", explicitUserConfirmed: false, profile: profile)
        XCTAssertNil(deniedRun)
        XCTAssertEqual(opsService.triggerRunCalls, 0)

        let confirmedRun = await opsStore.triggerManualCronRun(jobID: "cron-1", explicitUserConfirmed: true, profile: profile)
        XCTAssertNotNil(confirmedRun)
        XCTAssertEqual(opsService.triggerRunCalls, 1)

        // CI send-failure requires explicitUserAction: true.
        await ciStore.load(profile: profile, request: ciReq)
        XCTAssertEqual(ciStore.errorLineNumbers, [2])
        let deniedSend = await ciStore.sendFailureToAgent(profile: profile, request: ciReq, explicitUserAction: false)
        XCTAssertNil(deniedSend)
        XCTAssertEqual(opsService.sendFailureCalls, 0)

        let allowedSend = await ciStore.sendFailureToAgent(profile: profile, request: ciReq, explicitUserAction: true)
        XCTAssertNotNil(allowedSend)
        XCTAssertEqual(opsService.sendFailureCalls, 1)

        // File browser + CI + Ops wipe across lock, logout, switch, delete.
        for lifecycle in ["lock", "logout", "switch", "delete"] {
            fileStore.setLocked(false)
            ciStore.setLocked(false)
            opsStore.setLocked(false)
            fileStore.setAuthenticated(true)
            ciStore.setAuthenticated(true)
            opsStore.setAuthenticated(true)

            await fileStore.loadDirectory(profile: profile, source: source)
            await fileStore.openFile(profile: profile, source: source, filePath: "README.md")
            await ciStore.load(profile: profile, request: ciReq)
            await opsStore.refresh(profile: profile, hostID: "h1")
            XCTAssertEqual(fileStore.cachedDirectoryCount, 1)
            XCTAssertEqual(fileStore.cachedPreviewCount, 1)
            XCTAssertEqual(ciStore.lines.count, 3)
            XCTAssertEqual(opsStore.cronJobs.count, 1)

            switch lifecycle {
            case "lock":
                fileStore.setLocked(true)
                ciStore.setLocked(true)
                opsStore.setLocked(true)
            case "logout":
                fileStore.setAuthenticated(false)
                ciStore.setAuthenticated(false)
                opsStore.setAuthenticated(false)
            case "switch":
                fileStore.handleServerSwitched()
                ciStore.handleServerSwitched()
                opsStore.handleServerSwitched()
            default:
                fileStore.handleServerDeleted()
                ciStore.handleServerDeleted()
                opsStore.handleServerDeleted()
            }

            XCTAssertEqual(fileStore.cachedDirectoryCount, 0, "file dirs must wipe on \(lifecycle)")
            XCTAssertEqual(fileStore.cachedPreviewCount, 0, "file previews must wipe on \(lifecycle)")
            XCTAssertTrue(ciStore.lines.isEmpty, "CI logs must wipe on \(lifecycle)")
            XCTAssertTrue(opsStore.cronJobs.isEmpty, "cron jobs must wipe on \(lifecycle)")
            XCTAssertTrue(opsStore.webhooks.isEmpty, "webhooks must wipe on \(lifecycle)")
            XCTAssertTrue(opsStore.ciBuilds.isEmpty, "CI builds must wipe on \(lifecycle)")
        }

        // Mutations refused while locked.
        opsStore.setLocked(true)
        ciStore.setLocked(true)
        let toggledWhileLocked = await opsStore.toggleCronJobEnabled(jobID: "cron-1", enabled: false, profile: profile)
        XCTAssertFalse(toggledWhileLocked)
        let sentWhileLocked = await ciStore.sendFailureToAgent(profile: profile, request: ciReq, explicitUserAction: true)
        XCTAssertNil(sentWhileLocked)
    }
}
