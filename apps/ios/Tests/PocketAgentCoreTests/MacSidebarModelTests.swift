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
}
