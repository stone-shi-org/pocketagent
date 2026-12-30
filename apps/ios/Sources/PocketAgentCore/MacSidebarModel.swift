import Foundation

/// One coding chat inside the macOS sidebar's project tree.
///
/// `/api/projects` decides *where* a chat belongs, `/api/sessions` knows more about it
/// (pin, stop, auto-approve). A row uses the session whenever both describe the same chat.
public enum MacSidebarChat: Identifiable, Equatable, Sendable {
    case session(FleetSessionItem)
    case reference(FleetProjectChatRef)

    public var id: String {
        switch self {
        case .session(let item): return item.id
        case .reference(let ref): return ref.id
        }
    }

    /// Same rule as the web tree's status dot: anything with a dot is active.
    public var isActive: Bool {
        switch self {
        case .session(let item):
            return item.isLive || item.isBusy || item.awaitingApproval || item.unread
        case .reference(let ref):
            return ref.isLive || ref.isBusy || ref.awaitingApproval || ref.unread
        }
    }

    public var awaitingApproval: Bool {
        switch self {
        case .session(let item): return item.awaitingApproval
        case .reference(let ref): return ref.awaitingApproval
        }
    }

    fileprivate func matches(_ query: String) -> Bool {
        let fields: [String]
        switch self {
        case .session(let item):
            fields = [item.displayTitle, item.agentDisplayName, item.model ?? ""]
        case .reference(let ref):
            fields = [ref.title, ref.agentDisplayName]
        }
        return fields.contains { $0.lowercased().contains(query) }
    }
}

/// A flattened row of the project tree. Flat on purpose: a `List` only highlights and
/// selects a chat when that chat is its own row, not a view nested in the folder's row.
public enum MacSidebarProjectLine: Identifiable, Equatable, Sendable {
    case folder(FleetProjectItem, depth: Int, isExpanded: Bool, chatCount: Int, awaitingApproval: Bool)
    case chat(MacSidebarChat, depth: Int)
    case moreChats(projectID: String, hidden: Int, depth: Int)
    case moreProjects(hidden: Int)
    case otherSessionsHeader

    public var id: String {
        switch self {
        case .folder(let project, _, _, _, _): return "folder:\(project.id)"
        case .chat(let chat, _): return "chat:\(chat.id)"
        case .moreChats(let projectID, _, _): return "more-chats:\(projectID)"
        case .moreProjects: return "more-projects"
        case .otherSessionsHeader: return "other-sessions"
        }
    }
}

/// Pure layout rules that keep the native macOS sidebar's structure the same as the web
/// `DesktopShell`: Pocket Agents, Shell, Notes, Projects, with coding chats in their project.
public enum MacSidebarModel {
    /// Match `CHAT_PAGE_SIZE` / `PROJECT_PAGE_SIZE` in `apps/web/src/components/ProjectList.tsx`.
    public static let chatPageSize = 5
    public static let projectPageSize = 5

    /// Mirrors the server's `isShellSession`. `NativeFleetClient` files every PTY under
    /// `shells`, but a coding agent running in a terminal belongs to its project.
    public static func isShell(_ session: FleetSessionItem) -> Bool {
        session.adopted || session.agent == "shell"
    }

    /// Keeps every active item, then idle ones in order until `pageSize` is reached, so the
    /// cap can hide idle rows but never running work or a waiting approval.
    public static func limit<T>(
        _ items: [T],
        pageSize: Int,
        isActive: (T) -> Bool
    ) -> (shown: [T], hidden: Int) {
        guard items.count > pageSize else { return (items, 0) }
        var idleSlots = max(0, pageSize - items.filter(isActive).count)
        let shown = items.filter { item in
            if isActive(item) { return true }
            guard idleSlots > 0 else { return false }
            idleSlots -= 1
            return true
        }
        return (shown, items.count - shown.count)
    }

    public static func projectLines(
        projects: [FleetProjectItem],
        sessions: [FleetSessionItem],
        searchQuery: String = "",
        collapsedProjectIDs: Set<String> = [],
        showAllChatsProjectIDs: Set<String> = [],
        showAllProjects: Bool = false
    ) -> [MacSidebarProjectLine] {
        let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isSearching = !query.isEmpty
        var pool = SessionPool(sessions)
        // Two passes: a chat the server placed explicitly wins over a same-directory guess.
        let placed = projects.map { pool.place($0) }
        let nodes = placed.map { pool.adoptByDirectory($0) }

        let visible = isSearching ? nodes.compactMap { $0.filtered(by: query) } : nodes
        let limited = isSearching || showAllProjects
            ? (shown: visible, hidden: 0)
            : limit(visible, pageSize: projectPageSize, isActive: \.isActive)

        var lines: [MacSidebarProjectLine] = []
        func append(_ node: Node, depth: Int) {
            let isExpanded = isSearching || !collapsedProjectIDs.contains(node.project.id)
            lines.append(.folder(
                node.project,
                depth: depth,
                isExpanded: isExpanded,
                chatCount: node.totalChatCount,
                awaitingApproval: node.awaitingApproval
            ))
            guard isExpanded else { return }
            let chats = isSearching || showAllChatsProjectIDs.contains(node.project.id)
                ? (shown: node.chats, hidden: 0)
                : limit(node.chats, pageSize: chatPageSize, isActive: \.isActive)
            lines += chats.shown.map { .chat($0, depth: depth + 1) }
            if chats.hidden > 0 {
                lines.append(.moreChats(projectID: node.project.id, hidden: chats.hidden, depth: depth + 1))
            }
            for worktree in node.worktrees {
                append(worktree, depth: depth + 1)
            }
        }
        for node in limited.shown {
            append(node, depth: 0)
        }
        if limited.hidden > 0 {
            lines.append(.moreProjects(hidden: limited.hidden))
        }

        // A finished session the server left out was removed or hidden by the user, so it stays
        // out. A live one must stay reachable, and with no projects at all (the request
        // failed) every session is listed rather than none.
        let others = pool.unclaimed
            .filter { projects.isEmpty || $0.isLive || $0.awaitingApproval }
            .map(MacSidebarChat.session)
            .filter { !isSearching || $0.matches(query) || $0.directoryMatches(query) }
        if !others.isEmpty {
            lines.append(.otherSessionsHeader)
            lines += others.map { .chat($0, depth: 0) }
        }
        return lines
    }

    // MARK: - Tree

    private struct Node {
        let project: FleetProjectItem
        var chats: [MacSidebarChat]
        var worktrees: [Node]

        var isActive: Bool {
            chats.contains(where: \.isActive) || worktrees.contains(where: \.isActive)
        }

        var awaitingApproval: Bool {
            chats.contains(where: \.awaitingApproval) || worktrees.contains(where: \.awaitingApproval)
        }

        var totalChatCount: Int {
            chats.count + worktrees.reduce(0) { $0 + $1.totalChatCount }
        }

        /// A folder that matches keeps all its chats; otherwise only the chats that match.
        func filtered(by query: String) -> Node? {
            let fields = [project.name, project.workspaceLabel, project.gitBranch ?? ""]
            if fields.contains(where: { $0.lowercased().contains(query) }) { return self }
            var copy = self
            copy.chats = chats.filter { $0.matches(query) }
            copy.worktrees = worktrees.compactMap { $0.filtered(by: query) }
            return copy.chats.isEmpty && copy.worktrees.isEmpty ? nil : copy
        }
    }

    private struct SessionPool {
        private let sessions: [FleetSessionItem]
        private var claimed: Set<String> = []

        init(_ sessions: [FleetSessionItem]) {
            self.sessions = sessions
        }

        var unclaimed: [FleetSessionItem] {
            sessions.filter { !claimed.contains($0.id) }
        }

        mutating func place(_ project: FleetProjectItem) -> Node {
            var chats: [MacSidebarChat] = []
            for ref in project.chats {
                let free = unclaimed.filter { $0.hostID == ref.hostID }
                let match = free.first { ref.sessionID != nil && $0.sessionID == ref.sessionID }
                    ?? free.first { ref.conversationID != nil && $0.conversationID == ref.conversationID }
                if let match {
                    claimed.insert(match.id)
                    chats.append(.session(match))
                } else {
                    chats.append(.reference(ref))
                }
            }
            var worktrees: [Node] = []
            for worktree in project.worktrees {
                worktrees.append(place(worktree))
            }
            return Node(project: project, chats: chats, worktrees: worktrees)
        }

        /// The two lists are fetched separately, so a session started in between can be missing
        /// from its project for one refresh. Its directory still says where it belongs.
        mutating func adoptByDirectory(_ node: Node) -> Node {
            var copy = node
            let extra = unclaimed.filter {
                ($0.isLive || $0.awaitingApproval)
                    && $0.hostID == node.project.hostID
                    && !$0.cwd.isEmpty
                    && $0.cwd == node.project.cwd
            }
            claimed.formUnion(extra.map(\.id))
            copy.chats = extra.map(MacSidebarChat.session) + node.chats
            copy.worktrees = []
            for worktree in node.worktrees {
                copy.worktrees.append(adoptByDirectory(worktree))
            }
            return copy
        }
    }
}

private extension MacSidebarChat {
    func directoryMatches(_ query: String) -> Bool {
        guard case .session(let item) = self else { return false }
        return item.workspaceLabel.lowercased().contains(query)
    }
}
