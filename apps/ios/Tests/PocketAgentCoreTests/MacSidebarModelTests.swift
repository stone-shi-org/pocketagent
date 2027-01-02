@testable import PocketAgentCore
import XCTest

final class MacSidebarModelTests: XCTestCase {
    private func session(
        _ id: String,
        conversation: String? = nil,
        host: String? = nil,
        agent: String = "claude",
        cwd: String = "/src/app",
        transport: FleetSessionTransport = .structured,
        live: Bool = true,
        awaiting: Bool = false,
        adopted: Bool = false
    ) -> FleetSessionItem {
        FleetSessionItem(
            sessionID: id,
            conversationID: conversation,
            hostID: host,
            title: "Session \(id)",
            agent: agent,
            agentDisplayName: "Claude Code",
            cwd: cwd,
            workspaceLabel: cwd,
            transport: transport,
            status: live ? "running" : "exited",
            isLive: live,
            isBusy: false,
            awaitingApproval: awaiting,
            adopted: adopted
        )
    }

    private func ref(
        _ id: String,
        session: String? = nil,
        conversation: String? = nil,
        live: Bool = false
    ) -> FleetProjectChatRef {
        FleetProjectChatRef(
            id: id,
            sessionID: session,
            conversationID: conversation,
            title: "Chat \(id)",
            agentDisplayName: "Claude Code",
            isLive: live,
            cwd: "/src/app"
        )
    }

    private func project(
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

    private func chatIDs(_ lines: [MacSidebarProjectLine]) -> [String] {
        lines.compactMap { line in
            guard case .chat(let chat, _) = line else { return nil }
            switch chat {
            case .session(let item): return "session:\(item.sessionID)"
            case .reference(let ref): return "ref:\(ref.title)"
            }
        }
    }

    func testOnlyRealShellsAndAdoptedPanesAreShells() {
        XCTAssertTrue(MacSidebarModel.isShell(session("a", agent: "shell", transport: .terminal)))
        XCTAssertTrue(MacSidebarModel.isShell(session("b", transport: .terminal, adopted: true)))
        XCTAssertFalse(MacSidebarModel.isShell(session("c", transport: .terminal)))
    }

    func testChatsUseTheirSessionBySessionThenConversation() {
        let lines = MacSidebarModel.projectLines(
            projects: [project("app", chats: [
                ref("1", session: "s1"), ref("2", conversation: "c2"), ref("3", conversation: "c3"),
            ])],
            sessions: [session("s1"), session("s2", conversation: "c2")]
        )
        XCTAssertEqual(chatIDs(lines), ["session:s1", "session:s2", "ref:Chat 3"])
        XCTAssertFalse(lines.contains(.otherSessionsHeader))
    }

    func testSessionFromAnotherHostIsNotMatched() {
        let lines = MacSidebarModel.projectLines(
            projects: [project("app", chats: [ref("1", session: "s1")])],
            sessions: [session("s1", host: "other")]
        )
        XCTAssertEqual(chatIDs(lines), ["ref:Chat 1", "session:s1"])
        XCTAssertTrue(lines.contains(.otherSessionsHeader))
    }

    func testWorktreeChatsAreNested() {
        let tree = project("app", worktrees: [project("app-wt", chats: [ref("1", session: "s1")])])
        let lines = MacSidebarModel.projectLines(projects: [tree], sessions: [session("s1", awaiting: true)])
        XCTAssertEqual(lines.count, 3)
        guard case .folder(_, 0, true, 1, true) = lines[0],
              case .folder(_, 1, true, 1, true) = lines[1],
              case .chat(_, 2) = lines[2] else {
            return XCTFail("unexpected lines: \(lines)")
        }
    }

    func testLiveSessionMissingFromProjectsStaysReachable() {
        let lines = MacSidebarModel.projectLines(
            projects: [project("app")],
            sessions: [
                session("same-dir"),
                session("elsewhere", cwd: "/tmp/x"),
                session("finished", cwd: "/tmp/x", live: false),
            ]
        )
        XCTAssertEqual(chatIDs(lines), ["session:same-dir", "session:elsewhere"])
    }

    func testEverySessionIsListedWhenProjectsAreUnavailable() {
        let lines = MacSidebarModel.projectLines(projects: [], sessions: [session("old", live: false)])
        XCTAssertEqual(lines.first, .otherSessionsHeader)
        XCTAssertEqual(chatIDs(lines), ["session:old"])
    }

    func testPagingNeverHidesActiveChatsOrProjects() {
        let chats = (1...7).map { ref("\($0)", live: $0 == 7) }
        let projects = (1...6).map { project("p\($0)") } + [project("busy", chats: chats)]
        let lines = MacSidebarModel.projectLines(projects: projects, sessions: [])
        XCTAssertEqual(chatIDs(lines), ["ref:Chat 1", "ref:Chat 2", "ref:Chat 3", "ref:Chat 4", "ref:Chat 7"])
        XCTAssertTrue(lines.contains(.moreChats(projectID: projects[6].id, hidden: 2, depth: 1)))
        XCTAssertEqual(lines.last, .moreProjects(hidden: 2))

        let all = MacSidebarModel.projectLines(
            projects: projects,
            sessions: [],
            showAllChatsProjectIDs: [projects[6].id],
            showAllProjects: true
        )
        XCTAssertEqual(chatIDs(all).count, 7)
        XCTAssertEqual(all.count, 14)
    }

    func testCollapsedProjectKeepsItsCountAndApprovalSignal() {
        let app = project("app", chats: [ref("1", session: "s1")])
        let lines = MacSidebarModel.projectLines(
            projects: [app],
            sessions: [session("s1", awaiting: true)],
            collapsedProjectIDs: [app.id]
        )
        XCTAssertEqual(lines, [.folder(app, depth: 0, isExpanded: false, chatCount: 1, awaitingApproval: true)])
    }

    func testSearchOpensFoldersAndNarrowsToMatches() {
        let app = project("app", chats: [ref("1"), ref("2")])
        let web = project("web", chats: [ref("3")])
        func search(_ query: String) -> [String] {
            chatIDs(MacSidebarModel.projectLines(
                projects: [app, web],
                sessions: [],
                searchQuery: query,
                collapsedProjectIDs: [app.id, web.id]
            ))
        }
        XCTAssertEqual(search(" CHAT 2 "), ["ref:Chat 2"])
        XCTAssertEqual(search("web"), ["ref:Chat 3"])
        XCTAssertEqual(search("nothing"), [])
    }

    // MARK: - PA-463: Unified 4-State Trailing Dot Priority & Accessibility Labels

    func testTrailingDotPriorityMatchesWebFourStateScheme() {
        // Approval (orange) strictly beats running, unread, and idle.
        let both = MacSidebarTrailingDot.resolve(needsYou: true, isRunning: true, isUnread: true, isLiveIdle: true)
        XCTAssertEqual(both, .approval)
        XCTAssertEqual(both.tone, .orange)
        XCTAssertEqual(both.accessibilityLabel, "Waiting for approval")
        XCTAssertTrue(both.isVisible)
        XCTAssertEqual(both.pulseDurationSeconds, 0.9)

        XCTAssertEqual(
            MacSidebarTrailingDot.resolve(needsYou: true, isRunning: true, isUnread: false).tone,
            .orange
        )
        XCTAssertEqual(
            MacSidebarTrailingDot.resolve(needsYou: true, isRunning: false, isUnread: true).tone,
            .orange
        )
        XCTAssertEqual(
            MacSidebarTrailingDot.resolve(needsYou: true, isRunning: false, isUnread: false).tone,
            .orange
        )

        // Running (blue) beats unread (green) and idle (yellow).
        let running = MacSidebarTrailingDot.resolve(needsYou: false, isRunning: true, isUnread: false)
        XCTAssertEqual(running, .running)
        XCTAssertEqual(running.tone, .blue)
        XCTAssertEqual(running.accessibilityLabel, "Running")
        XCTAssertEqual(running.pulseDurationSeconds, 1.2)

        let runningAndUnread = MacSidebarTrailingDot.resolve(needsYou: false, isRunning: true, isUnread: true)
        XCTAssertEqual(runningAndUnread, .running)
        XCTAssertEqual(runningAndUnread.tone, .blue)
        XCTAssertEqual(runningAndUnread.accessibilityLabel, "Running")

        // Unread reply (green, pulsing 1.6s) beats idle (yellow).
        let unread = MacSidebarTrailingDot.resolve(needsYou: false, isRunning: false, isUnread: true, isLiveIdle: true)
        XCTAssertEqual(unread, .unread)
        XCTAssertEqual(unread.tone, .green)
        XCTAssertEqual(unread.accessibilityLabel, "Unread reply")
        XCTAssertEqual(unread.pulseDurationSeconds, 1.6)

        // Live & idle (yellow, steady).
        let liveIdle = MacSidebarTrailingDot.resolve(needsYou: false, isRunning: false, isUnread: false, isLiveIdle: true)
        XCTAssertEqual(liveIdle, .idle)
        XCTAssertEqual(liveIdle.tone, .yellow)
        XCTAssertEqual(liveIdle.accessibilityLabel, "Live, idle")
        XCTAssertFalse(liveIdle.isPulsing)
        XCTAssertTrue(liveIdle.isVisible)

        // Non-live / finished shows no dot at all.
        let none = MacSidebarTrailingDot.resolve(needsYou: false, isRunning: false, isUnread: false)
        XCTAssertEqual(none, .none)
        XCTAssertNil(none.tone)
        XCTAssertNil(none.accessibilityLabel)
        XCTAssertFalse(none.isVisible)
    }

    func testSessionPlannerAndCollapsedFolderDotResolvers() {
        // Live & idle session shows steady yellow .idle; finished session shows .none.
        let liveIdle = session("s-idle", live: true, awaiting: false)
        XCTAssertEqual(MacSidebarTrailingDot.forSession(liveIdle), .idle)
        let finished = session("s-done", live: false, awaiting: false)
        XCTAssertEqual(MacSidebarTrailingDot.forSession(finished), .none)

        // Running + approval -> orange beats blue.
        let busyWaiting = FleetSessionItem(
            sessionID: "s-wait",
            title: "Deploy",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/app",
            workspaceLabel: "app",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: true,
            awaitingApproval: true,
            unread: true
        )
        XCTAssertEqual(MacSidebarTrailingDot.forSession(busyWaiting), .approval)

        // Planner chat with pending override (e.g. browser help) gets orange; busy beats unread.
        let busyPlanner = FleetPlannerChatItem(
            chatID: "p-1",
            workspaceName: "Default",
            title: "Research",
            isBusy: true,
            awaitingApproval: false,
            unread: true
        )
        XCTAssertEqual(MacSidebarTrailingDot.forPlannerChat(busyPlanner), .running)
        XCTAssertEqual(
            MacSidebarTrailingDot.forPlannerChat(busyPlanner, hasPendingApprovalOverride: true),
            .approval
        )

        // Collapsed project folder summarizes nested worktree approval > running > unread > idle;
        // expanded folder shows no dot so only the child row displays it.
        let busySession = FleetSessionItem(
            sessionID: "s-busy",
            title: "Build",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/app-wt",
            workspaceLabel: "app-wt",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: true,
            awaitingApproval: false,
            unread: false
        )
        let tree = project("app", worktrees: [project("app-wt", chats: [ref("1", session: "s-busy")])])
        XCTAssertEqual(
            MacSidebarTrailingDot.forCollapsedProject(
                tree,
                sessions: [busySession],
                isExpanded: true,
                awaitingApproval: false
            ),
            .none
        )
        XCTAssertEqual(
            MacSidebarTrailingDot.forCollapsedProject(
                tree,
                sessions: [busySession],
                isExpanded: false,
                awaitingApproval: false
            ),
            .running
        )
        XCTAssertEqual(
            MacSidebarTrailingDot.forCollapsedProject(
                tree,
                sessions: [busySession],
                isExpanded: false,
                awaitingApproval: true
            ),
            .approval
        )

        // Collapsed Scheduled folder: approval > running > unread; expanded shows none.
        let schedBusy = FleetPlannerChatItem(chatID: "sc-1", workspaceName: "Ops", isBusy: true)
        let schedPart = FleetPlannerChatPartition(regular: [], scheduled: [schedBusy])
        XCTAssertEqual(
            MacSidebarTrailingDot.forCollapsedScheduledFolder(schedPart, isExpanded: false),
            .running
        )
        XCTAssertEqual(
            MacSidebarTrailingDot.forCollapsedScheduledFolder(
                schedPart,
                isExpanded: false,
                pendingApprovalChatIDs: ["sc-1"]
            ),
            .approval
        )
        XCTAssertEqual(
            MacSidebarTrailingDot.forCollapsedScheduledFolder(
                schedPart,
                isExpanded: true,
                pendingApprovalChatIDs: ["sc-1"]
            ),
            .none
        )
    }

    // MARK: - PA-435: Usage Line Provider & Limit Selection

    func testUsageLinePicksOpenChatProviderAndItsFullestWindow() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let claude = NativeUsageProviderSnapshot(
            provider: .claude,
            displayName: "Claude",
            available: true,
            windows: [
                NativeUsageWindow(label: "5h window", percentUsed: 34, resetsAtLabel: "3:00 PM"),
                NativeUsageWindow(label: "Weekly", percentUsed: 68, resetsAtLabel: "Mon 9:00 AM"),
            ]
        )
        let codex = NativeUsageProviderSnapshot(
            provider: .codex,
            displayName: "Codex",
            available: true,
            windows: [
                NativeUsageWindow(label: "5h window", percentUsed: 91, resetsAtLabel: "2:00 PM"),
            ]
        )

        // Open chat is Claude -> picks Claude (even though Codex is fuller at 91%)
        // and picks Claude's fullest window (Weekly 68%), staying gray (< 80%).
        let line = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [claude, codex],
            isHub: false,
            selectedHostID: nil,
            openChatAgentID: "claude",
            now: now
        )
        XCTAssertEqual(line?.provider, .claude)
        XCTAssertEqual(line?.providerDisplayName, "Claude")
        XCTAssertEqual(line?.windowLabel, "weekly limit")
        XCTAssertEqual(line?.roundedPercent, 68)
        XCTAssertEqual(line?.tone, .neutral)
        XCTAssertEqual(line?.isWarning, false)
        XCTAssertNil(line?.resetText, "Reset time must not appear on sidebar line below 80%")

        // Display name fallback ("Claude Code") also resolves to Claude before metadata loads.
        let byDisplayName = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [claude, codex],
            isHub: false,
            selectedHostID: nil,
            openChatAgentID: "Claude Code",
            now: now
        )
        XCTAssertEqual(byDisplayName?.provider, .claude)
        XCTAssertEqual(byDisplayName?.roundedPercent, 68)

        // Pocket Agent chat using a Claude model resolves to Claude as well.
        let byModelID = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [claude, codex],
            isHub: false,
            selectedHostID: nil,
            openChatAgentID: nil,
            openChatModelID: "claude-sonnet-4-5",
            now: now
        )
        XCTAssertEqual(byModelID?.provider, .claude)
        XCTAssertEqual(byModelID?.roundedPercent, 68)
    }

    func testUsageLineWithNoChatOpenPicksFullestProviderAndHandlesTiesDeterministically() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let claude = NativeUsageProviderSnapshot(
            provider: .claude,
            displayName: "Claude",
            available: true,
            windows: [NativeUsageWindow(label: "5h", percentUsed: 45)]
        )
        let codex = NativeUsageProviderSnapshot(
            provider: .codex,
            displayName: "Codex",
            available: true,
            windows: [
                NativeUsageWindow(label: "5h", percentUsed: 72),
                NativeUsageWindow(label: "Weekly", percentUsed: 60),
            ]
        )
        let agy = NativeUsageProviderSnapshot(
            provider: .agy,
            displayName: "Antigravity CLI",
            available: true,
            windows: [
                NativeUsageWindow(label: "Gemini 3 Pro", percentUsed: 25),
                NativeUsageWindow(label: "Claude Sonnet", percentUsed: 72),
            ]
        )

        // No chat open -> picks fullest reporting provider (72% tie: Codex beats agy by canonical order).
        let line = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [agy, claude, codex],
            isHub: false,
            selectedHostID: nil,
            openChatAgentID: nil,
            now: now
        )
        XCTAssertEqual(line?.provider, .codex)
        XCTAssertEqual(line?.roundedPercent, 72)
        XCTAssertEqual(line?.tone, .neutral)

        // Open chat whose provider does not report usage (e.g. shell or Gemini unavailable)
        // falls back to the fullest reporting provider so the bottom line remains useful.
        let shellFallback = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [claude, codex],
            isHub: false,
            selectedHostID: nil,
            openChatAgentID: "shell",
            now: now
        )
        XCTAssertEqual(shellFallback?.provider, .codex)
        XCTAssertEqual(shellFallback?.roundedPercent, 72)

        let missingProviderFallback = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [claude, codex],
            isHub: false,
            selectedHostID: nil,
            openChatAgentID: "gemini",
            now: now
        )
        XCTAssertEqual(missingProviderFallback?.provider, .codex)
    }

    func testUsageLineHiddenWhenNoProviderReportsOrWhenLockedAndScopesByHubHost() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let unavailable = NativeUsageProviderSnapshot(
            provider: .claude,
            available: false,
            error: "Not authenticated"
        )
        let emptyWindows = NativeUsageProviderSnapshot(
            provider: .codex,
            available: true,
            windows: []
        )

        XCTAssertNil(MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [],
            isHub: false,
            selectedHostID: nil,
            now: now
        ))
        XCTAssertNil(MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [unavailable, emptyWindows],
            isHub: false,
            selectedHostID: nil,
            now: now
        ))

        let hostA = NativeUsageProviderSnapshot(
            provider: .claude,
            available: true,
            windows: [NativeUsageWindow(label: "5h", percentUsed: 55)],
            hostID: "h1",
            hostLabel: "Host A"
        )
        let hostB = NativeUsageProviderSnapshot(
            provider: .codex,
            available: true,
            windows: [NativeUsageWindow(label: "5h", percentUsed: 88, resetsAtLabel: "4:00 PM")],
            hostID: "h2",
            hostLabel: "Host B"
        )

        // Scoped to selected Hub host h1 -> sees Host A's Claude (55%), not Host B's Codex (88%).
        let scopedH1 = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [hostA, hostB],
            isHub: true,
            selectedHostID: "h1",
            now: now
        )
        XCTAssertEqual(scopedH1?.provider, .claude)
        XCTAssertEqual(scopedH1?.roundedPercent, 55)
        XCTAssertEqual(scopedH1?.isWarning, false)

        // Open chat on h2 overrides selectedHostID to scope to h2.
        let scopedOpenChatH2 = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [hostA, hostB],
            isHub: true,
            selectedHostID: "h1",
            openChatHostID: "h2",
            openChatAgentID: "codex",
            now: now
        )
        XCTAssertEqual(scopedOpenChatH2?.provider, .codex)
        XCTAssertEqual(scopedOpenChatH2?.roundedPercent, 88)
        XCTAssertEqual(scopedOpenChatH2?.isWarning, true)

        // Locked always hides the usage line.
        XCTAssertNil(MacSidebarUsageLineBuilder.build(
            isLocked: true,
            providers: [hostA, hostB],
            isHub: true,
            selectedHostID: "h2",
            now: now
        ))
    }

    // MARK: - PA-435: 80% Threshold Consistency (Sidebar Line + Inspector + Composer Status Line)

    func testUsageLineAndComposerShareExact80PercentThresholdAndResetTime() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let resetEpoch = now.timeIntervalSince1970 + 5_400 // +1h 30m

        XCTAssertEqual(
            MacSidebarUsageLineBuilder.warningThresholdPercent,
            WorkspaceInspectorInfoBuilder.meterWarningThresholdPercent
        )
        XCTAssertEqual(MacSidebarUsageLineBuilder.warningThresholdPercent, 80.0)

        // Strictly below 80% (79.9%) -> neutral gray, no reset time, no composer usage warning.
        let at79Point9 = NativeUsageProviderSnapshot(
            provider: .claude,
            displayName: "Claude",
            available: true,
            windows: [NativeUsageWindow(
                label: "5h window",
                percentUsed: 79.9,
                resetsAtLabel: "3:30 PM",
                resetsAtEpochSec: resetEpoch
            )]
        )
        let calmLine = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [at79Point9],
            isHub: false,
            selectedHostID: nil,
            openChatAgentID: "claude",
            now: now
        )
        XCTAssertEqual(calmLine?.tone, .neutral)
        XCTAssertEqual(calmLine?.isWarning, false)
        XCTAssertNil(calmLine?.resetText)

        let calmComposer = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .connected,
            isReconnecting: false,
            isResuming: false,
            resumingReason: nil,
            rateLimit: nil,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil,
            usageProviders: [at79Point9],
            isHub: false,
            selectedHostID: nil,
            activeAgentID: "claude",
            now: now
        )
        XCTAssertNil(calmComposer)

        // Exactly at 80.0% -> orange warning with reset time on BOTH sidebar usage line and composer.
        let at80 = NativeUsageProviderSnapshot(
            provider: .claude,
            displayName: "Claude",
            available: true,
            windows: [NativeUsageWindow(
                label: "5h window",
                percentUsed: 80.0,
                resetsAtLabel: "3:30 PM",
                resetsAtEpochSec: resetEpoch
            )]
        )
        let warnLine = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [at80],
            isHub: false,
            selectedHostID: nil,
            openChatAgentID: "claude",
            now: now
        )
        XCTAssertEqual(warnLine?.tone, .warn)
        XCTAssertEqual(warnLine?.isWarning, true)
        XCTAssertEqual(warnLine?.roundedPercent, 80)
        XCTAssertEqual(warnLine?.resetText, "Resets in 1h 30m")
        XCTAssertTrue(warnLine?.accessibilityLabel.contains("warning") == true)
        XCTAssertTrue(warnLine?.accessibilityLabel.contains("Resets in 1h 30m") == true)

        let warnComposer = MacToolbarModel.buildComposerStatusLine(
            isLocked: false,
            isCodingSession: true,
            isPlannerChat: false,
            sessionIsLive: true,
            connectionState: .connected,
            isReconnecting: false,
            isResuming: false,
            resumingReason: nil,
            rateLimit: nil,
            rateLimitScheduledSuccess: false,
            chatErrorMessage: nil,
            dictationErrorMessage: nil,
            usageProviders: [at80],
            isHub: false,
            selectedHostID: nil,
            activeAgentID: "claude",
            now: now
        )
        XCTAssertEqual(warnComposer?.kind, .usageWarning)
        XCTAssertEqual(warnComposer?.tone, .orange)
        XCTAssertTrue(warnComposer?.text.contains("Claude 5h limit 80% used") == true)
        XCTAssertTrue(warnComposer?.text.contains("Resets in 1h 30m") == true)

        // Window tie-break at 80% prefers 5h window over weekly window when equal.
        let tied = NativeUsageProviderSnapshot(
            provider: .claude,
            displayName: "Claude",
            available: true,
            windows: [
                // Unparseable labels keep this independent of the machine's time zone: a
                // clock label like "3:30 PM" parses into a zone-dependent countdown.
                NativeUsageWindow(label: "Weekly", percentUsed: 80.0, resetsAtLabel: "next week"),
                NativeUsageWindow(label: "5h", percentUsed: 80.0, resetsAtLabel: "after lunch"),
            ]
        )
        let tiedLine = MacSidebarUsageLineBuilder.build(
            isLocked: false,
            providers: [tied],
            isHub: false,
            selectedHostID: nil,
            openChatAgentID: "claude",
            now: now
        )
        XCTAssertEqual(tiedLine?.windowLabel, "5h limit")
        XCTAssertEqual(tiedLine?.resetText, "Resets after lunch")
    }

    // MARK: - PA-435: Top Summary, Quiet State, Hub Other-Host Approvals & Attention-Only Rows

    func testQuietSidebarHasNoOrangeOrAttentionRowsWhenNothingWaits() {
        let hostA = FleetHostItem(id: "h1", label: "MBP", isDefault: true, online: true, runningCount: 2, pendingApprovalsCount: 0)
        let hostB = FleetHostItem(id: "h2", label: "Homesrv", online: true, runningCount: 1, pendingApprovalsCount: 0)
        let summary = MacSidebarTopSummary.build(
            isLocked: false,
            isHub: true,
            hosts: [hostA, hostB],
            selectedHostID: "h1",
            sessions: [],
            plannerChats: [],
            homePendingApprovalsCount: 0,
            inboxApprovalsCount: 0,
            inboxBrowserHelpsCount: 0,
            homeBrowsersPendingHelpCount: 0,
            failedCICount: 0,
            dueReviewsCount: 0,
            uncheckedDigestCount: 0,
            isOnline: true,
            isOfflineReaderEnabled: true,
            offlineCachedNoteCount: 12,
            offlinePendingMasteryCount: 0,
            offlineConflictMasteryCount: 0
        )

        XCTAssertEqual(summary.inboxCount, 0)
        XCTAssertFalse(summary.inboxNeedsYou)
        XCTAssertEqual(summary.inboxDot, .none)
        XCTAssertEqual(summary.activityRunningCount, 3)
        XCTAssertEqual(summary.otherHubHostApprovalsCount, 0)
        XCTAssertNil(summary.otherHubHostApprovalsTooltip)
        XCTAssertTrue(summary.attentionRows.isEmpty)
    }

    func testApprovalOnAnotherHubHostIsNoticeableWithoutOpeningMenuAndAttentionRowsAppearOnlyWhenNeeded() {
        let hostA = FleetHostItem(id: "h1", label: "MBP", isDefault: true, online: true, runningCount: 1, pendingApprovalsCount: 0)
        let hostB = FleetHostItem(id: "h2", label: "Homesrv", online: true, runningCount: 1, pendingApprovalsCount: 2)
        let summary = MacSidebarTopSummary.build(
            isLocked: false,
            isHub: true,
            hosts: [hostA, hostB],
            selectedHostID: "h1",
            sessions: [],
            plannerChats: [],
            homePendingApprovalsCount: 0,
            inboxApprovalsCount: 0,
            inboxBrowserHelpsCount: 0,
            homeBrowsersPendingHelpCount: 1,
            failedCICount: 3,
            dueReviewsCount: 4,
            uncheckedDigestCount: 0,
            isOnline: false,
            isOfflineReaderEnabled: true,
            offlineCachedNoteCount: 8,
            offlinePendingMasteryCount: 0,
            offlineConflictMasteryCount: 1
        )

        XCTAssertEqual(summary.otherHubHostApprovalsCount, 2)
        XCTAssertEqual(summary.otherHubHostApprovalsTooltip, "Approvals waiting on Homesrv (2)")
        XCTAssertEqual(summary.inboxCount, 10) // 2 approvals + 1 browser help + 3 CI + 4 due reviews
        XCTAssertTrue(summary.inboxNeedsYou)
        XCTAssertEqual(summary.inboxDot, .approval)

        XCTAssertEqual(
            summary.attentionRows.map(\.kind),
            [.opsConsole, .sharedBrowsers, .flashcards, .offlineReader]
        )
        XCTAssertEqual(summary.attentionRows[0].dot, .approval) // CI failed
        XCTAssertEqual(summary.attentionRows[1].dot, .approval) // Shared browser needs help
        XCTAssertEqual(summary.attentionRows[2].dot, .none)     // Due flashcards (calm count)
        XCTAssertEqual(summary.attentionRows[3].dot, .approval) // Offline sync conflict

        // Locked clears all counts and attention rows.
        let locked = MacSidebarTopSummary.build(
            isLocked: true,
            isHub: true,
            hosts: [hostA, hostB],
            selectedHostID: "h1",
            sessions: [],
            plannerChats: [],
            homePendingApprovalsCount: 2,
            inboxApprovalsCount: 2,
            inboxBrowserHelpsCount: 1,
            homeBrowsersPendingHelpCount: 1,
            failedCICount: 3,
            dueReviewsCount: 4,
            uncheckedDigestCount: 2,
            isOnline: false,
            isOfflineReaderEnabled: true,
            offlineCachedNoteCount: 8,
            offlinePendingMasteryCount: 1,
            offlineConflictMasteryCount: 1
        )
        XCTAssertEqual(locked, .empty)
    }

    func testSidebarRowTooltipsIncludePathAgentModelAndTimeAndCostSummaryAggregates() {
        let nowMs: Int64 = 1_800_000_000_000
        let tenMinAgoMs = nowMs - 10 * 60 * 1_000
        let sess = FleetSessionItem(
            sessionID: "s1",
            title: "Quiet sidebar",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/pocketagent",
            workspaceLabel: "pocketagent",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: true,
            skipPermissionsEnabled: true,
            model: "claude-opus-4-6",
            updatedAtMs: tenMinAgoMs
        )
        let tooltip = MacSidebarRowFormatter.sessionTooltip(for: sess, nowMs: nowMs)
        XCTAssertTrue(tooltip.contains("Quiet sidebar"))
        XCTAssertTrue(tooltip.contains("/src/pocketagent"))
        XCTAssertTrue(tooltip.contains("Claude Code"))
        XCTAssertTrue(tooltip.contains("claude-opus-4-6"))
        XCTAssertTrue(tooltip.contains("10m"))
        XCTAssertTrue(tooltip.contains("Running"))
        XCTAssertTrue(tooltip.contains("Auto-approve"))

        let providerWithSpend = NativeUsageProviderSnapshot(
            provider: .claude,
            available: true,
            windows: [NativeUsageWindow(label: "5h", percentUsed: 20)],
            spend: NativeUsageSpendBreakdown(spendUsd: 1.25, totalTokens: 45_000)
        )
        let cost = MacSidebarUsageLineBuilder.buildCostSummary(
            providers: [providerWithSpend],
            observedSessionSpend: NativeUsageSpendBreakdown(spendUsd: 0.0042, inputTokens: 1200, outputTokens: 800)
        )
        XCTAssertTrue(cost.hasAnyData)
        XCTAssertEqual(cost.totalCostText, "$1.25")
        XCTAssertEqual(cost.totalTokenText, "45.0k tokens")
        XCTAssertEqual(MacSidebarUsageLineBuilder.formatUsd(0.0042), "$0.0042")
    }

    // MARK: - PA-438: Iconless Coding Chat Row VoiceOver Labels

    func testIconlessCodingChatRowAccessibilityLabelsStayDescriptive() {
        let busyApproval = FleetSessionItem(
            sessionID: "s-vo-1",
            title: "Fix sidebar selection",
            agent: "claude",
            agentDisplayName: "Claude Code",
            cwd: "/src/pocketagent",
            workspaceLabel: "pocketagent",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: true,
            awaitingApproval: true,
            pinned: true,
            skipPermissionsEnabled: true
        )
        let label1 = MacSidebarRowFormatter.codingSessionAccessibilityLabel(
            for: busyApproval,
            showAutoApproveShield: true,
            dot: MacSidebarTrailingDot.forSession(busyApproval)
        )
        XCTAssertEqual(
            label1,
            "Fix sidebar selection, Claude Code chat, Pinned, Auto-approve enabled, Waiting for approval"
        )

        // Blank agent display name falls back cleanly to "Coding chat".
        let idleNoAgent = FleetSessionItem(
            sessionID: "s-vo-2",
            title: "Release notes draft",
            agent: "custom",
            agentDisplayName: "   ",
            cwd: "/src/pocketagent",
            workspaceLabel: "pocketagent",
            transport: .structured,
            status: "exited",
            isLive: false,
            isBusy: false
        )
        let label2 = MacSidebarRowFormatter.codingSessionAccessibilityLabel(
            for: idleNoAgent,
            showAutoApproveShield: false,
            dot: MacSidebarTrailingDot.forSession(idleNoAgent)
        )
        XCTAssertEqual(label2, "Release notes draft, Coding chat")

        // Project chat references cover both iconless coding chats and terminal chats.
        let codingRef = FleetProjectChatRef(
            id: "r-1",
            conversationID: "conv-1",
            title: "Renew certificates",
            agentDisplayName: "Codex",
            isLive: true,
            unread: true,
            pinned: true,
            cwd: "/src/home-infra"
        )
        XCTAssertEqual(
            MacSidebarRowFormatter.projectChatAccessibilityLabel(
                for: codingRef,
                dot: MacSidebarTrailingDot.forProjectChat(codingRef)
            ),
            "Renew certificates, Codex chat, Pinned, Unread reply"
        )

        let terminalRef = FleetProjectChatRef(
            id: "r-2",
            sessionID: "sess-term",
            title: "Build runner",
            agentDisplayName: "Shell",
            transport: .terminal,
            isLive: true,
            isBusy: true,
            cwd: "/src/pocketagent"
        )
        XCTAssertEqual(
            MacSidebarRowFormatter.projectChatAccessibilityLabel(
                for: terminalRef,
                dot: MacSidebarTrailingDot.forProjectChat(terminalRef)
            ),
            "Build runner, Shell terminal, Running"
        )
    }
}
