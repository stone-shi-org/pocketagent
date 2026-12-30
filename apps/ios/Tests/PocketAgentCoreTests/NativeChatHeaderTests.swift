import Foundation
import XCTest
@testable import PocketAgentCore

private final class StubHeaderStructuredSocket: NativeStructuredSessionSocket, @unchecked Sendable {
    private let lock = NSLock()
    private var _sentModes: [String] = []
    private var _interrupted = 0
    private var _closed = false

    var sentModes: [String] {
        lock.lock()
        defer { lock.unlock() }
        return _sentModes
    }

    func sendPrompt(text: String, attachmentIDs: [String]) async throws {}
    func sendInterrupt() async throws {
        lock.withLock {
            _interrupted += 1
        }
    }
    func sendMode(_ modeID: String) async throws {
        lock.withLock {
            _sentModes.append(modeID)
        }
    }
    func close() {
        lock.withLock {
            _closed = true
        }
    }
}

private final class StubHeaderChatService: NativeChatService, @unchecked Sendable {
    private let lock = NSLock()
    var historyEvents: [NativeChatEvent] = []
    var sessionDetail: NativeChatSessionMetadata?
    var plannerDetail: NativeChatPlannerMetadata?
    var browserScope: NativeChatSharedBrowserScope?
    var artifactsSummary: NativeChatSessionArtifactsSummary = .empty
    var plannerArtifactsCount: Int = 0
    var plannerSubagents: [NativeChatBackgroundTaskItem] = []
    var docWorkspaces: [NativeChatAttachedDocWorkspace] = []
    var docWorkspaceFileCount: Int = 0
    var geminiStatus: NativeChatGeminiLiveStatus = .default
    let socket = StubHeaderStructuredSocket()

    private var _stoppedSessions: [String] = []
    private var _updatedDocWorkspaceIDs: [String?] = []
    private var _continuedSessions: [String] = []

    var stoppedSessions: [String] {
        lock.lock()
        defer { lock.unlock() }
        return _stoppedSessions
    }
    var updatedDocWorkspaceIDs: [String?] {
        lock.lock()
        defer { lock.unlock() }
        return _updatedDocWorkspaceIDs
    }
    var continuedSessions: [String] {
        lock.lock()
        defer { lock.unlock() }
        return _continuedSessions
    }

    func fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) async throws -> [NativeChatEvent] {
        historyEvents
    }
    func subscribePlannerEvents(profile: ServerProfile, chatID: String, hostID: String?, onEvent: @escaping @Sendable (NativeChatEvent) -> Void) async throws {
        try? await Task.sleep(nanoseconds: 5_000_000_000)
    }
    func sendPlannerMessage(profile: ServerProfile, chatID: String, hostID: String?, content: String, attachmentIDs: [String], onEvent: @escaping @Sendable (NativeChatEvent) -> Void) async throws {}
    func queuePlannerMessage(profile: ServerProfile, chatID: String, hostID: String?, content: String, attachmentIDs: [String]) async throws -> Int { 0 }
    func resolvePlannerApproval(profile: ServerProfile, chatID: String, hostID: String?, approvalID: String, choice: NativeChatApprovalChoice, onEvent: @escaping @Sendable (NativeChatEvent) -> Void) async throws {}
    func interruptPlannerChat(profile: ServerProfile, chatID: String, hostID: String?) async throws {}
    func resolveSessionPermission(profile: ServerProfile, sessionID: String, hostID: String?, requestID: String, choice: NativeChatApprovalChoice) async throws {}
    func connectStructuredSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        onFrame: @escaping @Sendable (NativeStructuredWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeChatError?) -> Void
    ) async throws -> NativeStructuredSessionSocket {
        onFrame(.attached(status: "running", busy: false, epoch: "ep-1", replayEvents: [], pendingPermissions: []))
        return socket
    }
    func uploadAttachment(profile: ServerProfile, hostID: String?, fileName: String, mimeType: String, data: Data) async throws -> String { "att-1" }
    func markRead(profile: ServerProfile, target: FastPathTargetSelection) async {}

    func fetchSessionDetail(profile: ServerProfile, sessionID: String, hostID: String?) async throws -> NativeChatSessionMetadata? {
        sessionDetail
    }
    func stopSession(profile: ServerProfile, sessionID: String, hostID: String?) async throws {
        lock.withLock {
            _stoppedSessions.append(sessionID)
        }
    }
    func scheduleContinueAfterLimit(profile: ServerProfile, sessionID: String, hostID: String?) async throws {
        lock.withLock {
            _continuedSessions.append(sessionID)
        }
    }
    func fetchSharedBrowserScope(profile: ServerProfile, hostID: String?, sessionID: String?, plannerChatID: String?) async throws -> NativeChatSharedBrowserScope? {
        browserScope
    }
    func fetchSessionArtifactsSummary(profile: ServerProfile, sessionID: String, hostID: String?) async throws -> NativeChatSessionArtifactsSummary {
        artifactsSummary
    }
    func fetchPlannerChatDetail(profile: ServerProfile, chatID: String, hostID: String?) async throws -> NativeChatPlannerMetadata? {
        plannerDetail
    }
    func fetchPlannerArtifactsCount(profile: ServerProfile, chatID: String, hostID: String?) async throws -> Int {
        plannerArtifactsCount
    }
    func fetchPlannerSubagents(profile: ServerProfile, chatID: String, hostID: String?) async throws -> [NativeChatBackgroundTaskItem] {
        plannerSubagents
    }
    func fetchDocWorkspaces(profile: ServerProfile, hostID: String?) async throws -> [NativeChatAttachedDocWorkspace] {
        docWorkspaces
    }
    func fetchDocWorkspaceFileCount(profile: ServerProfile, workspaceID: String, hostID: String?) async throws -> (workspace: NativeChatAttachedDocWorkspace?, fileCount: Int) {
        (docWorkspaces.first(where: { $0.id == workspaceID }), docWorkspaceFileCount)
    }
    func updatePlannerChatDocWorkspace(profile: ServerProfile, chatID: String, hostID: String?, docWorkspaceID: String?) async throws -> NativeChatPlannerMetadata? {
        lock.withLock {
            _updatedDocWorkspaceIDs.append(docWorkspaceID)
        }
        guard let existing = plannerDetail else { return nil }
        let updated = NativeChatPlannerMetadata(
            id: existing.id,
            workspaceId: existing.workspaceId,
            workspaceName: existing.workspaceName,
            title: existing.title,
            lastModelId: existing.lastModelId,
            skipToolApprovalsEnabled: existing.skipToolApprovalsEnabled,
            parentChatId: existing.parentChatId,
            docWorkspaceId: docWorkspaceID,
            docWorkspaceName: docWorkspaces.first(where: { $0.id == docWorkspaceID })?.name,
            docWorkspaceAutoApproveEdits: docWorkspaces.first(where: { $0.id == docWorkspaceID })?.autoApproveEdits ?? false,
            pendingWakeTimer: existing.pendingWakeTimer,
            pendingSubagentsCount: existing.pendingSubagentsCount,
            busy: existing.busy
        )
        plannerDetail = updated
        return updated
    }
    func fetchGeminiLiveStatus(profile: ServerProfile, hostID: String?, workspaceID: String?) async throws -> NativeChatGeminiLiveStatus {
        geminiStatus
    }
}

final class NativeChatHeaderTests: XCTestCase {
    // MARK: - §1 Disclosures Sorting & Formatting

    func testDisclosureSortingPreservesSeverityOrderAndCallerStability() {
        let items = [
            NativeDisclosureItem(id: "info-1", variant: .info, icon: .search, label: "Notes search", detail: "Read-only"),
            NativeDisclosureItem(id: "warn-1", variant: .warn, icon: .info, label: "Edits auto-approved", detail: "Workspace edits"),
            NativeDisclosureItem(id: "danger-1", variant: .danger, icon: .shield, label: "Auto-approve", detail: "Bypassed"),
            NativeDisclosureItem(id: "warn-2", variant: .warn, icon: .laptop, label: "Desktop MCP", detail: "Desktop control"),
            NativeDisclosureItem(id: "info-2", variant: .info, icon: .info, label: "Gemini Live", detail: "Audio to Google"),
        ]

        let sorted = NativeDisclosureBuilder.sort(items)
        XCTAssertEqual(sorted.map(\.id), ["danger-1", "warn-1", "warn-2", "info-1", "info-2"])

        let summary = NativeDisclosureBuilder.pillSummary(for: items)
        XCTAssertEqual(summary?.primary.id, "danger-1")
        XCTAssertEqual(summary?.extraCount, 4)
        XCTAssertEqual(summary?.totalCount, 5)
        XCTAssertEqual(summary?.wideTitle, "Auto-approve +4")
        XCTAssertEqual(summary?.compactCountText, "5")
        XCTAssertTrue(summary?.hoverTooltip.contains("Auto-approve — Bypassed") == true)
        XCTAssertTrue(summary?.hoverTooltip.contains("Desktop MCP — Desktop control") == true)
        XCTAssertNil(NativeDisclosureBuilder.pillSummary(for: []))
    }

    func testCodingSessionDisclosuresCoverAutoApproveModesAndMcpFlags() {
        XCTAssertFalse(NativeDisclosureBuilder.isAutoApprovingAgentMode(nil))
        XCTAssertFalse(NativeDisclosureBuilder.isAutoApprovingAgentMode("default"))
        XCTAssertFalse(NativeDisclosureBuilder.isAutoApprovingAgentMode("plan"))
        XCTAssertFalse(NativeDisclosureBuilder.isAutoApprovingAgentMode("dontAsk"))
        XCTAssertTrue(NativeDisclosureBuilder.isAutoApprovingAgentMode("auto"))
        XCTAssertTrue(NativeDisclosureBuilder.isAutoApprovingAgentMode("accept-edits"))
        XCTAssertTrue(NativeDisclosureBuilder.isAutoApprovingAgentMode("bypassPermissions"))
        XCTAssertTrue(NativeDisclosureBuilder.isAutoApprovingAgentMode("future-unknown-mode"))

        let session = NativeChatSessionMetadata(
            id: "s-1",
            agentDisplayName: "Antigravity",
            skipPermissionsEnabled: false,
            providerDisclosure: "Routed via third-party endpoint.",
            approvalDisclosure: "In-workspace edits are auto-approved.",
            fleetMcpAttached: true,
            notesMcpAttached: true,
            browserMcpAttached: true,
            desktopMcpAttached: true
        )
        let disclosures = NativeDisclosureBuilder.buildCodingSessionDisclosures(
            session: session,
            currentModeID: "auto",
            currentModeLabel: "Auto"
        )
        XCTAssertEqual(disclosures.first?.id, "auto-approve")
        XCTAssertEqual(disclosures.first?.variant, .danger)
        XCTAssertEqual(disclosures.first?.label, "Auto-approve · Auto")
        XCTAssertEqual(disclosures.last?.id, "notes-mcp")
        XCTAssertEqual(disclosures.last?.variant, .info)
        XCTAssertEqual(disclosures.count, 7)
    }

    func testPlannerDisclosuresRespectVersionStoreAndGeminiLiveOption() {
        let chat = NativeChatPlannerMetadata(
            id: "p-1",
            workspaceName: "Assistant",
            skipToolApprovalsEnabled: true,
            docWorkspaceId: "ws-1",
            docWorkspaceName: "Specs",
            docWorkspaceAutoApproveEdits: true
        )
        let wsWithVersions = NativeChatAttachedDocWorkspace(
            id: "ws-1",
            name: "Specs",
            autoApproveEdits: true,
            versionStoreAvailable: true
        )
        let items = NativeDisclosureBuilder.buildPlannerChatDisclosures(
            chat: chat,
            attachedDocWorkspace: wsWithVersions,
            geminiLiveStatus: NativeChatGeminiLiveStatus(selectedForAgent: true, serverAvailable: false),
            includeGeminiLiveInPill: true
        )
        XCTAssertEqual(items.map(\.id), ["skip-tool-approvals", "workspace-auto-approve-edits", "gemini-live"])
        XCTAssertEqual(items[0].variant, .danger)
        XCTAssertEqual(items[1].variant, .warn)
        XCTAssertEqual(items[2].variant, .warn)

        // When versionStoreAvailable is false, workspace auto-approve disclosure is omitted (edits aren't auto-approved).
        let wsNoVersions = NativeChatAttachedDocWorkspace(
            id: "ws-1",
            name: "Specs",
            autoApproveEdits: true,
            versionStoreAvailable: false
        )
        let itemsNoVersions = NativeDisclosureBuilder.buildPlannerChatDisclosures(
            chat: chat,
            attachedDocWorkspace: wsNoVersions
        )
        XCTAssertEqual(itemsNoVersions.map(\.id), ["skip-tool-approvals"])
    }

    // MARK: - §2 & §3 Formatting Helpers (Holder Mode, Context Meter, Git Context, Background Tasks)

    func testHolderModeFormattingCoversPaHolderTmuxAndDirectReasons() {
        let held = NativeChatSessionMetadata(id: "s1", holderMode: "held")
        XCTAssertEqual(NativeChatHeaderFormatter.describeHolderMode(session: held)?.mode, .held)
        XCTAssertEqual(NativeChatHeaderFormatter.describeHolderMode(session: held)?.label, "pa-holder")

        let tmux = NativeChatSessionMetadata(id: "s2", backend: "tmux", transport: "terminal")
        XCTAssertEqual(NativeChatHeaderFormatter.describeHolderMode(session: tmux)?.mode, .tmux)
        XCTAssertEqual(NativeChatHeaderFormatter.describeHolderMode(session: tmux)?.label, "tmux")

        let direct = NativeChatSessionMetadata(
            id: "s3",
            backend: "direct",
            transport: "structured",
            holderMode: "direct",
            holderDirectReason: "setting_disabled"
        )
        let directPres = NativeChatHeaderFormatter.describeHolderMode(session: direct)
        XCTAssertEqual(directPres?.mode, .direct)
        XCTAssertEqual(directPres?.label, "direct")
        XCTAssertTrue(directPres?.tooltip.contains("Keep agents running across restarts") == true)
    }

    func testContextUsageMeterThresholdsAndSubOnePercent() {
        let tiny = NativeChatHeaderFormatter.formatContextUsage(NativeContextUsage(usedTokens: 50, contextWindow: 200_000))
        XCTAssertEqual(tiny.percent, 0)
        XCTAssertEqual(tiny.label, "<1% of context")
        XCTAssertEqual(tiny.level, .normal)
        XCTAssertEqual(tiny.detail, "50 / 200,000 tokens (<1% of context)")

        let warn = NativeChatHeaderFormatter.formatContextUsage(NativeContextUsage(usedTokens: 160_000, contextWindow: 200_000))
        XCTAssertEqual(warn.percent, 80)
        XCTAssertEqual(warn.level, .warn)

        let danger = NativeChatHeaderFormatter.formatContextUsage(NativeContextUsage(usedTokens: 190_000, contextWindow: 200_000))
        XCTAssertEqual(danger.percent, 95)
        XCTAssertEqual(danger.level, .danger)
    }

    func testGitContextResolutionAndMergePreservesRestFields() {
        let wt = FleetProjectItem(
            cwd: "/repos/app/.worktrees/feature-ui",
            name: "feature-ui",
            workspaceLabel: "app/.worktrees/feature-ui",
            isGitRepo: true,
            gitBranch: "feature/ui",
            gitStatus: "dirty"
        )
        let repo = FleetProjectItem(
            cwd: "/repos/app",
            name: "app",
            workspaceLabel: "app",
            isGitRepo: true,
            gitBranch: "master",
            gitStatus: "clean",
            worktrees: [wt]
        )

        let restMeta = NativeChatSessionMetadata(
            id: "s1",
            cwd: "/repos/app/.worktrees/feature-ui/apps/ios",
            workspaceLabel: "app/.worktrees/feature-ui",
            gitBranch: "feature/ui",
            gitStatus: "dirty",
            gitCommit: "29d4e4af3cf3db7aa551e1c6988cf31bee8c4a58",
            worktreeName: "feature-ui"
        )
        let ctx = NativeChatHeaderFormatter.resolveGitContext(session: restMeta, projects: [repo])
        XCTAssertEqual(ctx?.projectName, "app")
        XCTAssertEqual(ctx?.worktreeName, "feature-ui")
        XCTAssertEqual(ctx?.gitBranch, "feature/ui")
        XCTAssertEqual(ctx?.gitStatus, "dirty")

        // WS `status` frame without git fields preserves REST git metadata via `mergingGitMetadata`.
        let wsMeta = NativeChatSessionMetadata(
            id: "s1",
            cwd: "/repos/app/.worktrees/feature-ui/apps/ios",
            workspaceLabel: "app/.worktrees/feature-ui",
            busy: true
        )
        let merged = wsMeta.mergingGitMetadata(from: restMeta)
        XCTAssertEqual(merged.gitBranch, "feature/ui")
        XCTAssertEqual(merged.gitStatus, "dirty")
        XCTAssertEqual(merged.gitCommit, "29d4e4af3cf3db7aa551e1c6988cf31bee8c4a58")
        XCTAssertTrue(merged.busy)

        let tooltip = NativeChatHeaderFormatter.formatGitTooltip(session: merged, git: ctx!)
        XCTAssertTrue(tooltip.contains("app / feature-ui"))
        XCTAssertTrue(tooltip.contains("feature/ui"))
        XCTAssertTrue(tooltip.contains("29d4e4a"))
        XCTAssertTrue(tooltip.contains("Uncommitted changes"))
    }

    func testBackgroundTasksSummaryAndCommandSummarizer() {
        let preview = NativeChatHeaderFormatter.summarizeBackgroundCommand(
            "npm run build > /tmp/out.log 2>&1 && npm test"
        )
        XCTAssertEqual(preview, "npm run build…")
        XCTAssertEqual(NativeChatHeaderFormatter.formatWakeCountdown(remainingMs: 125_000), "2m 5s")
        XCTAssertEqual(NativeChatHeaderFormatter.formatWakeCountdown(remainingMs: 0), "waking…")

        let cmdSummary = NativeChatHeaderFormatter.describeBackgroundTasks(
            [.command(id: "c1", command: "pnpm test")],
            nowMs: 1_000
        )
        XCTAssertEqual(cmdSummary.label, "1 background task")
        XCTAssertEqual(cmdSummary.preview, "pnpm test")

        let timerSummary = NativeChatHeaderFormatter.describeBackgroundTasks(
            [.wakeTimer(id: "t1", dueAtMs: 61_000, delaySeconds: 60)],
            nowMs: 1_000
        )
        XCTAssertEqual(timerSummary.label, "Wake in 1m")
    }

    func testRequestBuildersEncodeNullDocWorkspaceAndWsModeFrame() throws {
        let modeFrame = NativeChatRequestBuilder.encodeWSSetModeFrame(sessionID: "s1", mode: "plan")
        let modeDict = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data((modeFrame ?? "").utf8)) as? [String: Any]
        )
        XCTAssertEqual(modeDict["type"] as? String, "mode")
        XCTAssertEqual(modeDict["sessionId"] as? String, "s1")
        XCTAssertEqual(modeDict["mode"] as? String, "plan")

        // Detaching a doc workspace MUST encode explicit JSON `null` (`{"docWorkspaceId":null}`).
        let detachReq = try XCTUnwrap(
            NativeChatRequestBuilder.plannerUpdateDocWorkspaceRequest(
                baseURLString: "https://dev.example.com",
                hostID: "h1",
                chatID: "chat-1",
                docWorkspaceID: nil,
                cookieHeader: "pocketagent_sid=abc"
            )
        )
        XCTAssertEqual(detachReq.httpMethod, "PATCH")
        XCTAssertEqual(detachReq.url?.path, "/h/h1/api/planner/chats/chat-1")
        let detachStr = try XCTUnwrap(detachReq.httpBody.flatMap { String(data: $0, encoding: .utf8) })
        XCTAssertTrue(detachStr.contains("\"docWorkspaceId\":null"), "Expected explicit null, got \(detachStr)")
    }

    // MARK: - Store Integration & App Lock Wipe

    @MainActor
    func testChatStoreTracksHeaderMetadataModesTouchedFilesAndWipesOnLock() async throws {
        let profile = try ServerProfile(name: "Dev", urlString: "https://dev.example.com", kind: .standalone)
        let service = StubHeaderChatService()
        service.sessionDetail = NativeChatSessionMetadata(
            id: "s-1",
            title: "Header Parity",
            agent: "agy",
            agentDisplayName: "Antigravity",
            cwd: "/repos/pa",
            workspaceLabel: "pa",
            status: "running",
            backgroundCommands: ["swift test"],
            desktopMcpAttached: true,
            holderMode: "held",
            additionalDirectories: ["/repos/shared"],
            model: "gemini-3-pro",
            gitBranch: "feature/ui",
            gitStatus: "dirty"
        )
        service.browserScope = NativeChatSharedBrowserScope(id: "proj-1", label: "PA", state: "running")
        service.artifactsSummary = NativeChatSessionArtifactsSummary(supported: true, totalCount: 3, primaryCount: 2)
        service.historyEvents = [
            .modesAvailable(modes: [
                NativeAgentModeInfo(id: "default", name: "Default", description: "Ask before edits"),
                NativeAgentModeInfo(id: "plan", name: "Plan", description: "Read-only planning"),
                NativeAgentModeInfo(id: "auto", name: "Auto", description: "Auto-approves"),
            ]),
            .modeChanged(mode: "default"),
            .contextUsage(usedTokens: 150_000, contextWindow: 200_000),
            .toolUse(id: "t1", name: "Edit", summary: "Edit a.swift", filePath: "/repos/pa/a.swift", inputPreview: nil),
            .toolUse(id: "t2", name: "Edit", summary: "Edit a.swift again", filePath: "/repos/pa/a.swift", inputPreview: nil),
            .toolUse(id: "t3", name: "Write", summary: "Write b.swift", filePath: "/repos/pa/b.swift", inputPreview: nil),
            .rateLimit(NativeRateLimitInfo(provider: "claude", resetsAtLabel: "in 2h")),
        ]

        let store = NativeChatStore(service: service)
        let target = FastPathTargetSelection.codingSession(
            sessionID: "s-1",
            hostID: nil,
            title: "Header Parity",
            agentDisplayName: "Antigravity",
            cwd: "/repos/pa",
            isLive: true
        )
        await store.open(target: target, profile: profile)
        await store.refreshHeaderMetadata(profile: profile)

        XCTAssertEqual(store.sessionMetadata?.gitBranch, "feature/ui")
        XCTAssertEqual(store.sharedBrowser?.id, "proj-1")
        XCTAssertEqual(store.primaryArtifactCount, 2)
        XCTAssertEqual(store.availableModes.count, 3)
        XCTAssertEqual(store.effectiveModeID, "default")
        XCTAssertEqual(store.contextUsage?.usedTokens, 150_000)
        XCTAssertEqual(store.touchedFiles, ["/repos/pa/a.swift", "/repos/pa/b.swift"])
        XCTAssertEqual(store.effectiveRateLimit?.resetsAtLabel, "in 2h")
        XCTAssertEqual(store.backgroundTasks.count, 1)

        // Switching mode sends WS `mode` frame.
        await store.setAgentMode("plan", profile: profile)
        XCTAssertEqual(service.socket.sentModes, ["plan"])
        XCTAssertEqual(store.effectiveModeID, "plan")

        // Scheduling continue-after-limit hits endpoint.
        let scheduled = await store.scheduleContinueAfterLimit(profile: profile)
        XCTAssertTrue(scheduled)
        XCTAssertEqual(service.continuedSessions, ["s-1"])

        // New user prompt clears rate limit banner.
        store.applyEvent(.userPrompt(id: "u1", text: "Continue", attachmentNames: []), source: .structuredWS)
        XCTAssertNil(store.effectiveRateLimit)

        // Explicit stop session terminates and updates badge status.
        let stopped = await store.stopActiveCodingSession(profile: profile)
        XCTAssertTrue(stopped)
        XCTAssertEqual(service.stoppedSessions, ["s-1"])
        XCTAssertFalse(store.sessionIsLive)
        XCTAssertEqual(store.sessionStatusBadge, .killed)

        // App Lock wipes ALL header metadata strictly in memory.
        store.setLocked(true)
        XCTAssertNil(store.sessionMetadata)
        XCTAssertNil(store.sharedBrowser)
        XCTAssertTrue(store.availableModes.isEmpty)
        XCTAssertTrue(store.touchedFiles.isEmpty)
        XCTAssertNil(store.contextUsage)
        XCTAssertEqual(store.primaryArtifactCount, 0)
    }

    @MainActor
    func testChatStoreLoadsPlannerHeaderDocWorkspaceAndParentChat() async throws {
        let profile = try ServerProfile(name: "Dev", urlString: "https://dev.example.com", kind: .standalone)
        let service = StubHeaderChatService()
        service.plannerDetail = NativeChatPlannerMetadata(
            id: "chat-sub",
            workspaceId: "pw-1",
            workspaceName: "Researcher",
            title: "Subtask",
            skipToolApprovalsEnabled: false,
            parentChatId: "chat-parent",
            docWorkspaceId: nil
        )
        service.docWorkspaces = [
            NativeChatAttachedDocWorkspace(id: "dw-1", name: "Reports", path: "/docs/reports", autoApproveEdits: true, versionStoreAvailable: true),
        ]
        service.docWorkspaceFileCount = 4
        service.plannerArtifactsCount = 3
        service.geminiStatus = NativeChatGeminiLiveStatus(selectedForAgent: true, serverAvailable: true)

        let store = NativeChatStore(service: service)
        let target = FastPathTargetSelection.plannerChat(
            chatID: "chat-sub",
            hostID: nil,
            title: "Subtask",
            workspaceName: "Researcher"
        )
        await store.open(target: target, profile: profile)
        await store.refreshHeaderMetadata(profile: profile)

        XCTAssertEqual(store.plannerMetadata?.parentChatId, "chat-parent")
        XCTAssertEqual(store.artifactsTotalCount, 3)
        XCTAssertTrue(store.geminiLiveStatus.isConfigured)
        XCTAssertNil(store.attachedDocWorkspace)

        // Attach doc workspace -> updates workspace & file count.
        let attached = await store.attachDocWorkspace("dw-1", profile: profile)
        XCTAssertTrue(attached)
        XCTAssertEqual(store.attachedDocWorkspace?.id, "dw-1")
        XCTAssertEqual(store.attachedDocWorkspaceFileCount, 4)

        // Detach doc workspace -> clears workspace & file count.
        let detached = await store.attachDocWorkspace(nil, profile: profile)
        XCTAssertTrue(detached)
        XCTAssertNil(store.attachedDocWorkspace)
        XCTAssertEqual(store.attachedDocWorkspaceFileCount, 0)
        XCTAssertEqual(service.updatedDocWorkspaceIDs, ["dw-1", nil])
    }
}
