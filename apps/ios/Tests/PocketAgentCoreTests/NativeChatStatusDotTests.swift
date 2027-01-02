@testable import PocketAgentCore
import XCTest

final class NativeChatStatusDotTests: XCTestCase {

    // MARK: - Priority, Tones, Pulse Cadence & Accessibility Labels

    func testFourStatePriorityOrderTonesPulseCyclesAndAccessibilityLabels() {
        XCTAssertTrue(NativeChatStatusDotState.none < .idle)
        XCTAssertTrue(NativeChatStatusDotState.idle < .unread)
        XCTAssertTrue(NativeChatStatusDotState.unread < .running)
        XCTAssertTrue(NativeChatStatusDotState.running < .approval)

        // Approval: orange, 0.9s pulsing
        XCTAssertEqual(NativeChatStatusDotState.approval.tone, .orange)
        XCTAssertEqual(NativeChatStatusDotState.approval.pulseDurationSeconds, 0.9)
        XCTAssertTrue(NativeChatStatusDotState.approval.isPulsing)
        XCTAssertTrue(NativeChatStatusDotState.approval.isVisible)
        XCTAssertEqual(NativeChatStatusDotState.approval.accessibilityLabel, "Waiting for approval")

        // Running: blue, 1.2s pulsing
        XCTAssertEqual(NativeChatStatusDotState.running.tone, .blue)
        XCTAssertEqual(NativeChatStatusDotState.running.pulseDurationSeconds, 1.2)
        XCTAssertTrue(NativeChatStatusDotState.running.isPulsing)
        XCTAssertTrue(NativeChatStatusDotState.running.isVisible)
        XCTAssertEqual(NativeChatStatusDotState.running.accessibilityLabel, "Running")

        // Unread: green, 1.6s pulsing
        XCTAssertEqual(NativeChatStatusDotState.unread.tone, .green)
        XCTAssertEqual(NativeChatStatusDotState.unread.pulseDurationSeconds, 1.6)
        XCTAssertTrue(NativeChatStatusDotState.unread.isPulsing)
        XCTAssertTrue(NativeChatStatusDotState.unread.isVisible)
        XCTAssertEqual(NativeChatStatusDotState.unread.accessibilityLabel, "Unread reply")

        // Live & idle: yellow, steady (not pulsing)
        XCTAssertEqual(NativeChatStatusDotState.idle.tone, .yellow)
        XCTAssertNil(NativeChatStatusDotState.idle.pulseDurationSeconds)
        XCTAssertFalse(NativeChatStatusDotState.idle.isPulsing)
        XCTAssertTrue(NativeChatStatusDotState.idle.isVisible)
        XCTAssertEqual(NativeChatStatusDotState.idle.accessibilityLabel, "Live, idle")

        // None: hidden
        XCTAssertNil(NativeChatStatusDotState.none.tone)
        XCTAssertNil(NativeChatStatusDotState.none.pulseDurationSeconds)
        XCTAssertFalse(NativeChatStatusDotState.none.isPulsing)
        XCTAssertFalse(NativeChatStatusDotState.none.isVisible)
        XCTAssertNil(NativeChatStatusDotState.none.accessibilityLabel)

        // Highest priority rollup helper
        XCTAssertEqual(NativeChatStatusDotState.highestPriority([]), .none)
        XCTAssertEqual(NativeChatStatusDotState.highestPriority([.none, .idle]), .idle)
        XCTAssertEqual(NativeChatStatusDotState.highestPriority([.idle, .unread]), .unread)
        XCTAssertEqual(NativeChatStatusDotState.highestPriority([.unread, .running, .idle]), .running)
        XCTAssertEqual(NativeChatStatusDotState.highestPriority([.idle, .running, .approval, .unread]), .approval)
    }

    // MARK: - Coding Sessions & Shells

    func testCodingSessionAndShellDotStateMatchesProtocolChatDotState() {
        // Non-live coding session always returns .none regardless of stale flags
        let finished = makeSession(id: "fin", live: false, busy: true, awaiting: true, unread: true)
        XCTAssertEqual(NativeChatStatusDotState.forSession(finished), .none)

        // Live priority order: approval > running > unread > idle
        XCTAssertEqual(
            NativeChatStatusDotState.forSession(makeSession(id: "s1", live: true, busy: true, awaiting: true, unread: true)),
            .approval
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forSession(makeSession(id: "s2", live: true, busy: true, awaiting: false, unread: true)),
            .running
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forSession(makeSession(id: "s3", live: true, busy: false, awaiting: false, unread: true)),
            .unread
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forSession(makeSession(id: "s4", live: true, busy: false, awaiting: false, unread: false)),
            .idle
        )

        // Pending approval override upgrades live session to .approval
        XCTAssertEqual(
            NativeChatStatusDotState.forSession(
                makeSession(id: "s5", live: true, busy: false, awaiting: false, unread: false),
                hasPendingApprovalOverride: true
            ),
            .approval
        )

        // Shell & adopted PTY sessions follow the exact same 4-state rule
        let liveIdleShell = makeSession(id: "sh1", agent: "shell", transport: .terminal, live: true, adopted: false)
        let adoptedLiveShell = makeSession(id: "sh2", agent: "claude", transport: .terminal, live: true, adopted: true)
        let busyShell = makeSession(id: "sh3", agent: "shell", transport: .terminal, live: true, busy: true)
        let exitedShell = makeSession(id: "sh4", agent: "shell", transport: .terminal, live: false)
        XCTAssertEqual(NativeChatStatusDotState.forSession(liveIdleShell), .idle)
        XCTAssertEqual(NativeChatStatusDotState.forSession(adoptedLiveShell), .idle)
        XCTAssertEqual(NativeChatStatusDotState.forSession(busyShell), .running)
        XCTAssertEqual(NativeChatStatusDotState.forSession(exitedShell), .none)
    }

    // MARK: - Pocket Agent Chats

    func testPlannerChatDotStateMatchesProtocolPlannerChatDotState() {
        // Read non-busy Pocket Agent chat has NO dot (never .idle)
        let quiet = FleetPlannerChatItem(chatID: "p0", workspaceName: "Default")
        XCTAssertEqual(NativeChatStatusDotState.forPlannerChat(quiet), .none)

        // Unread reply -> pulsing green
        let unread = FleetPlannerChatItem(chatID: "p1", workspaceName: "Default", unread: true)
        XCTAssertEqual(NativeChatStatusDotState.forPlannerChat(unread), .unread)

        // Running beats unread -> pulsing blue
        let busy = FleetPlannerChatItem(chatID: "p2", workspaceName: "Default", isBusy: true, unread: true)
        XCTAssertEqual(NativeChatStatusDotState.forPlannerChat(busy), .running)

        // Waiting on wake timer or pending subagents -> pulsing blue (matching protocol)
        let wakeTimer = FleetPlannerChatItem(
            chatID: "p3",
            workspaceName: "Default",
            unread: true,
            hasPendingWakeTimer: true
        )
        let subagents = FleetPlannerChatItem(
            chatID: "p4",
            workspaceName: "Default",
            pendingSubagentsCount: 2
        )
        XCTAssertEqual(NativeChatStatusDotState.forPlannerChat(wakeTimer), .running)
        XCTAssertEqual(NativeChatStatusDotState.forPlannerChat(subagents), .running)

        // Approval beats busy, wake timer, subagents, and unread -> pulsing orange
        let approval = FleetPlannerChatItem(
            chatID: "p5",
            workspaceName: "Default",
            isBusy: true,
            awaitingApproval: true,
            unread: true,
            hasPendingWakeTimer: true,
            pendingSubagentsCount: 1
        )
        XCTAssertEqual(NativeChatStatusDotState.forPlannerChat(approval), .approval)

        // Pending approval override (e.g. browser help) upgrades to .approval
        XCTAssertEqual(
            NativeChatStatusDotState.forPlannerChat(quiet, hasPendingApprovalOverride: true),
            .approval
        )
    }

    // MARK: - Collapsed Project & Scheduled Folder Rollups

    func testCollapsedProjectFolderRollupPriorityApprovalOverRunningOverUnreadOverIdle() {
        let finishedRef = makeRef(id: "r-fin", live: false)
        let idleRef = makeRef(id: "r-idle", session: "s-idle", live: true)
        let unreadRef = makeRef(id: "r-unread", session: "s-unread", live: true, unread: true)
        let runningRef = makeRef(id: "r-run", session: "s-run", live: true, busy: true)
        let approvalRef = makeRef(id: "r-apr", session: "s-apr", live: true, awaiting: true)

        let idleSession = makeSession(id: "s-idle", cwd: "/src/app", live: true)
        let unreadSession = makeSession(id: "s-unread", cwd: "/src/app-wt", live: true, unread: true)
        let runningSession = makeSession(id: "s-run", cwd: "/src/app-wt", live: true, busy: true)
        let approvalSession = makeSession(id: "s-apr", cwd: "/src/app-wt", live: true, busy: true, awaiting: true)

        // Only finished chats -> .none
        let finishedProject = makeProject("app", chats: [finishedRef])
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedProject(finishedProject, sessions: [], isExpanded: false),
            .none
        )

        // Live & idle child -> steady yellow .idle when collapsed, .none when expanded
        let idleProject = makeProject("app", chats: [finishedRef, idleRef])
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedProject(idleProject, sessions: [idleSession], isExpanded: false),
            .idle
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedProject(idleProject, sessions: [idleSession], isExpanded: true),
            .none
        )

        // Unread child in nested worktree beats idle in root -> .unread
        let unreadTree = makeProject(
            "app",
            chats: [idleRef],
            worktrees: [makeProject("app-wt", chats: [unreadRef])]
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedProject(
                unreadTree,
                sessions: [idleSession, unreadSession],
                isExpanded: false
            ),
            .unread
        )

        // Running beats unread + idle -> .running
        let runningTree = makeProject(
            "app",
            chats: [idleRef],
            worktrees: [makeProject("app-wt", chats: [unreadRef, runningRef])]
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedProject(
                runningTree,
                sessions: [idleSession, unreadSession, runningSession],
                isExpanded: false
            ),
            .running
        )

        // Approval beats running + unread + idle -> .approval
        let approvalTree = makeProject(
            "app",
            chats: [idleRef],
            worktrees: [makeProject("app-wt", chats: [unreadRef, runningRef, approvalRef])]
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedProject(
                approvalTree,
                sessions: [idleSession, unreadSession, runningSession, approvalSession],
                isExpanded: false
            ),
            .approval
        )

        // Unclaimed live session adopted by same directory still rolls up into collapsed folder
        let adoptedSession = makeSession(id: "s-adopted", cwd: "/src/app", live: true, unread: true)
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedProject(
                makeProject("app"),
                sessions: [adoptedSession],
                isExpanded: false
            ),
            .unread
        )
    }

    func testCollapsedScheduledFolderRollupPriority() {
        let quiet = FleetPlannerChatItem(chatID: "sc-0", workspaceName: "Ops")
        let unread = FleetPlannerChatItem(chatID: "sc-1", workspaceName: "Ops", unread: true)
        let waiting = FleetPlannerChatItem(chatID: "sc-2", workspaceName: "Ops", hasPendingWakeTimer: true)
        let approval = FleetPlannerChatItem(chatID: "sc-3", workspaceName: "Ops", awaitingApproval: true)

        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedScheduledFolder(
                FleetPlannerChatPartition(regular: [], scheduled: [quiet]),
                isExpanded: false
            ),
            .none
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedScheduledFolder(
                FleetPlannerChatPartition(regular: [], scheduled: [quiet, unread]),
                isExpanded: false
            ),
            .unread
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedScheduledFolder(
                FleetPlannerChatPartition(regular: [], scheduled: [unread, waiting]),
                isExpanded: false
            ),
            .running
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedScheduledFolder(
                FleetPlannerChatPartition(regular: [], scheduled: [unread, waiting, approval]),
                isExpanded: false
            ),
            .approval
        )
        XCTAssertEqual(
            NativeChatStatusDotState.forCollapsedScheduledFolder(
                FleetPlannerChatPartition(regular: [], scheduled: [approval]),
                isExpanded: true
            ),
            .none
        )
    }

    // MARK: - Wire JSON Decoding for Planner Waiting States

    func testFleetClientDecodesPlannerPendingWakeTimerAndSubagentsCount() async throws {
        let profile = try ServerProfile(
            name: "Standalone",
            urlString: "https://agent.example.test",
            kind: .standalone
        )
        let transport = MockStatusDotTransport()
        let client = NativeFleetClient(
            transport: transport,
            cookieProvider: MockStatusDotCookieProvider()
        )
        let snap = try await client.fetchHomeSnapshot(profile: profile)
        let byID = Dictionary(uniqueKeysWithValues: snap.plannerChats.map { ($0.chatID, $0) })

        let timerChat = try XCTUnwrap(byID["p-timer"])
        XCTAssertTrue(timerChat.hasPendingWakeTimer)
        XCTAssertEqual(timerChat.pendingSubagentsCount, 0)
        XCTAssertEqual(NativeChatStatusDotState.forPlannerChat(timerChat), .running)

        let subChat = try XCTUnwrap(byID["p-sub"])
        XCTAssertFalse(subChat.hasPendingWakeTimer)
        XCTAssertEqual(subChat.pendingSubagentsCount, 2)
        XCTAssertEqual(NativeChatStatusDotState.forPlannerChat(subChat), .running)

        let quietChat = try XCTUnwrap(byID["p-quiet"])
        XCTAssertFalse(quietChat.hasPendingWakeTimer)
        XCTAssertEqual(quietChat.pendingSubagentsCount, 0)
        XCTAssertEqual(NativeChatStatusDotState.forPlannerChat(quietChat), .none)
    }

    // MARK: - Helpers

    private func makeSession(
        id: String,
        agent: String = "claude",
        cwd: String = "/src/app",
        transport: FleetSessionTransport = .structured,
        live: Bool = true,
        busy: Bool = false,
        awaiting: Bool = false,
        unread: Bool = false,
        adopted: Bool = false
    ) -> FleetSessionItem {
        FleetSessionItem(
            sessionID: id,
            title: "Session \(id)",
            agent: agent,
            agentDisplayName: agent == "shell" ? "Shell" : "Claude Code",
            cwd: cwd,
            workspaceLabel: cwd,
            transport: transport,
            status: live ? "running" : "exited",
            isLive: live,
            isBusy: busy,
            awaitingApproval: awaiting,
            unread: unread,
            adopted: adopted
        )
    }

    private func makeRef(
        id: String,
        session: String? = nil,
        live: Bool = false,
        busy: Bool = false,
        awaiting: Bool = false,
        unread: Bool = false
    ) -> FleetProjectChatRef {
        FleetProjectChatRef(
            id: id,
            sessionID: session,
            title: "Chat \(id)",
            agentDisplayName: "Claude Code",
            isLive: live,
            isBusy: busy,
            awaitingApproval: awaiting,
            unread: unread,
            cwd: "/src/app"
        )
    }

    private func makeProject(
        _ name: String,
        chats: [FleetProjectChatRef] = [],
        worktrees: [FleetProjectItem] = []
    ) -> FleetProjectItem {
        FleetProjectItem(
            cwd: "/src/\(name)",
            name: name,
            workspaceLabel: name,
            chats: chats,
            worktrees: worktrees
        )
    }
}

private struct MockStatusDotCookieProvider: SessionCookieProvider, Sendable {
    func cookieHeader(for url: URL) async -> String? {
        "pocketagent_sid=test-cookie"
    }
}

private final class MockStatusDotTransport: HeadlessHTTPTransport, @unchecked Sendable {
    func data(
        for request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        let url = request.url!
        let json: String
        switch url.path {
        case "/api/projects":
            json = #"{"projects":[],"shells":[]}"#
        case "/api/sessions":
            json = #"{"sessions":[]}"#
        case "/api/notes/vaults":
            json = #"{"vaults":[]}"#
        case "/api/planner/chats":
            json = """
            {
              "chats": [
                {
                  "id": "p-timer",
                  "workspaceName": "Default",
                  "busy": false,
                  "awaitingApproval": false,
                  "unread": false,
                  "pendingWakeTimer": { "dueAt": 1700000100000, "delaySeconds": 60 },
                  "pendingSubagentsCount": 0
                },
                {
                  "id": "p-sub",
                  "workspaceName": "Default",
                  "busy": false,
                  "awaitingApproval": false,
                  "unread": false,
                  "pendingWakeTimer": null,
                  "pendingSubagentsCount": 2
                },
                {
                  "id": "p-quiet",
                  "workspaceName": "Default",
                  "busy": false,
                  "awaitingApproval": false,
                  "unread": false,
                  "pendingWakeTimer": null,
                  "pendingSubagentsCount": 0
                }
              ]
            }
            """
        default:
            json = "{}"
        }
        let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        )!
        return (Data(json.utf8), response)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        )!
    }
}
