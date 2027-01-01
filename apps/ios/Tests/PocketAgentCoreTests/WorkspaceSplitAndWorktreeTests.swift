import Foundation
import XCTest
@testable import PocketAgentCore

// MARK: - Mock Transport & Cookie Provider

private final class WorktreeMockTransport: HeadlessHTTPTransport, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest, OriginGuard) throws -> (Data, HTTPURLResponse)

    private let lock = NSLock()
    private let handler: Handler
    private var _recordedRequests: [URLRequest] = []

    init(handler: @escaping Handler) {
        self.handler = handler
    }

    var recordedRequests: [URLRequest] {
        lock.withLock { _recordedRequests }
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        lock.withLock { _recordedRequests.append(request) }
        return try handler(request, originGuard)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        throw HeadlessClientError.networkUnavailable("Unexpected SSE call.")
    }

    static func makeHTTP(url: URL, status: Int) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
    }
}

private struct WorktreeMockCookies: SessionCookieProvider {
    let header: String
    func cookieHeader(for url: URL) async -> String? { header }
}

// MARK: - PA-401 Tests: Workspace Split Layout & Native Git Worktree Manager

final class WorkspaceSplitAndWorktreeTests: XCTestCase {

    // MARK: - Split-Ratio Clamping & Pane Width Resolution

    func testSplitRatioClampingHandlesBoundsAndNonFiniteValues() {
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.clampRatio(0.10),
            WorkspaceSplitLayoutCalculator.minPrimaryRatio,
            accuracy: 0.0001
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.clampRatio(-5.0),
            WorkspaceSplitLayoutCalculator.minPrimaryRatio,
            accuracy: 0.0001
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.clampRatio(0.95),
            WorkspaceSplitLayoutCalculator.maxPrimaryRatio,
            accuracy: 0.0001
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.clampRatio(0.58),
            0.58,
            accuracy: 0.0001
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.clampRatio(.nan),
            WorkspaceSplitLayoutCalculator.defaultPrimaryRatio,
            accuracy: 0.0001
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.clampRatio(.infinity),
            WorkspaceSplitLayoutCalculator.defaultPrimaryRatio,
            accuracy: 0.0001
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.clampRatio(-.infinity),
            WorkspaceSplitLayoutCalculator.defaultPrimaryRatio,
            accuracy: 0.0001
        )
    }

    func testPaneWidthsRespectMinimumsAndSumExactlyToTotalWidth() {
        // iPad Landscape 1180pt wide
        let landscape = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidth: 1180,
            primaryRatio: 0.54
        )
        XCTAssertEqual(landscape.totalWidth, 1180, accuracy: 0.001)
        XCTAssertGreaterThanOrEqual(landscape.primaryWidth, WorkspaceSplitLayoutCalculator.minPrimaryPaneWidth)
        XCTAssertGreaterThanOrEqual(landscape.inspectorWidth, WorkspaceSplitLayoutCalculator.minInspectorPaneWidth)

        // iPad Portrait 820pt wide with extreme high ratio still preserves inspector minimum
        let portraitMax = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidth: 820,
            primaryRatio: 0.99
        )
        XCTAssertEqual(portraitMax.totalWidth, 820, accuracy: 0.001)
        XCTAssertGreaterThanOrEqual(portraitMax.inspectorWidth, WorkspaceSplitLayoutCalculator.minInspectorPaneWidth)

        // Extreme low ratio still preserves primary minimum
        let portraitMin = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidth: 620,
            primaryRatio: 0.01
        )
        XCTAssertEqual(portraitMin.totalWidth, 620, accuracy: 0.001)
        XCTAssertGreaterThanOrEqual(portraitMin.primaryWidth, WorkspaceSplitLayoutCalculator.minPrimaryPaneWidth)
        XCTAssertGreaterThanOrEqual(portraitMin.inspectorWidth, WorkspaceSplitLayoutCalculator.minInspectorPaneWidth)

        // Drag translation clamps cleanly
        let draggedRight = WorkspaceSplitLayoutCalculator.updatedRatio(
            startingRatio: 0.54,
            dragTranslationX: 800,
            totalWidth: 1000
        )
        XCTAssertEqual(draggedRight, WorkspaceSplitLayoutCalculator.maxPrimaryRatio, accuracy: 0.0001)

        let draggedLeft = WorkspaceSplitLayoutCalculator.updatedRatio(
            startingRatio: 0.54,
            dragTranslationX: -800,
            totalWidth: 1000
        )
        XCTAssertEqual(draggedLeft, WorkspaceSplitLayoutCalculator.minPrimaryRatio, accuracy: 0.0001)
    }

    // MARK: - Compact vs Regular Adaptive Layout Rules

    func testAdaptivePresentationModeCompactVsRegularAndMac() {
        // Compact iPhone (402pt) -> always sheet
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.presentationMode(
                isRegularWidth: false,
                containerWidth: 402,
                isMac: false
            ),
            .sheet
        )

        // iPad narrow Split View (compact size class, 375pt) -> sheet
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.presentationMode(
                isRegularWidth: false,
                containerWidth: 375,
                isMac: false
            ),
            .sheet
        )

        // Even if compact container is somehow wide (e.g. iPhone landscape 852pt compact) -> sheet
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.presentationMode(
                isRegularWidth: false,
                containerWidth: 852,
                isMac: false
            ),
            .sheet
        )

        // Regular iPad Portrait wide (820pt) -> docked side-by-side
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.presentationMode(
                isRegularWidth: true,
                containerWidth: 820,
                isMac: false
            ),
            .dockedSideBySide
        )

        // Regular iPad Landscape (1180pt) -> docked side-by-side
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.presentationMode(
                isRegularWidth: true,
                containerWidth: 1180,
                isMac: false
            ),
            .dockedSideBySide
        )

        // Regular iPad detail column squeezed by open sidebar (500pt < 600pt) -> sheet unless sidebar collapses
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.presentationMode(
                isRegularWidth: true,
                containerWidth: 500,
                isMac: false
            ),
            .sheet
        )
        XCTAssertTrue(
            WorkspaceSplitLayoutCalculator.shouldAutoCollapseOuterSidebarForDocking(
                isPad: true,
                isRegularWidth: true,
                currentDetailWidth: 500
            )
        )
        XCTAssertFalse(
            WorkspaceSplitLayoutCalculator.shouldAutoCollapseOuterSidebarForDocking(
                isPad: false,
                isRegularWidth: false,
                currentDetailWidth: 402
            )
        )

        // macOS window >= 600pt -> docked side-by-side; < 600pt -> sheet
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.presentationMode(
                isRegularWidth: true,
                containerWidth: 960,
                isMac: true
            ),
            .dockedSideBySide
        )
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.presentationMode(
                isRegularWidth: true,
                containerWidth: 520,
                isMac: true
            ),
            .sheet
        )
    }

    func testPreferencesPersistPerDeviceClassNonSecretOnly() {
        let suiteName = "com.shifamily.pocketagent.tests.split.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let prefs = WorkspaceSplitPreferencesStore(defaults: defaults)
        prefs.saveTab(.terminal, for: .ipadLandscape)
        prefs.savePrimaryRatio(0.62, for: .ipadLandscape)
        prefs.saveTab(.code, for: .ipadPortrait)
        prefs.savePrimaryRatio(0.45, for: .ipadPortrait)
        prefs.savePrimaryRatio(0.99, for: .mac) // should clamp

        XCTAssertEqual(prefs.loadTab(for: .ipadLandscape), .terminal)
        XCTAssertEqual(prefs.loadPrimaryRatio(for: .ipadLandscape), 0.62, accuracy: 0.0001)
        XCTAssertEqual(prefs.loadTab(for: .ipadPortrait), .code)
        XCTAssertEqual(prefs.loadPrimaryRatio(for: .ipadPortrait), 0.45, accuracy: 0.0001)
        XCTAssertEqual(
            prefs.loadPrimaryRatio(for: .mac),
            WorkspaceSplitLayoutCalculator.maxPrimaryRatio,
            accuracy: 0.0001
        )
        // Unset iPhone defaults cleanly to Info (PA-449)
        XCTAssertEqual(prefs.loadTab(for: .iphone), .info)
        XCTAssertEqual(
            prefs.loadPrimaryRatio(for: .iphone),
            WorkspaceSplitLayoutCalculator.defaultPrimaryRatio,
            accuracy: 0.0001
        )
    }

    // MARK: - Worktree Request Validation

    func testWorktreeCreateValidationRejectsInvalidBranchNamesAndPaths() {
        // Valid new branch
        XCTAssertNoThrow(
            try WorktreeRequestValidator.validateCreate(
                cwd: "/src/my-repo",
                branchMode: .new,
                branchName: "feature/pa-401-split"
            )
        )
        // Valid current branch mode (branchName ignored)
        let currentReq = try? WorktreeRequestValidator.validateCreate(
            cwd: "/src/my-repo",
            branchMode: .current,
            branchName: nil
        )
        XCTAssertEqual(currentReq?.branchMode, "current")
        XCTAssertNil(currentReq?.branchName)

        // Invalid branch names per git check-ref-format rules
        let badBranches = [
            "",
            "   ",
            "bad branch",
            "feat..bar",
            "-leading-dash",
            "/leading-slash",
            "trailing-slash/",
            "feature.lock",
            "foo@{bar}",
            "a~1",
            "a^2",
            "a:b",
            "a?b",
            "a*b",
            "a[b",
            "a\\b",
            "HEAD",
            "@",
            String(repeating: "a", count: 201),
        ]
        for bad in badBranches {
            XCTAssertThrowsError(
                try WorktreeRequestValidator.validateCreate(
                    cwd: "/src/my-repo",
                    branchMode: .new,
                    branchName: bad
                ),
                "Expected invalid branch name '\(bad)' to throw"
            )
        }

        // Empty or control-char path
        XCTAssertThrowsError(
            try WorktreeRequestValidator.validateCreate(cwd: "   ", branchMode: .current, branchName: nil)
        )
        XCTAssertThrowsError(
            try WorktreeRequestValidator.validateCreate(cwd: "/src/repo\0bad", branchMode: .current, branchName: nil)
        )
    }

    func testWorktreeDeleteValidationEnforcesSafetyAndExactBranchConfirmation() {
        let mainEntry = WorktreeEntryItem(
            cwd: "/src/app",
            name: "app",
            workspaceLabel: "~/src/app",
            mainRepoCwd: "/src/app",
            isMainCheckout: true,
            gitBranch: "main",
            gitStatus: .clean
        )
        XCTAssertFalse(mainEntry.canDeleteLocally)
        XCTAssertThrowsError(
            try WorktreeRequestValidator.validateDelete(entry: mainEntry, confirmedBranchName: "main")
        ) { err in
            XCTAssertEqual(err as? NativeWorktreeError, .notAWorktree("Main repository checkout cannot be deleted as a worktree."))
        }

        // Occupied worktree blocked (one-agent-per-working-tree invariant)
        let occupiedEntry = WorktreeEntryItem(
            cwd: "/src/app/.worktrees/feat-1",
            name: "feat-1",
            workspaceLabel: "~/src/app/.worktrees/feat-1",
            mainRepoCwd: "/src/app",
            isMainCheckout: false,
            gitBranch: "feature/feat-1",
            gitStatus: .dirty,
            dirtyFileCount: 3,
            liveOccupants: [
                WorktreeOccupantInfo(
                    id: "chat:1",
                    sessionID: "sess-1",
                    title: "Fix split view",
                    agentDisplayName: "Claude Code",
                    isLive: true,
                    isBusy: true
                ),
            ]
        )
        XCTAssertFalse(occupiedEntry.canDeleteLocally)
        XCTAssertTrue(occupiedEntry.destructiveDeleteConfirmationMessage.contains("feature/feat-1"))
        XCTAssertTrue(occupiedEntry.destructiveDeleteConfirmationMessage.contains("3 uncommitted change(s)"))
        XCTAssertThrowsError(
            try WorktreeRequestValidator.validateDelete(entry: occupiedEntry, confirmedBranchName: "feature/feat-1")
        ) { err in
            XCTAssertEqual(err as? NativeWorktreeError, .worktreeBusy("Stop sessions running in this worktree before deleting it."))
        }

        // Unoccupied dirty worktree requires exact branch name confirmation
        let dirtyIdleEntry = WorktreeEntryItem(
            cwd: "/src/app/.worktrees/feat-2",
            name: "feat-2",
            workspaceLabel: "~/src/app/.worktrees/feat-2",
            mainRepoCwd: "/src/app",
            isMainCheckout: false,
            gitBranch: "feature/feat-2",
            gitStatus: .dirty
        )
        XCTAssertTrue(dirtyIdleEntry.canDeleteLocally)
        XCTAssertTrue(dirtyIdleEntry.destructiveDeleteConfirmationMessage.contains("WARNING"))
        XCTAssertTrue(dirtyIdleEntry.destructiveDeleteConfirmationMessage.contains("feature/feat-2"))

        // Mismatched confirmation rejected
        XCTAssertThrowsError(
            try WorktreeRequestValidator.validateDelete(entry: dirtyIdleEntry, confirmedBranchName: "wrong-branch")
        )
        // Exact match succeeds
        let validated = try? WorktreeRequestValidator.validateDelete(
            entry: dirtyIdleEntry,
            confirmedBranchName: "feature/feat-2"
        )
        XCTAssertEqual(validated?.cwd, "/src/app/.worktrees/feat-2")

        // Remote branch confirmation requires exact <remote>/<branch>
        let remoteRef = WorktreeRemoteBranchRef(remoteName: "origin", remoteBranch: "feature/feat-2")
        XCTAssertThrowsError(
            try WorktreeRequestValidator.validateDeleteRemote(
                mainCwd: "/src/app",
                remote: remoteRef,
                confirmedQualifiedName: "feature/feat-2"
            )
        )
        let validatedRemote = try? WorktreeRequestValidator.validateDeleteRemote(
            mainCwd: "/src/app",
            remote: remoteRef,
            confirmedQualifiedName: "origin/feature/feat-2"
        )
        XCTAssertEqual(validatedRemote?.remoteName, "origin")
        XCTAssertEqual(validatedRemote?.remoteBranch, "feature/feat-2")
    }

    // MARK: - Worktree Client HTTP Flows, Hub Routing & Error Handling

    func testWorktreeClientFetchesInventoryCreatesAndDeletesOverHubPrefix() async throws {
        let transport = WorktreeMockTransport { req, _ in
            guard let url = req.url else { throw URLError(.badURL) }
            XCTAssertEqual(req.value(forHTTPHeaderField: "Cookie"), "pa_session=tok123")
            switch (req.httpMethod ?? "GET", url.path) {
            case ("GET", "/h/dev01/api/workspaces"):
                return (
                    Data(#"{"workspaces":[{"path":"/src/app","name":"app","isRoot":true,"isGitRepo":true},{"path":"/src/notes","name":"notes","isRoot":true,"isGitRepo":false}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case ("GET", "/h/dev01/api/projects"):
                return (
                    Data(#"""
                    {
                      "projects": [
                        {
                          "cwd": "/src/app",
                          "name": "app",
                          "workspaceLabel": "~/src/app",
                          "isGitRepo": true,
                          "gitBranch": "main",
                          "gitStatus": "clean",
                          "gitCommit": "abc1234",
                          "chats": [],
                          "subagents": [],
                          "queued": [],
                          "worktrees": [
                            {
                              "cwd": "/src/app/.worktrees/pa-401",
                              "name": "pa-401",
                              "workspaceLabel": "~/src/app/.worktrees/pa-401",
                              "isGitRepo": true,
                              "gitBranch": "feature/pa-401",
                              "gitStatus": "unpushed",
                              "chats": [
                                {
                                  "id": "c1",
                                  "sessionId": "s1",
                                  "title": "Implement PA-401",
                                  "agent": "claude",
                                  "agentDisplayName": "Claude Code",
                                  "transport": "structured",
                                  "live": true,
                                  "busySince": 1700000000
                                }
                              ],
                              "subagents": [],
                              "queued": []
                            }
                          ]
                        }
                      ]
                    }
                    """#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case ("POST", "/h/dev01/api/projects/worktree"):
                return (
                    Data(#"{"cwd":"/src/app/.worktrees/feat-new","branch":"feature/new"}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 201)
                )
            case ("POST", "/h/dev01/api/projects/worktree/delete"):
                return (
                    Data(#"{"ok":true,"branch":"feature/new","mainCwd":"/src/app","remote":{"remoteName":"origin","remoteBranch":"feature/new"}}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case ("POST", "/h/dev01/api/projects/worktree/delete-remote"):
                return (
                    Data(#"{"ok":true}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            default:
                XCTFail("Unexpected request: \(req.httpMethod ?? "") \(url.path)")
                return (Data(), WorktreeMockTransport.makeHTTP(url: url, status: 404))
            }
        }

        let client = NativeWorktreeClient(
            transport: transport,
            cookieProvider: WorktreeMockCookies(header: "pa_session=tok123")
        )
        let profile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)

        let inventory = try await client.fetchInventory(profile: profile, hostID: "dev01")
        XCTAssertEqual(inventory.repositories.count, 1)
        let repo = try XCTUnwrap(inventory.repositories.first)
        XCTAssertEqual(repo.mainCheckout.gitBranch, "main")
        XCTAssertEqual(repo.worktrees.count, 1)
        XCTAssertTrue(repo.worktrees[0].isOccupied)
        XCTAssertTrue(repo.worktrees[0].hasBusyAgent)
        XCTAssertEqual(repo.worktrees[0].aheadBehindLabel, "↑ Unpushed")

        let created = try await client.createWorktree(
            profile: profile,
            hostID: "dev01",
            request: ValidatedWorktreeCreateRequest(cwd: "/src/app", branchMode: "new", branchName: "feature/new")
        )
        XCTAssertEqual(created.cwd, "/src/app/.worktrees/feat-new")
        XCTAssertEqual(created.branch, "feature/new")

        let deleted = try await client.deleteWorktree(
            profile: profile,
            hostID: "dev01",
            request: ValidatedWorktreeDeleteRequest(cwd: created.cwd)
        )
        XCTAssertTrue(deleted.ok)
        XCTAssertEqual(deleted.remote?.qualifiedDisplayName, "origin/feature/new")

        try await client.deleteRemoteBranch(
            profile: profile,
            hostID: "dev01",
            request: ValidatedDeleteRemoteBranchRequest(
                cwd: deleted.mainCwd,
                remoteName: "origin",
                remoteBranch: "feature/new"
            )
        )
    }

    func testWorktreeClientMapsServerErrorsAndRefusesCrossOriginRedirects() async throws {
        // 409 dirty worktree
        let dirtyTransport = WorktreeMockTransport { req, _ in
            (
                Data(#"{"error":{"code":"dirty","message":"Worktree has uncommitted changes."}}"#.utf8),
                WorktreeMockTransport.makeHTTP(url: req.url!, status: 409)
            )
        }
        let dirtyClient = NativeWorktreeClient(
            transport: dirtyTransport,
            cookieProvider: WorktreeMockCookies(header: "pa_session=ok")
        )
        let profile = try ServerProfile(name: "Srv", urlString: "https://srv.example.com", kind: .standalone)

        do {
            _ = try await dirtyClient.deleteWorktree(
                profile: profile,
                hostID: nil,
                request: ValidatedWorktreeDeleteRequest(cwd: "/src/app/.worktrees/dirty")
            )
            XCTFail("Expected worktreeDirty error")
        } catch let err as NativeWorktreeError {
            XCTAssertEqual(err, .worktreeDirty("Worktree has uncommitted changes."))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        // Cross-origin redirect refusal
        let evilTransport = WorktreeMockTransport { _, _ in
            let evilURL = URL(string: "https://evil.example.net/steal")!
            return (Data(), WorktreeMockTransport.makeHTTP(url: evilURL, status: 200))
        }
        let evilClient = NativeWorktreeClient(
            transport: evilTransport,
            cookieProvider: WorktreeMockCookies(header: "pa_session=ok")
        )
        do {
            _ = try await evilClient.createWorktree(
                profile: profile,
                hostID: nil,
                request: ValidatedWorktreeCreateRequest(cwd: "/src/app", branchMode: "current")
            )
            XCTFail("Expected crossOriginRedirectRefused")
        } catch let err as NativeWorktreeError {
            XCTAssertEqual(err, .crossOriginRedirectRefused)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    // MARK: - App Lock Memory Wipe & Security Invariants

    @MainActor
    func testAppLockWipesInspectorAndWorktreeManagerStoresAndRefusesOperations() async throws {
        let suiteName = "com.shifamily.pocketagent.tests.lock.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        // 1. WorkspaceInspectorStore wipes transient state on App Lock and refuses opening while locked.
        let inspector = WorkspaceInspectorStore(
            preferences: WorkspaceSplitPreferencesStore(defaults: defaults)
        )
        inspector.openInspector(tab: .terminal, isLocked: false)
        inspector.bindPairedTerminal(WorkspacePairedTerminalBinding(
            sessionID: "shell-1",
            hostID: nil,
            cwd: "/src/app",
            title: "Shell"
        ))
        inspector.notifyAdjacentTurnCompleted(isLocked: false)

        XCTAssertTrue(inspector.isInspectorOpen)
        XCTAssertNotNil(inspector.pairedTerminal)
        XCTAssertEqual(inspector.diffAutoRefreshToken, 1)

        inspector.setLocked(true)
        XCTAssertFalse(inspector.isInspectorOpen)
        XCTAssertNil(inspector.pairedTerminal)
        XCTAssertNil(inspector.pairedTerminalError)
        XCTAssertEqual(inspector.diffAutoRefreshToken, 0)

        // Opening while locked is strictly refused
        inspector.toggleInspector(isLocked: true)
        XCTAssertFalse(inspector.isInspectorOpen)
        inspector.openInspector(tab: .diff, isLocked: true)
        XCTAssertFalse(inspector.isInspectorOpen)

        // 2. NativeWorktreeManagerStore wipes repo inventory & pending confirmations on App Lock.
        let transport = WorktreeMockTransport { req, _ in
            guard let url = req.url else { throw URLError(.badURL) }
            switch url.path {
            case "/api/workspaces":
                return (
                    Data(#"{"workspaces":[{"path":"/src/app","name":"app","isRoot":true,"isGitRepo":true}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case "/api/projects":
                return (
                    Data(#"{"projects":[{"cwd":"/src/app","name":"app","workspaceLabel":"~/src/app","isGitRepo":true,"gitBranch":"main","gitStatus":"clean","chats":[],"subagents":[],"queued":[],"worktrees":[{"cwd":"/src/app/.worktrees/wt1","name":"wt1","workspaceLabel":"~/src/app/.worktrees/wt1","isGitRepo":true,"gitBranch":"feat/wt1","gitStatus":"clean","chats":[],"subagents":[],"queued":[]}]}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case "/api/projects/worktree/delete":
                return (
                    Data(#"{"ok":true,"branch":"feat/wt1","mainCwd":"/src/app","remote":{"remoteName":"origin","remoteBranch":"feat/wt1"}}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            default:
                return (Data(), WorktreeMockTransport.makeHTTP(url: url, status: 404))
            }
        }
        let wtClient = NativeWorktreeClient(
            transport: transport,
            cookieProvider: WorktreeMockCookies(header: "pa_session=ok")
        )
        let wtStore = NativeWorktreeManagerStore(service: wtClient)
        let profile = try ServerProfile(name: "Local", urlString: "http://127.0.0.1:8787", kind: .standalone)

        await wtStore.refresh(profile: profile, hostID: nil)
        XCTAssertEqual(wtStore.repositories.count, 1)
        let wt = try XCTUnwrap(wtStore.repositories.first?.worktrees.first)

        // Request delete confirmation -> sets pending target without deleting yet
        wtStore.requestDeleteConfirmation(for: wt)
        XCTAssertEqual(wtStore.entryPendingDeleteConfirmation?.cwd, wt.cwd)

        // Confirm local delete -> surfaces remote offer without auto-deleting remote
        let deleted = await wtStore.confirmDeleteWorktree(
            entry: wt,
            confirmedBranchName: "feat/wt1",
            profile: profile,
            hostID: nil
        )
        XCTAssertTrue(deleted)
        XCTAssertNotNil(wtStore.pendingRemoteBranchOffer)
        XCTAssertFalse(
            transport.recordedRequests.contains(where: { $0.url?.path.hasSuffix("/delete-remote") == true }),
            "Remote branch must NEVER be auto-deleted without explicit user confirmation"
        )

        // App Lock wipes everything in memory immediately
        wtStore.setLocked(true)
        XCTAssertTrue(wtStore.repositories.isEmpty)
        XCTAssertNil(wtStore.entryPendingDeleteConfirmation)
        XCTAssertNil(wtStore.pendingRemoteBranchOffer)
        XCTAssertNil(wtStore.statusMessage)
        XCTAssertNil(wtStore.errorMessage)

        // Refresh while locked makes zero network calls
        let countBefore = transport.recordedRequests.count
        await wtStore.refresh(profile: profile, hostID: nil)
        XCTAssertEqual(transport.recordedRequests.count, countBefore)

        // AppLockPolicy helpers return false while locked
        XCTAssertFalse(AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsWorktreeMutation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: false))
        XCTAssertTrue(AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: false))
        XCTAssertTrue(AppLockPolicy.allowsWorktreeMutation(isLocked: false))
    }

    @MainActor
    func testCreateWorktreeAndLaunchSessionInOneFlowEnforcesSkipPermissionsFalse() async throws {
        let transport = WorktreeMockTransport { req, _ in
            guard let url = req.url else { throw URLError(.badURL) }
            switch (req.httpMethod ?? "GET", url.path) {
            case ("POST", "/api/projects/worktree"):
                return (
                    Data(#"{"cwd":"/src/app/.worktrees/pa-401-flow","branch":"feature/pa-401-flow"}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 201)
                )
            case ("POST", "/api/sessions"):
                let body = req.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
                XCTAssertEqual(body["cwd"] as? String, "/src/app/.worktrees/pa-401-flow")
                XCTAssertEqual(body["agent"] as? String, "claude")
                XCTAssertEqual(body["skipPermissions"] as? Bool, false)
                return (
                    Data(#"{"id":"sess-wt-99","title":"PA-401 Session","agent":"claude","agentDisplayName":"Claude Code","cwd":"/src/app/.worktrees/pa-401-flow","transport":"structured","skipPermissionsEnabled":false}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 201)
                )
            case ("GET", "/api/workspaces"):
                return (Data(#"{"workspaces":[]}"#.utf8), WorktreeMockTransport.makeHTTP(url: url, status: 200))
            case ("GET", "/api/projects"):
                return (Data(#"{"projects":[]}"#.utf8), WorktreeMockTransport.makeHTTP(url: url, status: 200))
            default:
                return (Data(), WorktreeMockTransport.makeHTTP(url: url, status: 404))
            }
        }
        let cookies = WorktreeMockCookies(header: "pa_session=ok")
        let wtClient = NativeWorktreeClient(transport: transport, cookieProvider: cookies)
        let launcherClient = NativeSessionLauncherClient(transport: transport, cookieProvider: cookies)
        let store = NativeWorktreeManagerStore(service: wtClient, launcherService: launcherClient)
        let profile = try ServerProfile(name: "Local", urlString: "http://127.0.0.1:8787", kind: .standalone)
        let claude = NativeLaunchAgentOption(
            id: "claude",
            displayName: "Claude Code",
            available: true,
            transports: [.structured, .terminal],
            defaultTransport: .structured,
            supportsSkipPermissions: true,
            forcesSkipPermissions: false
        )

        let outcome = await store.createWorktree(
            profile: profile,
            hostID: nil,
            projectCwd: "/src/app",
            branchMode: .new,
            branchName: "feature/pa-401-flow",
            launchAgent: claude,
            launchTransport: .structured
        )
        let unwrapped = try XCTUnwrap(outcome)
        XCTAssertEqual(unwrapped.worktree.cwd, "/src/app/.worktrees/pa-401-flow")
        XCTAssertEqual(unwrapped.launchedSession?.id, "sess-wt-99")
        XCTAssertEqual(unwrapped.launchedSession?.cwd, "/src/app/.worktrees/pa-401-flow")
        XCTAssertEqual(unwrapped.launchedSession?.skipPermissionsEnabled, false)
    }

    // MARK: - Round 1 Rework Regression Tests (PA-401)

    @MainActor
    func testSessionLauncherPrefillCwdPreservesSessionlessWorktreeAndRefusesUnrelatedDirectory() async throws {
        let transport = WorktreeMockTransport { req, _ in
            guard let url = req.url else { throw URLError(.badURL) }
            switch url.path {
            case "/api/workspaces":
                return (
                    Data(#"{"workspaces":[{"path":"/src/other-repo","name":"other-repo","isRoot":true,"isGitRepo":true},{"path":"/src/app","name":"app","isRoot":true,"isGitRepo":true}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case "/api/agents":
                return (
                    Data(#"{"agents":[{"id":"claude","displayName":"Claude Code","available":true,"transports":["structured"],"defaultTransport":"structured"}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case "/api/capabilities":
                return (Data(#"{"agents":[],"projects":[]}"#.utf8), WorktreeMockTransport.makeHTTP(url: url, status: 200))
            case "/api/projects":
                return (
                    Data(#"{"projects":[{"cwd":"/src/app","name":"app","isGitRepo":true,"gitBranch":"main","worktrees":[]}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case "/api/planner/workspaces":
                return (Data(#"{"workspaces":[]}"#.utf8), WorktreeMockTransport.makeHTTP(url: url, status: 200))
            case "/api/planner/models":
                return (Data(#"{"models":[]}"#.utf8), WorktreeMockTransport.makeHTTP(url: url, status: 200))
            default:
                return (Data("{}".utf8), WorktreeMockTransport.makeHTTP(url: url, status: 404))
            }
        }
        let launcherClient = NativeSessionLauncherClient(
            transport: transport,
            cookieProvider: WorktreeMockCookies(header: "pa_session=ok")
        )
        let launcherStore = NativeSessionLauncherStore(service: launcherClient)
        let profile = try ServerProfile(name: "Local", urlString: "http://127.0.0.1:8787", kind: .standalone)

        // 1. Sessionless worktree under registered workspace `/src/app` MUST be kept and selected (never falling back to `/src/other-repo`).
        await launcherStore.loadOptions(
            profile: profile,
            initialKind: .codingSession,
            hostID: nil,
            prefillCwd: "/src/app/.worktrees/feature-sessionless"
        )
        XCTAssertEqual(launcherStore.selectedWorkspacePath, "/src/app/.worktrees/feature-sessionless")
        XCTAssertTrue(launcherStore.workspaces.contains(where: { $0.path == "/src/app/.worktrees/feature-sessionless" && $0.isWorktree }))
        XCTAssertNil(launcherStore.errorMessage)
        XCTAssertTrue(launcherStore.canSubmit)

        // 2. Directory outside all configured workspaces MUST NOT silently select `/src/other-repo` or `/src/app`.
        await launcherStore.loadOptions(
            profile: profile,
            initialKind: .codingSession,
            hostID: nil,
            prefillCwd: "/tmp/unrelated-repo"
        )
        XCTAssertEqual(launcherStore.selectedWorkspacePath, "")
        XCTAssertFalse(launcherStore.canSubmit)
        XCTAssertNotNil(launcherStore.errorMessage)
        XCTAssertTrue(launcherStore.errorMessage?.contains("/tmp/unrelated-repo") == true)

        // 3. Traversal path under a root is also refused.
        XCTAssertNil(
            NativeSessionLauncherStore.synthesizeContainedWorktreeOption(
                for: "/src/app/../etc",
                in: [NativeLaunchWorkspaceOption(path: "/src/app", name: "app", isGitRepo: true)]
            )
        )
    }

    @MainActor
    func testWorktreeManagerLoadsHostAgentsAndHubHostSelection() async throws {
        let transport = WorktreeMockTransport { req, _ in
            guard let url = req.url else { throw URLError(.badURL) }
            switch url.path {
            case "/api/hub/hosts":
                return (
                    Data(#"{"hosts":[{"id":"dev01","label":"Dev Box 1","enabled":true,"isDefault":true,"status":{"online":true}},{"id":"dev02","label":"Dev Box 2","enabled":true,"isDefault":false,"status":{"online":true}}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case "/h/dev01/api/agents":
                return (
                    Data(#"{"agents":[{"id":"claude","displayName":"Claude Code","available":true,"transports":["structured","terminal"],"defaultTransport":"structured","supportsSkipPermissions":true,"forcesSkipPermissions":false},{"id":"codex","displayName":"Codex CLI","available":true,"transports":["structured"],"defaultTransport":"structured","supportsSkipPermissions":true,"forcesSkipPermissions":true},{"id":"shell","displayName":"Shell","available":true,"transports":["terminal"],"defaultTransport":"terminal"}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case "/h/dev02/api/agents":
                return (
                    Data(#"{"agents":[{"id":"claude","displayName":"Claude Code","available":true,"transports":["structured"],"defaultTransport":"structured"}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case "/h/dev01/api/workspaces", "/h/dev02/api/workspaces":
                return (
                    Data(#"{"workspaces":[{"path":"/src/repo","name":"repo","isRoot":true,"isGitRepo":true}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case "/h/dev01/api/projects", "/h/dev02/api/projects":
                return (
                    Data(#"{"projects":[{"cwd":"/src/repo","name":"repo","workspaceLabel":"~/src/repo","isGitRepo":true,"gitBranch":"main","gitStatus":"clean","chats":[],"subagents":[],"queued":[],"worktrees":[]}]}"#.utf8),
                    WorktreeMockTransport.makeHTTP(url: url, status: 200)
                )
            case "/h/dev01/api/capabilities", "/h/dev02/api/capabilities":
                return (Data(#"{"agents":[],"projects":[]}"#.utf8), WorktreeMockTransport.makeHTTP(url: url, status: 200))
            case "/h/dev01/api/planner/workspaces", "/h/dev02/api/planner/workspaces":
                return (Data(#"{"workspaces":[]}"#.utf8), WorktreeMockTransport.makeHTTP(url: url, status: 200))
            case "/h/dev01/api/planner/models", "/h/dev02/api/planner/models":
                return (Data(#"{"models":[]}"#.utf8), WorktreeMockTransport.makeHTTP(url: url, status: 200))
            default:
                return (Data("{}".utf8), WorktreeMockTransport.makeHTTP(url: url, status: 404))
            }
        }
        let cookies = WorktreeMockCookies(header: "pa_session=ok")
        let wtClient = NativeWorktreeClient(transport: transport, cookieProvider: cookies)
        let launcherClient = NativeSessionLauncherClient(transport: transport, cookieProvider: cookies)
        let store = NativeWorktreeManagerStore(service: wtClient, launcherService: launcherClient)
        let hubProfile = try ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)

        // Passing hostID: nil on a Hub profile resolves the default Hub host (`dev01`) and loads its agents.
        await store.refresh(profile: hubProfile, hostID: nil)
        XCTAssertEqual(store.selectedHostID, "dev01")
        XCTAssertEqual(store.hosts.map(\.id), ["dev01", "dev02"])
        XCTAssertEqual(store.availableAgents.map(\.id), ["claude", "codex", "shell"])
        XCTAssertTrue(store.availableAgents.first(where: { $0.id == "codex" })?.forcesSkipPermissions == true)
        XCTAssertFalse(
            transport.recordedRequests.contains(where: { $0.url?.path == "/api/workspaces" }),
            "Hub worktree refresh must route under /h/<hostId>/api/workspaces, never root /api/workspaces"
        )

        // Switching to dev02 scopes subsequent requests to /h/dev02/api/...
        await store.switchHost(to: "dev02", profile: hubProfile)
        XCTAssertEqual(store.selectedHostID, "dev02")
        XCTAssertTrue(transport.recordedRequests.contains(where: { $0.url?.path == "/h/dev02/api/projects" }))

        // Logout wipes agents, hosts, and repositories immediately.
        store.setAuthenticated(false)
        XCTAssertTrue(store.availableAgents.isEmpty)
        XCTAssertTrue(store.hosts.isEmpty)
        XCTAssertTrue(store.repositories.isEmpty)
    }

    @MainActor
    func testDelayedDeleteResponseAfterServerSwitchDiscardsStaleRemoteBranchOffer() async throws {
        final class DelayedDeleteService: NativeWorktreeService, @unchecked Sendable {
            private let lock = NSLock()
            private var continuation: CheckedContinuation<WorktreeDeleteResult, Error>?

            func fetchInventory(profile: ServerProfile, hostID: String?) async throws -> WorktreeInventorySnapshot {
                WorktreeInventorySnapshot(hostID: hostID, repositories: [])
            }

            func createWorktree(
                profile: ServerProfile,
                hostID: String?,
                request: ValidatedWorktreeCreateRequest
            ) async throws -> WorktreeCreateResult {
                WorktreeCreateResult(cwd: request.cwd, branch: request.branchName ?? "main")
            }

            func deleteWorktree(
                profile: ServerProfile,
                hostID: String?,
                request: ValidatedWorktreeDeleteRequest
            ) async throws -> WorktreeDeleteResult {
                try await withCheckedThrowingContinuation { cont in
                    lock.withLock { self.continuation = cont }
                }
            }

            func deleteRemoteBranch(
                profile: ServerProfile,
                hostID: String?,
                request: ValidatedDeleteRemoteBranchRequest
            ) async throws {}

            func resolveDelete(_ result: WorktreeDeleteResult) {
                let cont = lock.withLock { () -> CheckedContinuation<WorktreeDeleteResult, Error>? in
                    let c = continuation
                    continuation = nil
                    return c
                }
                cont?.resume(returning: result)
            }
        }

        let service = DelayedDeleteService()
        let store = NativeWorktreeManagerStore(service: service)
        let profileA = try ServerProfile(name: "Server A", urlString: "https://a.example.com", kind: .standalone)
        let entry = WorktreeEntryItem(
            cwd: "/src/app/.worktrees/feat-stale",
            name: "feat-stale",
            workspaceLabel: "~/src/app/.worktrees/feat-stale",
            mainRepoCwd: "/src/app",
            isMainCheckout: false,
            gitBranch: "feature/stale",
            gitStatus: .clean
        )

        let deleteTask = Task { @MainActor in
            await store.confirmDeleteWorktree(
                entry: entry,
                confirmedBranchName: "feature/stale",
                profile: profileA,
                hostID: nil
            )
        }

        // Wait briefly for the delete task to suspend inside `deleteWorktree`, then switch servers.
        try await Task.sleep(for: .milliseconds(30))
        store.handleServerSwitched()

        // Now deliver the delayed server response carrying a remote-branch delete offer.
        service.resolveDelete(WorktreeDeleteResult(
            ok: true,
            branch: "feature/stale",
            mainCwd: "/src/app",
            remote: WorktreeRemoteBranchRef(remoteName: "origin", remoteBranch: "feature/stale")
        ))

        let applied = await deleteTask.value
        XCTAssertFalse(applied, "Stale delete response arriving after server switch must be discarded")
        XCTAssertNil(store.pendingRemoteBranchOffer, "Stale remote-branch offer must NOT be surfaced after server switch")
        XCTAssertNil(store.statusMessage)
    }

    func testMacInspectorRouteParserExtractsStandaloneAndHubRoutesSafely() {
        let standaloneSession = MacInspectorRouteParser.parse(url: URL(string: "https://srv.example.com/#/s/sess_123"))
        XCTAssertNil(standaloneSession.hostID)
        XCTAssertEqual(standaloneSession.sessionID, "sess_123")
        XCTAssertEqual(standaloneSession.kind, .session)
        XCTAssertEqual(standaloneSession.diffRequest?.sessionId, "sess_123")

        let hubSession = MacInspectorRouteParser.parse(url: URL(string: "https://hub.example.com/#/h/dev01/s/sess_99?tab=diff"))
        XCTAssertEqual(hubSession.hostID, "dev01")
        XCTAssertEqual(hubSession.sessionID, "sess_99")
        XCTAssertEqual(hubSession.kind, .session)
        XCTAssertEqual(hubSession.diffRequest?.hostId, "dev01")

        let hubPlanner = MacInspectorRouteParser.parse(url: URL(string: "https://hub.example.com/#/h/dev02/planner/chat_7"))
        XCTAssertEqual(hubPlanner.hostID, "dev02")
        XCTAssertEqual(hubPlanner.sessionID, "chat_7")
        XCTAssertEqual(hubPlanner.kind, .plannerChat)
        XCTAssertEqual(hubPlanner.diffRequest?.initialTab, .artifacts)

        let hubHome = MacInspectorRouteParser.parse(url: URL(string: "https://hub.example.com/#/h/dev03"))
        XCTAssertEqual(hubHome.hostID, "dev03")
        XCTAssertNil(hubHome.sessionID)
        XCTAssertNil(hubHome.diffRequest)

        let badID = MacInspectorRouteParser.parse(hashRoute: "#/s/bad..id/extra")
        XCTAssertNil(badID.sessionID)
        XCTAssertNil(badID.diffRequest)
    }

    // MARK: - PA-401 Round 2 Regressions: MacInspectorSessionState Wipe, Route Reset & Stale Tokens

    func testMacInspectorSessionStateWipesEverythingOnServerSwitchAndRejectsLateResponses() throws {
        let profileA = try ServerProfile(name: "Server A", urlString: "https://server-a.example.com", kind: .hub)
        let profileB = try ServerProfile(name: "Server B", urlString: "https://server-b.example.com", kind: .standalone)

        var state = MacInspectorSessionState(activeProfileID: profileA.id)
        state.hosts = [FleetHostItem(id: "hostA", label: "Host A", online: true)]
        state.selectHost("hostA")
        state.sessions = [
            FleetSessionItem(
                sessionID: "sess-a1",
                hostID: "hostA",
                title: "Session A1",
                agent: "claude",
                agentDisplayName: "Claude",
                cwd: "/src/repo-a",
                workspaceLabel: "~/src/repo-a",
                transport: .structured,
                status: "running",
                isLive: true,
                isBusy: false
            ),
        ]
        state.selectSession(sessionID: "sess-a1", kind: .session)
        let fleetTokenA = state.beginFleetFetchToken(for: profileA.id)
        let contentTokenA = state.beginContentFetchToken(for: profileA.id)
        state.diffCwd = "/src/repo-a"
        state.diffDocument = GitDiffParser.parse("diff --git a/a.swift b/a.swift\n--- a/a.swift\n+++ b/a.swift\n@@ -1 +1 @@\n-old\n+new\n")
        state.artifacts = [
            DiffViewerArtifactItem(
                name: "plan.md",
                size: 128,
                modifiedAtMs: 1000,
                kind: "markdown",
                fileURLString: "https://server-a.example.com/api/sessions/sess-a1/artifacts/plan.md"
            ),
        ]
        state.selectedFilePath = "a.swift"
        state.selectedCodeLine = 12
        state.terminalCommandDraft = "git status"

        XCTAssertTrue(state.isFleetTokenCurrent(fleetTokenA, activeProfileID: profileA.id))
        XCTAssertTrue(state.isContentTokenCurrent(contentTokenA, activeProfileID: profileA.id))
        XCTAssertEqual(state.activeCwd, "/src/repo-a")

        // Switch from Server A to Server B: EVERYTHING wipes and Server A's in-flight tokens become invalid.
        state.wipeAll(nextProfileID: profileB.id)
        XCTAssertEqual(state.activeProfileID, profileB.id)
        XCTAssertTrue(state.hosts.isEmpty)
        XCTAssertNil(state.selectedHostID)
        XCTAssertTrue(state.sessions.isEmpty)
        XCTAssertTrue(state.shells.isEmpty)
        XCTAssertNil(state.selectedSessionID)
        XCTAssertEqual(state.diffDocument, .empty)
        XCTAssertEqual(state.diffCwd, "")
        XCTAssertNil(state.activeCwd)
        XCTAssertTrue(state.artifacts.isEmpty)
        XCTAssertNil(state.selectedFilePath)
        XCTAssertNil(state.selectedCodeLine)
        XCTAssertEqual(state.terminalCommandDraft, "")
        XCTAssertFalse(state.isFleetTokenCurrent(fleetTokenA, activeProfileID: profileB.id))
        XCTAssertFalse(state.isContentTokenCurrent(contentTokenA, activeProfileID: profileB.id))

        // Cross-origin URL left over from Server A must be ignored on Server B.
        let crossOriginResult = state.applyRoute(
            url: URL(string: "https://server-a.example.com/#/h/hostA/s/sess-a1"),
            profile: profileB
        )
        XCTAssertFalse(crossOriginResult.requiresSubstoreReset)
        XCTAssertNil(state.selectedSessionID)
        XCTAssertNil(state.selectedHostID)
    }

    func testMacInspectorSessionStateRouteAndPickerSessionChangeResetDiffCwdPlannerAndLateResponses() throws {
        let profile = try ServerProfile(name: "Local", urlString: "https://srv.example.com", kind: .standalone)
        var state = MacInspectorSessionState(activeProfileID: profile.id)
        state.sessions = [
            FleetSessionItem(
                sessionID: "sess-1",
                title: "Repo One",
                agent: "claude",
                agentDisplayName: "Claude",
                cwd: "/src/repo-one",
                workspaceLabel: "~/src/repo-one",
                transport: .structured,
                status: "running",
                isLive: true,
                isBusy: false
            ),
            FleetSessionItem(
                sessionID: "sess-2",
                title: "Repo Two",
                agent: "codex",
                agentDisplayName: "Codex",
                cwd: "/src/repo-two",
                workspaceLabel: "~/src/repo-two",
                transport: .structured,
                status: "running",
                isLive: true,
                isBusy: false
            ),
        ]

        // 1. Open Session 1 via WebView route and populate diff/files/artifacts.
        let r1 = state.applyRoute(url: URL(string: "https://srv.example.com/#/s/sess-1"), profile: profile)
        XCTAssertTrue(r1.didChangeSession)
        XCTAssertTrue(r1.requiresSubstoreReset)
        let tokenSession1 = state.beginContentFetchToken(for: profile.id)
        state.diffCwd = "/src/repo-one"
        state.diffDocument = GitDiffParser.parse("diff --git a/one.swift b/one.swift\n--- a/one.swift\n+++ b/one.swift\n@@ -1 +1 @@\n-a\n+b\n")
        state.artifacts = [
            DiffViewerArtifactItem(
                name: "report.md",
                size: 42,
                modifiedAtMs: 2000,
                kind: "markdown",
                fileURLString: "https://srv.example.com/api/sessions/sess-1/artifacts/report.md"
            ),
        ]
        state.selectedFilePath = "one.swift"
        state.selectedCodeLine = 5
        XCTAssertEqual(state.activeCwd, "/src/repo-one")

        // Re-applying identical route does NOT needlessly wipe state.
        let r1Again = state.applyRoute(url: URL(string: "https://srv.example.com/#/s/sess-1"), profile: profile)
        XCTAssertFalse(r1Again.requiresSubstoreReset)
        XCTAssertEqual(state.selectedFilePath, "one.swift")
        XCTAssertTrue(state.isContentTokenCurrent(tokenSession1, activeProfileID: profile.id))

        // 2. Navigate in WebView to Session 2: resets diffCwd, diff, artifacts, selectedFilePath,
        // bumps generation so Session 1's late response is rejected, and activeCwd resolves to Repo Two (NOT Repo One).
        let r2 = state.applyRoute(url: URL(string: "https://srv.example.com/#/s/sess-2"), profile: profile)
        XCTAssertTrue(r2.didChangeSession)
        XCTAssertTrue(r2.requiresSubstoreReset)
        XCTAssertEqual(state.selectedSessionID, "sess-2")
        XCTAssertEqual(state.diffCwd, "")
        XCTAssertEqual(state.diffDocument, .empty)
        XCTAssertTrue(state.artifacts.isEmpty)
        XCTAssertNil(state.selectedFilePath)
        XCTAssertNil(state.selectedCodeLine)
        XCTAssertEqual(state.activeCwd, "/src/repo-two", "activeCwd must use Session 2's cwd, never Session 1's stale diffCwd")
        XCTAssertFalse(state.isContentTokenCurrent(tokenSession1, activeProfileID: profile.id))

        // 3. Populate Session 2 diff, then navigate in WebView to a Planner Chat:
        // diffDocument and diffCwd must be cleared immediately so Session 2's diff never stays on screen.
        let tokenSession2 = state.beginContentFetchToken(for: profile.id)
        state.diffCwd = "/src/repo-two"
        state.diffDocument = GitDiffParser.parse("diff --git a/two.swift b/two.swift\n--- a/two.swift\n+++ b/two.swift\n@@ -1 +1 @@\n-x\n+y\n")
        state.selectedFilePath = "two.swift"

        let rPlanner = state.applyRoute(url: URL(string: "https://srv.example.com/#/planner/chat-9"), profile: profile)
        XCTAssertTrue(rPlanner.didChangeSession)
        XCTAssertTrue(rPlanner.requiresSubstoreReset)
        XCTAssertEqual(state.selectedSessionID, "chat-9")
        XCTAssertEqual(state.selectedSessionKind, .plannerChat)
        XCTAssertEqual(state.diffDocument, .empty, "Switching to a planner chat must clear the previous coding session's diff")
        XCTAssertEqual(state.diffCwd, "")
        XCTAssertNil(state.activeCwd, "Planner chats must not expose a previous coding session's cwd")
        XCTAssertNil(state.selectedFilePath)
        XCTAssertFalse(state.isContentTokenCurrent(tokenSession2, activeProfileID: profile.id))

        // 4. Manual session picker change uses the exact same selectSession() path and invalidates late responses.
        let tokenPlanner = state.beginContentFetchToken(for: profile.id)
        let changedByPicker = state.selectSession(sessionID: "sess-1", kind: .session)
        XCTAssertTrue(changedByPicker)
        XCTAssertEqual(state.selectedSessionID, "sess-1")
        XCTAssertEqual(state.selectedSessionKind, .session)
        XCTAssertFalse(state.isContentTokenCurrent(tokenPlanner, activeProfileID: profile.id))

        // 5. Tab refresh bumps contentGeneration without cancelling an in-flight fleet snapshot fetch.
        let fleetToken = state.beginFleetFetchToken(for: profile.id)
        let firstTabToken = state.beginContentFetchToken(for: profile.id)
        let secondTabToken = state.beginContentFetchToken(for: profile.id)
        XCTAssertTrue(state.isFleetTokenCurrent(fleetToken, activeProfileID: profile.id))
        XCTAssertFalse(state.isContentTokenCurrent(firstTabToken, activeProfileID: profile.id))
        XCTAssertTrue(state.isContentTokenCurrent(secondTabToken, activeProfileID: profile.id))
    }

    // MARK: - PA-438: macOS Resizable Inspector Divider Clamping, Reset, Stepping & Restart Persistence

    func testMacDividerUpdatedRatioEliminatesMinWidthDeadZoneAndClampsCleanly() {
        // 880pt macOS window with 1pt hairline divider -> available = 879pt.
        // Saved ratio 0.72 wants primary = 632.88pt, which resolvePaneWidths clamps
        // to 879 - 260 = 619pt to honor minInspectorPaneWidth (260pt).
        let clampedWidths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidth: 880,
            primaryRatio: WorkspaceSplitLayoutCalculator.maxPrimaryRatio,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
        )
        XCTAssertEqual(clampedWidths.dividerWidth, 1, accuracy: 0.001)
        XCTAssertEqual(clampedWidths.inspectorWidth, WorkspaceSplitLayoutCalculator.minInspectorPaneWidth, accuracy: 0.001)
        XCTAssertEqual(clampedWidths.totalWidth, 880, accuracy: 0.001)

        // Dragging 20pt left immediately widens the inspector by ~20pt (zero dead zone).
        let afterLeftDrag = WorkspaceSplitLayoutCalculator.updatedRatio(
            startingRatio: WorkspaceSplitLayoutCalculator.maxPrimaryRatio,
            dragTranslationX: -20,
            totalWidth: 880,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
        )
        let widenedWidths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidth: 880,
            primaryRatio: afterLeftDrag,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
        )
        XCTAssertEqual(widenedWidths.inspectorWidth, WorkspaceSplitLayoutCalculator.minInspectorPaneWidth + 20, accuracy: 1.0)

        // Dragging further right stays clamped at minInspectorPaneWidth.
        let afterRightDrag = WorkspaceSplitLayoutCalculator.updatedRatio(
            startingRatio: WorkspaceSplitLayoutCalculator.maxPrimaryRatio,
            dragTranslationX: 50,
            totalWidth: 880,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
        )
        let stillClamped = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidth: 880,
            primaryRatio: afterRightDrag,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
        )
        XCTAssertEqual(stillClamped.inspectorWidth, WorkspaceSplitLayoutCalculator.minInspectorPaneWidth, accuracy: 0.001)

        // Non-finite translation returns the clamped base ratio safely.
        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.updatedRatio(
                startingRatio: 0.60,
                dragTranslationX: .nan,
                totalWidth: 1200,
                dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
            ),
            0.60,
            accuracy: 0.0001
        )
    }

    func testSteppedRatioWidensNarrowsClampsAndIgnoresInvalidSteps() {
        let total: Double = 1001 // available = 1000 with 1pt mac divider
        let start = WorkspaceSplitLayoutCalculator.defaultPrimaryRatio // 0.54 -> primary 540, inspector 460

        // Increment widens the right-hand inspector (decreases primaryRatio by 40/1000 = 0.04).
        let wider = WorkspaceSplitLayoutCalculator.steppedRatio(
            currentRatio: start,
            direction: .widenInspector,
            stepWidth: 40,
            totalWidth: total,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
        )
        XCTAssertEqual(wider, 0.50, accuracy: 0.0001)

        // Decrement narrows the right-hand inspector (increases primaryRatio by 40/1000 = 0.04).
        let narrower = WorkspaceSplitLayoutCalculator.steppedRatio(
            currentRatio: start,
            direction: .narrowInspector,
            stepWidth: 40,
            totalWidth: total,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
        )
        XCTAssertEqual(narrower, 0.58, accuracy: 0.0001)

        // Clamps cleanly at minPrimaryRatio and maxPrimaryRatio.
        let clampedWide = WorkspaceSplitLayoutCalculator.steppedRatio(
            currentRatio: WorkspaceSplitLayoutCalculator.minPrimaryRatio,
            direction: .widenInspector,
            stepWidth: 40,
            totalWidth: total,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
        )
        XCTAssertEqual(clampedWide, WorkspaceSplitLayoutCalculator.minPrimaryRatio, accuracy: 0.0001)

        let clampedNarrow = WorkspaceSplitLayoutCalculator.steppedRatio(
            currentRatio: WorkspaceSplitLayoutCalculator.maxPrimaryRatio,
            direction: .narrowInspector,
            stepWidth: 40,
            totalWidth: total,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
        )
        XCTAssertEqual(clampedNarrow, WorkspaceSplitLayoutCalculator.maxPrimaryRatio, accuracy: 0.0001)

        // Invalid step sizes (0, negative, NaN, infinity) return clamped current ratio.
        for badStep in [0.0, -20.0, .nan, .infinity] {
            XCTAssertEqual(
                WorkspaceSplitLayoutCalculator.steppedRatio(
                    currentRatio: 0.60,
                    direction: .widenInspector,
                    stepWidth: badStep,
                    totalWidth: total,
                    dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
                ),
                0.60,
                accuracy: 0.0001
            )
        }

        XCTAssertEqual(
            WorkspaceSplitLayoutCalculator.resetPrimaryRatio(),
            WorkspaceSplitLayoutCalculator.defaultPrimaryRatio,
            accuracy: 0.0001
        )
    }

    @MainActor
    func testMacInspectorStoreResizesResetsStepsAndSurvivesRestartWithoutAffectingIPad() {
        let suiteName = "com.shifamily.pocketagent.tests.macResize.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let prefs = WorkspaceSplitPreferencesStore(defaults: defaults)
        prefs.savePrimaryRatio(0.65, for: .ipadLandscape)

        // Initialized directly for .mac: loads mac defaults (Info tab, defaultPrimaryRatio).
        let store1 = WorkspaceInspectorStore(preferences: prefs, initialDeviceClass: .mac)
        XCTAssertEqual(store1.activeDeviceClass, .mac)
        XCTAssertEqual(store1.selectedTab, .info)
        XCTAssertEqual(store1.primaryRatio, WorkspaceSplitLayoutCalculator.defaultPrimaryRatio, accuracy: 0.0001)

        // Adjust wider via VoiceOver step and verify persistence across a simulated restart.
        store1.adjustInspectorWidth(
            .widenInspector,
            stepWidth: 60,
            totalWidth: 1001,
            dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth,
            persist: true
        )
        XCTAssertEqual(store1.primaryRatio, 0.48, accuracy: 0.0001)

        // App Lock transient wipe preserves the non-secret persisted ratio.
        store1.setLocked(true)
        let restarted = WorkspaceInspectorStore(preferences: prefs, initialDeviceClass: .mac)
        XCTAssertEqual(restarted.primaryRatio, 0.48, accuracy: 0.0001)

        // Double-click reset restores defaultPrimaryRatio and persists across restart.
        restarted.resetPrimaryRatio(persist: true)
        XCTAssertEqual(restarted.primaryRatio, WorkspaceSplitLayoutCalculator.defaultPrimaryRatio, accuracy: 0.0001)
        let afterResetRestart = WorkspaceInspectorStore(preferences: prefs, initialDeviceClass: .mac)
        XCTAssertEqual(afterResetRestart.primaryRatio, WorkspaceSplitLayoutCalculator.defaultPrimaryRatio, accuracy: 0.0001)

        // iPad preference remains completely untouched.
        XCTAssertEqual(prefs.loadPrimaryRatio(for: .ipadLandscape), 0.65, accuracy: 0.0001)
    }
}
