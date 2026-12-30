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

// MARK: - Quiet Sidebar Presentation, Dot Priority & Tooltips (PA-435)

/// Semantic dot color for a sidebar row: orange strictly beats blue.
public enum MacSidebarDotTone: String, Equatable, Hashable, Sendable {
    case orange
    case blue
}

/// Distinguishes why a calm blue (accent) trailing dot is shown for VoiceOver.
public enum MacSidebarActiveDotReason: String, Equatable, Hashable, Sendable {
    case running
    case unread
    case runningAndUnread
}

/// At most ONE trailing indicator dot per sidebar row (PA-435).
///
/// Priority order:
/// 1. `.needsYou` (orange): awaiting approval or human help.
/// 2. `.active` (blue / accent): running or unread.
/// 3. `.none`: idle (no dot, even when a session is live and idle).
public enum MacSidebarTrailingDot: Equatable, Hashable, Sendable {
    case none
    case active(MacSidebarActiveDotReason)
    case needsYou

    public var tone: MacSidebarDotTone? {
        switch self {
        case .none: return nil
        case .active: return .blue
        case .needsYou: return .orange
        }
    }

    public var isVisible: Bool {
        self != .none
    }

    public var accessibilityLabel: String? {
        switch self {
        case .none:
            return nil
        case .needsYou:
            return "Needs your approval"
        case .active(.running):
            return "Running"
        case .active(.unread):
            return "Unread"
        case .active(.runningAndUnread):
            return "Running, unread"
        }
    }

    /// Resolves at most one trailing dot, always prioritizing orange (`needsYou`)
    /// before blue (`isRunning` / `isUnread`).
    public static func resolve(
        needsYou: Bool,
        isRunning: Bool,
        isUnread: Bool
    ) -> MacSidebarTrailingDot {
        if needsYou { return .needsYou }
        if isRunning && isUnread { return .active(.runningAndUnread) }
        if isRunning { return .active(.running) }
        if isUnread { return .active(.unread) }
        return .none
    }

    public static func forSession(_ session: FleetSessionItem) -> MacSidebarTrailingDot {
        resolve(
            needsYou: session.awaitingApproval,
            isRunning: session.isLive && session.isBusy,
            isUnread: session.unread
        )
    }

    public static func forProjectChat(_ ref: FleetProjectChatRef) -> MacSidebarTrailingDot {
        resolve(
            needsYou: ref.awaitingApproval,
            isRunning: ref.isBusy,
            isUnread: ref.unread
        )
    }

    public static func forPlannerChat(
        _ chat: FleetPlannerChatItem,
        hasPendingApprovalOverride: Bool = false
    ) -> MacSidebarTrailingDot {
        resolve(
            needsYou: chat.awaitingApproval || hasPendingApprovalOverride,
            isRunning: chat.isBusy,
            isUnread: chat.unread
        )
    }

    /// Collapsed project folders summarize their subtree into at most one dot
    /// (orange approval beats blue running/unread). Expanded folders show `.none`.
    public static func forCollapsedProject(
        _ project: FleetProjectItem,
        sessions: [FleetSessionItem],
        isExpanded: Bool,
        awaitingApproval: Bool
    ) -> MacSidebarTrailingDot {
        guard !isExpanded else { return .none }
        let subtree = MacSidebarModel.collapsedFolderStatus(project: project, sessions: sessions)
        return resolve(
            needsYou: awaitingApproval || subtree.needsYou,
            isRunning: subtree.isRunning,
            isUnread: subtree.isUnread
        )
    }

    public static func forCollapsedScheduledFolder(
        _ partition: FleetPlannerChatPartition,
        isExpanded: Bool,
        pendingApprovalChatIDs: Set<String> = []
    ) -> MacSidebarTrailingDot {
        guard !isExpanded else { return .none }
        let needsYou = partition.scheduledApprovalCount > 0
            || partition.scheduled.contains { pendingApprovalChatIDs.contains($0.chatID) }
        let isRunning = partition.scheduledBusyCount > 0
        let isUnread = partition.scheduled.contains(where: \.unread)
        return resolve(needsYou: needsYou, isRunning: isRunning, isUnread: isUnread)
    }
}

public extension MacSidebarModel {
    /// Summarizes whether any chat in `project` or its nested `worktrees` (including
    /// live sessions matched by ID or adopted by directory) needs approval, is running,
    /// or is unread, so collapsed project folders can show one trailing dot.
    static func collapsedFolderStatus(
        project: FleetProjectItem,
        sessions: [FleetSessionItem]
    ) -> (needsYou: Bool, isRunning: Bool, isUnread: Bool) {
        var claimedIDs: Set<String> = []
        var needsYou = false
        var isRunning = false
        var isUnread = false

        func inspect(_ node: FleetProjectItem) {
            for ref in node.chats {
                let match = sessions.first { session in
                    guard !claimedIDs.contains(session.id), session.hostID == ref.hostID else { return false }
                    if let sid = ref.sessionID, session.sessionID == sid { return true }
                    if let cid = ref.conversationID, session.conversationID == cid { return true }
                    return false
                }
                if let match {
                    claimedIDs.insert(match.id)
                    if match.awaitingApproval { needsYou = true }
                    if match.isLive && match.isBusy { isRunning = true }
                    if match.unread { isUnread = true }
                } else {
                    if ref.awaitingApproval { needsYou = true }
                    if ref.isBusy { isRunning = true }
                    if ref.unread { isUnread = true }
                }
            }
            for session in sessions where !claimedIDs.contains(session.id) {
                guard (session.isLive || session.awaitingApproval),
                      session.hostID == node.hostID,
                      !session.cwd.isEmpty,
                      session.cwd == node.cwd else { continue }
                claimedIDs.insert(session.id)
                if session.awaitingApproval { needsYou = true }
                if session.isLive && session.isBusy { isRunning = true }
                if session.unread { isUnread = true }
            }
            for worktree in node.worktrees {
                inspect(worktree)
            }
        }

        inspect(project)
        return (needsYou, isRunning, isUnread)
    }
}

/// Tooltip builders moving path, agent, model, branch, and relative time out of
/// one-line sidebar rows into hover tooltips (PA-435).
public enum MacSidebarRowFormatter {
    public static func sessionTooltip(
        for session: FleetSessionItem,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        timeZone: TimeZone = .current
    ) -> String {
        var lines: [String] = [session.displayTitle]
        let fullPath = trimmed(session.cwd) ?? trimmed(session.workspaceLabel)
        if let fullPath {
            lines.append(fullPath)
        }
        var details: [String] = []
        if let agent = trimmed(session.agentDisplayName) {
            details.append(agent)
        }
        if let model = trimmed(session.model) {
            details.append(model)
        }
        if session.isTerminal {
            details.append(session.isLive ? "Live Terminal" : "Terminal")
        }
        let rel = FleetSessionRowFormatter.compactRelativeTime(
            fromMs: session.updatedAtMs,
            nowMs: nowMs,
            timeZone: timeZone
        )
        if !rel.isEmpty {
            details.append(rel)
        }
        if session.awaitingApproval {
            details.append("Needs approval")
        } else if session.isLive && session.isBusy {
            details.append("Running")
        } else if session.unread {
            details.append("Unread")
        }
        if session.skipPermissionsEnabled {
            details.append("Auto-approve")
        }
        if !details.isEmpty {
            lines.append(details.joined(separator: " · "))
        }
        return lines.joined(separator: "\n")
    }

    public static func projectChatTooltip(
        for ref: FleetProjectChatRef,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        timeZone: TimeZone = .current
    ) -> String {
        var lines: [String] = [ref.title]
        if let cwd = trimmed(ref.cwd) {
            lines.append(cwd)
        }
        var details: [String] = []
        if let agent = trimmed(ref.agentDisplayName) {
            details.append(agent)
        }
        let rel = FleetSessionRowFormatter.compactRelativeTime(
            fromMs: ref.updatedAtMs,
            nowMs: nowMs,
            timeZone: timeZone
        )
        if !rel.isEmpty {
            details.append(rel)
        }
        if ref.awaitingApproval {
            details.append("Needs approval")
        } else if ref.isBusy {
            details.append("Running")
        } else if ref.unread {
            details.append("Unread")
        }
        if !details.isEmpty {
            lines.append(details.joined(separator: " · "))
        }
        return lines.joined(separator: "\n")
    }

    public static func plannerChatTooltip(
        for chat: FleetPlannerChatItem,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        timeZone: TimeZone = .current
    ) -> String {
        var lines: [String] = [chat.displayTitle]
        var details: [String] = []
        if let ws = trimmed(chat.workspaceName) {
            details.append(ws)
        }
        if let model = trimmed(chat.lastModelID) {
            details.append(model)
        }
        let rel = FleetSessionRowFormatter.compactRelativeTime(
            fromMs: chat.lastActivityAtMs,
            nowMs: nowMs,
            timeZone: timeZone
        )
        if !rel.isEmpty {
            details.append(rel)
        }
        if chat.awaitingApproval {
            details.append("Needs approval")
        } else if chat.isBusy {
            details.append("Running")
        } else if chat.unread {
            details.append("Unread")
        }
        if chat.skipToolApprovalsEnabled {
            details.append("Auto-approve")
        }
        if !details.isEmpty {
            lines.append(details.joined(separator: " · "))
        }
        return lines.joined(separator: "\n")
    }

    public static func projectTooltip(for project: FleetProjectItem) -> String {
        var lines: [String] = [project.name]
        if let path = trimmed(project.cwd) ?? trimmed(project.workspaceLabel) {
            lines.append(path)
        }
        var details: [String] = []
        if let branch = trimmed(project.gitBranch) {
            details.append(branch)
        }
        if let status = trimmed(project.gitStatus) {
            details.append(status)
        }
        if project.liveChatCount > 0 {
            details.append("\(project.liveChatCount) live")
        }
        if !details.isEmpty {
            lines.append(details.joined(separator: " · "))
        }
        return lines.joined(separator: "\n")
    }

    public static func docWorkspaceTooltip(for workspace: NativeDocWorkspace) -> String {
        var lines: [String] = [workspace.name]
        if let path = trimmed(workspace.path) {
            lines.append(path)
        }
        if workspace.autoApproveEdits {
            lines.append("Edits auto-approved")
        }
        return lines.joined(separator: "\n")
    }

    public static func vaultTooltip(for vault: FleetVaultItem) -> String {
        if let host = trimmed(vault.hostLabel) {
            return "\(vault.name) · \(host)"
        }
        return vault.name
    }

    /// Clear VoiceOver label for a coding session row in the sidebar (which renders
    /// without a chat bubble icon under PA-438 so title, agent/kind, pin, auto-approve,
    /// and status dot stay unambiguous to VoiceOver users).
    public static func codingSessionAccessibilityLabel(
        for session: FleetSessionItem,
        showAutoApproveShield: Bool,
        dot: MacSidebarTrailingDot
    ) -> String {
        var parts: [String] = [session.displayTitle]
        if let agent = trimmed(session.agentDisplayName) {
            parts.append("\(agent) chat")
        } else {
            parts.append("Coding chat")
        }
        if session.pinned {
            parts.append("Pinned")
        }
        if showAutoApproveShield {
            parts.append("Auto-approve enabled")
        }
        if let dotLabel = dot.accessibilityLabel {
            parts.append(dotLabel)
        }
        return parts.joined(separator: ", ")
    }

    /// Clear VoiceOver label for a project chat reference row in the sidebar (PA-438).
    public static func projectChatAccessibilityLabel(
        for ref: FleetProjectChatRef,
        dot: MacSidebarTrailingDot
    ) -> String {
        var parts: [String] = [ref.title]
        if ref.isTerminal {
            if let agent = trimmed(ref.agentDisplayName) {
                parts.append("\(agent) terminal")
            } else {
                parts.append("Terminal")
            }
        } else if let agent = trimmed(ref.agentDisplayName) {
            parts.append("\(agent) chat")
        } else {
            parts.append("Coding chat")
        }
        if ref.pinned {
            parts.append("Pinned")
        }
        if let dotLabel = dot.accessibilityLabel {
            parts.append(dotLabel)
        }
        return parts.joined(separator: ", ")
    }

    private static func trimmed(_ raw: String?) -> String? {
        guard let value = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty else {
            return nil
        }
        return value
    }
}

// MARK: - Top Rows (Inbox, Activity) & Attention-Only Tool Rows (PA-435)

/// Tools that live in the menu bar and appear in the sidebar strictly when they need attention.
public enum MacSidebarAttentionToolKind: String, Identifiable, Equatable, Hashable, Sendable {
    case opsConsole
    case sharedBrowsers
    case flashcards
    case offlineReader

    public var id: String { rawValue }
}

/// One conditional attention-only sidebar row for Ops Console, Shared Browsers,
/// Flashcards, or Offline Reader.
public struct MacSidebarAttentionRow: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { kind.rawValue }
    public let kind: MacSidebarAttentionToolKind
    public let title: String
    public let systemImage: String
    public let count: Int
    public let detailLabel: String?
    public let dot: MacSidebarTrailingDot
    public let tooltip: String
    public let accessibilityLabel: String

    public init(
        kind: MacSidebarAttentionToolKind,
        title: String,
        systemImage: String,
        count: Int,
        detailLabel: String? = nil,
        dot: MacSidebarTrailingDot,
        tooltip: String,
        accessibilityLabel: String
    ) {
        self.kind = kind
        self.title = title
        self.systemImage = systemImage
        self.count = max(0, count)
        self.detailLabel = detailLabel
        self.dot = dot
        self.tooltip = tooltip
        self.accessibilityLabel = accessibilityLabel
    }
}

/// Pure summary driving the sidebar's top Inbox, Activity, host-switcher approval notice,
/// and conditional attention rows (PA-435).
///
/// Invariant: when locked or when nothing waits, zero orange/red flags and empty `attentionRows`.
public struct MacSidebarTopSummary: Equatable, Hashable, Sendable {
    public let inboxCount: Int
    public let inboxNeedsYou: Bool
    public let inboxDot: MacSidebarTrailingDot
    public let inboxAccessibilityLabel: String
    public let inboxTooltip: String
    public let activityRunningCount: Int
    public let activityAccessibilityLabel: String
    public let activityTooltip: String
    public let otherHubHostApprovalsCount: Int
    public let otherHubHostApprovalsTooltip: String?
    public let attentionRows: [MacSidebarAttentionRow]

    public static let empty = MacSidebarTopSummary(
        inboxCount: 0,
        inboxNeedsYou: false,
        inboxDot: .none,
        inboxAccessibilityLabel: "Inbox",
        inboxTooltip: "Attention Inbox (⌘⇧I)",
        activityRunningCount: 0,
        activityAccessibilityLabel: "Activity",
        activityTooltip: "Activity — Mission Control (⌘⇧M)",
        otherHubHostApprovalsCount: 0,
        otherHubHostApprovalsTooltip: nil,
        attentionRows: []
    )

    public static func build(
        isLocked: Bool,
        isHub: Bool,
        hosts: [FleetHostItem],
        selectedHostID: String?,
        sessions: [FleetSessionItem],
        plannerChats: [FleetPlannerChatItem],
        homePendingApprovalsCount: Int,
        inboxApprovalsCount: Int,
        inboxBrowserHelpsCount: Int,
        homeBrowsersPendingHelpCount: Int,
        failedCICount: Int,
        dueReviewsCount: Int,
        uncheckedDigestCount: Int,
        isOnline: Bool,
        isOfflineReaderEnabled: Bool,
        offlineCachedNoteCount: Int,
        offlinePendingMasteryCount: Int,
        offlineConflictMasteryCount: Int
    ) -> MacSidebarTopSummary {
        guard !isLocked else { return .empty }

        let activeHost = hosts.first(where: { $0.id == selectedHostID })
            ?? hosts.first(where: \.isDefault)
            ?? hosts.first

        let otherHostsWithApprovals: [FleetHostItem] = isHub
            ? hosts.filter { $0.id != activeHost?.id && $0.pendingApprovalsCount > 0 }
            : []
        let otherHubHostApprovalsCount = otherHostsWithApprovals.reduce(0) {
            $0 + max(0, $1.pendingApprovalsCount)
        }
        let otherHubTooltip: String? = {
            guard otherHubHostApprovalsCount > 0 else { return nil }
            let labels = otherHostsWithApprovals.map { "\($0.label) (\($0.pendingApprovalsCount))" }
            return "Approvals waiting on \(labels.joined(separator: ", "))"
        }()

        let totalHubApprovals = isHub
            ? hosts.reduce(0) { $0 + max(0, $1.pendingApprovalsCount) }
            : 0
        let effectiveApprovals = max(
            max(0, inboxApprovalsCount),
            max(max(0, homePendingApprovalsCount), totalHubApprovals)
        )
        let effectiveBrowserHelps = max(
            max(0, inboxBrowserHelpsCount),
            max(0, homeBrowsersPendingHelpCount)
        )
        let safeFailedCI = max(0, failedCICount)
        let safeDueReviews = max(0, dueReviewsCount)
        let safeDigest = max(0, uncheckedDigestCount)

        let inboxCount = effectiveApprovals + effectiveBrowserHelps + safeFailedCI + safeDueReviews + safeDigest
        let inboxNeedsYou = effectiveApprovals > 0 || effectiveBrowserHelps > 0 || safeFailedCI > 0
        let inboxDot: MacSidebarTrailingDot = inboxNeedsYou ? .needsYou : .none

        var inboxParts: [String] = []
        if effectiveApprovals > 0 {
            inboxParts.append("\(effectiveApprovals) approval\(effectiveApprovals == 1 ? "" : "s")")
        }
        if effectiveBrowserHelps > 0 {
            inboxParts.append("\(effectiveBrowserHelps) browser help")
        }
        if safeFailedCI > 0 {
            inboxParts.append("\(safeFailedCI) failed CI")
        }
        if safeDueReviews > 0 {
            inboxParts.append("\(safeDueReviews) due review\(safeDueReviews == 1 ? "" : "s")")
        }
        if safeDigest > 0 {
            inboxParts.append("\(safeDigest) digest item\(safeDigest == 1 ? "" : "s")")
        }
        let inboxTooltip = inboxParts.isEmpty
            ? "Attention Inbox (⌘⇧I)"
            : "Attention Inbox — \(inboxParts.joined(separator: ", ")) (⌘⇧I)"
        let inboxA11y = inboxCount > 0
            ? "Inbox, \(inboxCount) waiting\(inboxNeedsYou ? ", needs your attention" : "")"
            : "Inbox"

        let localRunning = sessions.filter { $0.isLive && $0.isBusy }.count
            + plannerChats.filter(\.isBusy).count
        let hubRunning = isHub
            ? hosts.reduce(0) { $0 + max(0, $1.runningCount) }
            : 0
        let activityRunning = max(localRunning, hubRunning)
        let activityTooltip = activityRunning > 0
            ? "Activity — Mission Control, \(activityRunning) running (⌘⇧M)"
            : "Activity — Mission Control (⌘⇧M)"
        let activityA11y = activityRunning > 0
            ? "Activity, \(activityRunning) running"
            : "Activity"

        var attentionRows: [MacSidebarAttentionRow] = []

        if safeFailedCI > 0 {
            let noun = safeFailedCI == 1 ? "failed CI build" : "failed CI builds"
            attentionRows.append(MacSidebarAttentionRow(
                kind: .opsConsole,
                title: "Ops Console",
                systemImage: "clock.badge.checkmark",
                count: safeFailedCI,
                dot: .needsYou,
                tooltip: "Ops Console — \(safeFailedCI) \(noun) (⌘⌥O)",
                accessibilityLabel: "Ops Console, \(safeFailedCI) \(noun)"
            ))
        }

        if effectiveBrowserHelps > 0 {
            let noun = effectiveBrowserHelps == 1 ? "browser needs help" : "browsers need help"
            attentionRows.append(MacSidebarAttentionRow(
                kind: .sharedBrowsers,
                title: "Shared Browsers",
                systemImage: "globe",
                count: effectiveBrowserHelps,
                dot: .needsYou,
                tooltip: "Shared Browsers — \(effectiveBrowserHelps) \(noun) (⌘⌥B)",
                accessibilityLabel: "Shared Browsers, \(effectiveBrowserHelps) \(noun)"
            ))
        }

        if safeDueReviews > 0 {
            let noun = safeDueReviews == 1 ? "card due" : "cards due"
            attentionRows.append(MacSidebarAttentionRow(
                kind: .flashcards,
                title: "Flashcards",
                systemImage: "rectangle.stack",
                count: safeDueReviews,
                dot: .none,
                tooltip: "Flashcard Study — \(safeDueReviews) \(noun) (⌘⇧L)",
                accessibilityLabel: "Flashcards, \(safeDueReviews) \(noun)"
            ))
        }

        let safeConflicts = max(0, offlineConflictMasteryCount)
        let safePendingSync = max(0, offlinePendingMasteryCount)
        let safeOfflineNotes = max(0, offlineCachedNoteCount)
        if safeConflicts > 0 {
            let noun = safeConflicts == 1 ? "sync conflict" : "sync conflicts"
            attentionRows.append(MacSidebarAttentionRow(
                kind: .offlineReader,
                title: "Offline Reader",
                systemImage: "book.pages",
                count: safeConflicts,
                dot: .needsYou,
                tooltip: "Offline Reader — \(safeConflicts) \(noun)",
                accessibilityLabel: "Offline Reader, \(safeConflicts) \(noun)"
            ))
        } else if safePendingSync > 0 {
            let noun = safePendingSync == 1 ? "update pending sync" : "updates pending sync"
            attentionRows.append(MacSidebarAttentionRow(
                kind: .offlineReader,
                title: "Offline Reader",
                systemImage: "book.pages",
                count: safePendingSync,
                dot: .active(.unread),
                tooltip: "Offline Reader — \(safePendingSync) \(noun)",
                accessibilityLabel: "Offline Reader, \(safePendingSync) \(noun)"
            ))
        } else if !isOnline && isOfflineReaderEnabled && safeOfflineNotes > 0 {
            let noun = safeOfflineNotes == 1 ? "cached note" : "cached notes"
            attentionRows.append(MacSidebarAttentionRow(
                kind: .offlineReader,
                title: "Offline Reader",
                systemImage: "book.pages",
                count: safeOfflineNotes,
                detailLabel: "Offline",
                dot: .none,
                tooltip: "Offline Reader — Offline, \(safeOfflineNotes) \(noun) available",
                accessibilityLabel: "Offline Reader, offline, \(safeOfflineNotes) \(noun)"
            ))
        }

        return MacSidebarTopSummary(
            inboxCount: inboxCount,
            inboxNeedsYou: inboxNeedsYou,
            inboxDot: inboxDot,
            inboxAccessibilityLabel: inboxA11y,
            inboxTooltip: inboxTooltip,
            activityRunningCount: activityRunning,
            activityAccessibilityLabel: activityA11y,
            activityTooltip: activityTooltip,
            otherHubHostApprovalsCount: otherHubHostApprovalsCount,
            otherHubHostApprovalsTooltip: otherHubTooltip,
            attentionRows: attentionRows
        )
    }
}

// MARK: - Bottom Sidebar Usage Line & Popover Cost Summary (Option 1, PA-435)

/// Aggregated "Today's Cost" summary displayed inside the usage popover (PA-435).
public struct MacUsageCostSummary: Equatable, Hashable, Sendable {
    public let providerSpend: NativeUsageSpendBreakdown?
    public let sessionSpend: NativeUsageSpendBreakdown?
    public let totalCostText: String?
    public let totalTokenText: String?

    public var hasAnyData: Bool {
        (providerSpend?.hasAnyMetric == true) || (sessionSpend?.hasAnyMetric == true)
    }
}

/// Resolved presentation model for the always-visible bottom-of-sidebar usage line (PA-435).
///
/// Reuses `WorkspaceInspectorInfoBuilder.meterWarningThresholdPercent` (80%) and
/// `WorkspaceInspectorInfoBuilder.meterTone(percent:)` so the sidebar line, Inspector Info
/// meters, and composer usage warning never drift on threshold or provider choice.
public struct MacSidebarUsageLine: Equatable, Hashable, Sendable {
    public let provider: NativeUsageProviderKind
    public let providerDisplayName: String
    public let windowLabel: String
    public let percentUsed: Double
    public let roundedPercent: Int
    public let fraction: Double
    public let tone: WorkspaceInspectorMeterTone
    /// Shown on the sidebar line strictly when `isWarning == true` (>= 80%).
    public let resetText: String?
    /// Full reset string used in tooltips and VoiceOver regardless of threshold.
    public let fullResetDetail: String?
    public let tooltip: String
    public let accessibilityLabel: String

    public var isWarning: Bool {
        tone == .warn
    }
}

/// Pure selection & formatting logic for the sidebar bottom usage line and composer warning.
public enum MacSidebarUsageLineBuilder {
    /// Shared 80% threshold from `WorkspaceInspectorInfoBuilder`.
    public static var warningThresholdPercent: Double {
        WorkspaceInspectorInfoBuilder.meterWarningThresholdPercent
    }

    /// Maps an agent ID, display name, or optional model ID to a `NativeUsageProviderKind`.
    public static func resolveProviderKind(
        agentID: String?,
        modelID: String? = nil
    ) -> NativeUsageProviderKind? {
        if let rawAgent = nonEmpty(agentID) {
            if let exact = NativeUsageProviderKind.from(rawAgentID: rawAgent) {
                return exact
            }
            let lower = rawAgent.lowercased()
            if lower.contains("claude") { return .claude }
            if lower.contains("codex") { return .codex }
            if lower.contains("antigravity") || lower == "agy" { return .agy }
            if lower.contains("gemini") { return .gemini }
        }
        if let rawModel = nonEmpty(modelID) {
            let lower = rawModel.lowercased()
            if lower.contains("claude") { return .claude }
            if lower.contains("codex") { return .codex }
            if lower.contains("antigravity") || lower.hasPrefix("agy") { return .agy }
            if lower.contains("gemini") { return .gemini }
        }
        return nil
    }

    /// Picks the fullest limit window of a provider snapshot (deterministic tie-break:
    /// prefers 5h window, then earliest window order).
    public static func fullestWindow(
        of provider: NativeUsageProviderSnapshot
    ) -> NativeUsageWindow? {
        let windows = provider.effectiveWindows
        guard var best = windows.first else { return nil }
        for candidate in windows.dropFirst() {
            if candidate.percentUsed > best.percentUsed {
                best = candidate
            } else if candidate.percentUsed == best.percentUsed,
                      NativeUsageGaugeLayout.isFiveHourLabel(candidate.label),
                      !NativeUsageGaugeLayout.isFiveHourLabel(best.label) {
                best = candidate
            }
        }
        return best
    }

    /// Picks the provider and its fullest limit window for the sidebar usage line or
    /// composer warning:
    /// - Scopes to `openChatHostID ?? selectedHostID` on Hub when non-empty.
    /// - When the open chat resolves to a known provider that reports usage on that host,
    ///   picks that provider and its fullest window.
    /// - Otherwise, when `fallbackToFullestWhenPreferredUnavailable == true` (no chat open,
    ///   or open chat's provider does not report usage), picks the fullest reporting provider.
    public static func selectProviderAndWindow(
        providers: [NativeUsageProviderSnapshot],
        isHub: Bool,
        selectedHostID: String?,
        openChatHostID: String? = nil,
        openChatAgentID: String? = nil,
        openChatModelID: String? = nil,
        fallbackToFullestWhenPreferredUnavailable: Bool = true
    ) -> (provider: NativeUsageProviderSnapshot, window: NativeUsageWindow)? {
        let effectiveHostID = nonEmpty(openChatHostID) ?? nonEmpty(selectedHostID)
        let scoped: [NativeUsageProviderSnapshot]
        if isHub, let effectiveHostID {
            scoped = providers.filter { $0.isRenderable && $0.hostID == effectiveHostID }
        } else {
            scoped = providers.filter(\.isRenderable)
        }
        guard !scoped.isEmpty else { return nil }

        let preferredKind = resolveProviderKind(agentID: openChatAgentID, modelID: openChatModelID)
        let candidates: [NativeUsageProviderSnapshot]
        if let preferredKind {
            let matching = scoped.filter { $0.provider == preferredKind }
            if !matching.isEmpty {
                candidates = matching
            } else if fallbackToFullestWhenPreferredUnavailable {
                candidates = scoped
            } else {
                return nil
            }
        } else {
            candidates = scoped
        }

        let order = NativeUsageProviderKind.allCases
        var best: (provider: NativeUsageProviderSnapshot, window: NativeUsageWindow)?
        for provider in candidates {
            guard let window = fullestWindow(of: provider) else { continue }
            if let current = best {
                if window.percentUsed > current.window.percentUsed {
                    best = (provider, window)
                } else if window.percentUsed == current.window.percentUsed {
                    let lhsRank = order.firstIndex(of: provider.provider) ?? Int.max
                    let rhsRank = order.firstIndex(of: current.provider.provider) ?? Int.max
                    if lhsRank < rhsRank {
                        best = (provider, window)
                    } else if lhsRank == rhsRank,
                              provider.displayName.localizedCaseInsensitiveCompare(current.provider.displayName) == .orderedAscending {
                        best = (provider, window)
                    }
                }
            } else {
                best = (provider, window)
            }
        }
        return best
    }

    /// Formats a compact window label consistent with `MacToolbarModel` (`"5h limit"`,
    /// `"weekly limit"`, or the trimmed label / `"limit"`).
    public static func compactWindowName(for rawLabel: String?) -> String {
        guard let label = nonEmpty(rawLabel) else { return "limit" }
        if NativeUsageGaugeLayout.isFiveHourLabel(label) {
            return "5h limit"
        }
        if NativeUsageGaugeLayout.isWeeklyLabel(label) {
            return "weekly limit"
        }
        return label
    }

    /// Formats a short reset string suitable for the narrow bottom sidebar line
    /// (prefers live countdown like `"Resets in 1h 20m"`, falls back to verbatim label).
    public static func compactResetText(
        for window: NativeUsageWindow,
        now: Date = Date()
    ) -> String? {
        if let countdown = NativeUsageGaugeLayout.formatResetCountdown(for: window, now: now) {
            return "Resets \(countdown)"
        }
        if let rawLabel = nonEmpty(window.resetsAtLabel) {
            return "Resets \(rawLabel)"
        }
        return nil
    }

    /// Builds the bottom-of-sidebar usage line, or returns `nil` (hidden) when locked
    /// or when no provider reports usage.
    public static func build(
        isLocked: Bool,
        providers: [NativeUsageProviderSnapshot],
        isHub: Bool,
        selectedHostID: String?,
        openChatHostID: String? = nil,
        openChatAgentID: String? = nil,
        openChatModelID: String? = nil,
        now: Date = Date()
    ) -> MacSidebarUsageLine? {
        guard !isLocked else { return nil }
        guard let selection = selectProviderAndWindow(
            providers: providers,
            isHub: isHub,
            selectedHostID: selectedHostID,
            openChatHostID: openChatHostID,
            openChatAgentID: openChatAgentID,
            openChatModelID: openChatModelID,
            fallbackToFullestWhenPreferredUnavailable: true
        ) else {
            return nil
        }

        let provider = selection.provider
        let window = selection.window
        let tone = WorkspaceInspectorInfoBuilder.meterTone(percent: window.percentUsed)
        let isWarning = tone == .warn
        let percent = window.roundedPercentUsed
        let windowName = compactWindowName(for: window.label)
        let fullReset = WorkspaceInspectorInfoBuilder.formatResetDetail(for: window, now: now)
        let compactReset = isWarning ? compactResetText(for: window, now: now) : nil

        let tooltipParts = [
            "\(provider.displayName) · \(windowName): \(percent)% used",
            fullReset,
            "Click for all providers and today's cost",
        ].compactMap { $0 }

        var a11yParts: [String] = [
            isWarning ? "\(provider.displayName) usage warning" : "\(provider.displayName) usage",
            "\(windowName) \(percent) percent used",
        ]
        if let resetForVoiceOver = compactReset ?? fullReset, isWarning {
            a11yParts.append(resetForVoiceOver)
        }

        return MacSidebarUsageLine(
            provider: provider.provider,
            providerDisplayName: provider.displayName,
            windowLabel: windowName,
            percentUsed: window.percentUsed,
            roundedPercent: percent,
            fraction: min(1.0, max(0.0, window.percentUsed / 100.0)),
            tone: tone,
            resetText: compactReset,
            fullResetDetail: fullReset,
            tooltip: tooltipParts.joined(separator: " · "),
            accessibilityLabel: a11yParts.joined(separator: ", ")
        )
    }

    /// Aggregates Today's Cost for the usage popover from provider-reported spend
    /// and any observed in-memory session spend.
    public static func buildCostSummary(
        providers: [NativeUsageProviderSnapshot],
        observedSessionSpend: NativeUsageSpendBreakdown?
    ) -> MacUsageCostSummary {
        var totalSpend = 0.0
        var hasSpend = false
        var totalBudget = 0.0
        var hasBudget = false
        var totalTokens = 0
        var hasTokens = false
        var totalIn = 0
        var hasIn = false
        var totalOut = 0
        var hasOut = false

        for provider in providers {
            if let s = provider.spend {
                if let usd = s.spendUsd, usd.isFinite { totalSpend += usd; hasSpend = true }
                if let budget = s.budgetUsd, budget.isFinite { totalBudget += budget; hasBudget = true }
                if let tok = s.totalTokens { totalTokens += tok; hasTokens = true }
                if let inp = s.inputTokens { totalIn += inp; hasIn = true }
                if let out = s.outputTokens { totalOut += out; hasOut = true }
            }
        }

        let providerSpend: NativeUsageSpendBreakdown? = (hasSpend || hasBudget || hasTokens || hasIn || hasOut)
            ? NativeUsageSpendBreakdown(
                spendUsd: hasSpend ? totalSpend : nil,
                budgetUsd: hasBudget ? totalBudget : nil,
                totalTokens: hasTokens ? totalTokens : nil,
                inputTokens: hasIn ? totalIn : nil,
                outputTokens: hasOut ? totalOut : nil
            )
            : nil

        let sessionSpend = (observedSessionSpend?.hasAnyMetric == true) ? observedSessionSpend : nil

        let headlineSpend = providerSpend?.spendUsd ?? sessionSpend?.spendUsd
        let totalCostText: String? = headlineSpend.flatMap { formatUsd($0) }

        let primaryTokens = providerSpend ?? sessionSpend
        let totalTokenText: String? = primaryTokens.flatMap { formatTokens($0) }

        return MacUsageCostSummary(
            providerSpend: providerSpend,
            sessionSpend: sessionSpend,
            totalCostText: totalCostText,
            totalTokenText: totalTokenText
        )
    }

    public static func formatUsd(_ usd: Double) -> String? {
        guard usd.isFinite, usd >= 0 else { return nil }
        if usd == 0 { return "$0.00" }
        if usd >= 0.01 { return String(format: "$%.2f", usd) }
        return String(format: "$%.4f", usd)
    }

    public static func formatTokens(_ breakdown: NativeUsageSpendBreakdown) -> String? {
        if let total = breakdown.totalTokens, total > 0 {
            return "\(formatCount(total)) tokens"
        }
        var parts: [String] = []
        if let inp = breakdown.inputTokens, inp > 0 {
            parts.append("\(formatCount(inp)) in")
        }
        if let out = breakdown.outputTokens, out > 0 {
            parts.append("\(formatCount(out)) out")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private static func formatCount(_ count: Int) -> String {
        if count >= 1_000_000 {
            return String(format: "%.1fM", Double(count) / 1_000_000.0)
        }
        if count >= 1_000 {
            return String(format: "%.1fk", Double(count) / 1_000.0)
        }
        return "\(count)"
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}
