import Foundation

// MARK: - Native Home / Fleet Browser Models (PA-361, Strictly In-Memory)

public enum NativeFleetError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case unauthorized
    case crossOriginRedirectRefused
    case missingAdoptTarget(String)
    case serverError(statusCode: Int, message: String)
    case networkError(String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to view your hosts and sessions."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .unauthorized:
            return "Sign in required to load hosts and sessions."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .missingAdoptTarget(let message):
            return message.isEmpty ? "That tmux session is no longer running on this host." : message
        case .serverError(let statusCode, let message):
            return message.isEmpty ? "Server returned HTTP \(statusCode)." : message
        case .networkError(let message):
            return message.isEmpty ? "Could not reach your PocketAgent server." : message
        case .decodingError(let message):
            return message.isEmpty ? "Unexpected server response format." : message
        }
    }
}

/// Adoptable tmux target returned by `GET /api/adoptable` and `POST /api/adoptable`.
public struct AdoptedTmuxTargetInfo: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let sessionName: String
    public let cwd: String
    public let cols: Int
    public let rows: Int
    public let command: String?

    public init(
        id: String,
        sessionName: String,
        cwd: String,
        cols: Int,
        rows: Int,
        command: String? = nil
    ) {
        self.id = id
        self.sessionName = sessionName
        self.cwd = cwd
        self.cols = cols
        self.rows = rows
        self.command = command
    }
}

/// Prompt state when re-attaching an adopted tmux session whose underlying pane vanished.
public struct AdoptedTmuxRecreatePrompt: Equatable, Hashable, Sendable {
    public let sessionName: String
    public let cwd: String
    public let cwdLabel: String?

    public init(sessionName: String, cwd: String, cwdLabel: String? = nil) {
        self.sessionName = sessionName
        self.cwd = cwd
        self.cwdLabel = cwdLabel
    }

    public var displayLocation: String {
        let label = cwdLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return label.isEmpty ? cwd : label
    }
}

/// Result of `POST /api/sessions` with `adoptTargetId`.
public struct FleetReattachSessionResult: Equatable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let agent: String
    public let cwd: String
    public let status: String
    public let cols: Int
    public let rows: Int
    public let adopted: Bool
    public let adoptTargetID: String?
    public let adoptSessionName: String?
    public let skipPermissionsEnabled: Bool

    public init(
        id: String,
        title: String,
        agent: String = "shell",
        cwd: String = "",
        status: String = "running",
        cols: Int = 80,
        rows: Int = 24,
        adopted: Bool = true,
        adoptTargetID: String? = nil,
        adoptSessionName: String? = nil,
        skipPermissionsEnabled: Bool = false
    ) {
        self.id = id
        self.title = title
        self.agent = agent
        self.cwd = cwd
        self.status = status
        self.cols = cols
        self.rows = rows
        self.adopted = adopted
        self.adoptTargetID = adoptTargetID
        self.adoptSessionName = adoptSessionName
        self.skipPermissionsEnabled = skipPermissionsEnabled
    }
}

/// Shared helpers mirroring `apps/web/src/components/RecreateShellDialog.tsx`.
public enum AdoptedTmuxSessionHelper {
    /// Derives the tmux session name behind an adopted shell session.
    /// Prefers explicit `adoptSessionName`, then parses `"<cmd> · <name>"` titles.
    public static func extractSessionName(adoptSessionName: String?, title: String) -> String {
        if let explicit = adoptSessionName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicit.isEmpty {
            return explicit
        }
        let parts = title.components(separatedBy: " · ")
        if parts.count > 1 {
            let name = parts.dropFirst().joined(separator: " · ").trimmingCharacters(in: .whitespacesAndNewlines)
            if !name.isEmpty {
                return name
            }
        }
        return title.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// True when `POST /api/sessions` with `adoptTargetId` failed because the pane vanished.
    public static func isMissingAdoptTargetError(statusCode: Int, code: String?) -> Bool {
        statusCode == 404 || code == "not_found" || code == "adoption_disabled"
    }

    /// Parses standard `{ "error": { "code": "...", "message": "..." } }` error JSON.
    public static func parseAPIError(data: Data) -> (code: String?, message: String?) {
        guard !data.isEmpty,
              let envelope = try? JSONDecoder().decode(FleetErrorEnvelopeDTO.self, from: data),
              let err = envelope.error else {
            return (nil, nil)
        }
        return (err.code, err.message)
    }
}

/// Transport mode of a PocketAgent session (`packages/protocol/src/agent-events.ts`).
public enum FleetSessionTransport: String, Codable, Equatable, Hashable, Sendable {
    case structured
    case terminal
}

/// Host row displayed in the **Hosts** section on a Hub deployment (`GET /api/hub/hosts`).
public struct FleetHostItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let baseUrl: String
    public let enabled: Bool
    public let isDefault: Bool
    public let online: Bool
    public let version: String?
    public let error: String?
    public let runningCount: Int
    public let pendingApprovalsCount: Int

    public init(
        id: String,
        label: String,
        baseUrl: String = "",
        enabled: Bool = true,
        isDefault: Bool = false,
        online: Bool,
        version: String? = nil,
        error: String? = nil,
        runningCount: Int = 0,
        pendingApprovalsCount: Int = 0
    ) {
        self.id = id
        self.label = label
        self.baseUrl = baseUrl
        self.enabled = enabled
        self.isDefault = isDefault
        self.online = online
        self.version = version
        self.error = error
        self.runningCount = max(0, runningCount)
        self.pendingApprovalsCount = max(0, pendingApprovalsCount)
    }
}

/// Pending approval row surfaced at the top of `NativeHomeView` whenever any
/// coding agent or Pocket Agent is waiting on an explicit human decision.
public struct FleetPendingApprovalItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let approvalID: String?
    public let sessionID: String
    public let hostID: String?
    public let hostLabel: String?
    public let agentKind: NativeApprovalAgentKind
    public let title: String
    public let subtitle: String
    public let route: String
    public let pendingCount: Int
    /// Optional tool name / display label surfaced directly on the Home approval row.
    public let toolName: String?
    /// Bounded command / tool input preview (up to `NativeChatProtocolConstants.maxApprovalInputChars`).
    public let inputPreview: String?
    /// True ONLY when the pending permission's full details (tool name & input, or
    /// confirmed empty input) were actually loaded from the server and are rendered
    /// inline. Fail-closed (`false` by default) so un-enriched, failed-enrichment, or
    /// over-budget rows strictly disable inline Allow (leaving only Deny + Full View).
    public let isPreviewLoaded: Bool
    /// True when the command/tool input was truncated beyond what can be shown inline;
    /// strictly disables inline Allow and requires opening Full View (Deny stays available).
    public let isInputTruncated: Bool
    /// Total character count of the formatted input before truncation (if known).
    public let inputTotalChars: Int?
    /// True when this approval requires answering interactive questions in Full View.
    public let hasQuestions: Bool
    /// Present when this Pocket Agent row is parked on a `browser_help_request` (PA-400).
    public let browserID: String?
    public let browserHelpID: String?
    public let browserHelpReason: String?

    public init(
        approvalID: String?,
        sessionID: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        agentKind: NativeApprovalAgentKind,
        title: String,
        subtitle: String,
        route: String,
        pendingCount: Int = 1,
        toolName: String? = nil,
        inputPreview: String? = nil,
        isPreviewLoaded: Bool = false,
        isInputTruncated: Bool = false,
        inputTotalChars: Int? = nil,
        hasQuestions: Bool = false,
        browserID: String? = nil,
        browserHelpID: String? = nil,
        browserHelpReason: String? = nil
    ) {
        self.id = "\(hostID ?? "local"):\(agentKind.rawValue):\(sessionID):\(approvalID ?? browserHelpID ?? "prompt")"
        self.approvalID = approvalID
        self.sessionID = sessionID
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.agentKind = agentKind
        self.title = title
        self.subtitle = subtitle
        self.route = route
        self.pendingCount = max(1, pendingCount)
        self.toolName = toolName
        self.inputPreview = inputPreview
        self.isPreviewLoaded = isPreviewLoaded
        self.isInputTruncated = isInputTruncated
        self.inputTotalChars = inputTotalChars
        self.hasQuestions = hasQuestions
        self.browserID = browserID
        self.browserHelpID = browserHelpID
        self.browserHelpReason = browserHelpReason
    }

    public var browserHelpOpenRequest: NativeBrowserOpenRequest? {
        guard let browserID, NativeBrowserIDValidator.isValid(browserID) else { return nil }
        return NativeBrowserOpenRequest(
            browserID: browserID,
            hostID: hostID,
            hostLabel: hostLabel,
            label: title,
            initialHelpID: browserHelpID,
            initialHelpReason: browserHelpReason,
            initialChatID: agentKind == .pocket ? sessionID : nil,
            initialChatTitle: title
        )
    }

    public var canDecideDirectly: Bool {
        approvalID != nil
    }

    /// True ONLY when an inline Allow button is safe:
    /// - approval has an actionable ID (`canDecideDirectly`),
    /// - full tool/input details were actually loaded and displayed (`isPreviewLoaded`),
    /// - there are no interactive multi-choice questions (`!hasQuestions`),
    /// - and the command/tool input was NOT truncated (`!isInputTruncated`).
    /// Never allows approving an unseen command.
    public var allowsInlineApproval: Bool {
        canDecideDirectly && isPreviewLoaded && !hasQuestions && !isInputTruncated
    }

    public var decisionTarget: ApprovalDecisionTarget? {
        guard let approvalID else { return nil }
        switch agentKind {
        case .coding:
            return .session(sessionID: sessionID, approvalID: approvalID, hostID: hostID)
        case .pocket:
            return .planner(chatID: sessionID, approvalID: approvalID, hostID: hostID)
        }
    }

    public var nativeChatTarget: FastPathTargetSelection {
        switch agentKind {
        case .coding:
            return .codingSession(
                sessionID: sessionID,
                hostID: hostID,
                title: title,
                agentDisplayName: subtitle,
                cwd: nil,
                isLive: true
            )
        case .pocket:
            return .plannerChat(
                chatID: sessionID,
                hostID: hostID,
                title: title,
                workspaceName: subtitle
            )
        }
    }
}

/// Coding agent or shell session row (`GET [/h/<hostId>]/api/sessions` merged with
/// pin state from `GET [/h/<hostId>]/api/projects`).
public struct FleetSessionItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let sessionID: String
    public let conversationID: String?
    public let hostID: String?
    public let hostLabel: String?
    public let title: String
    public let agent: String
    public let agentDisplayName: String
    public let cwd: String
    public let workspaceLabel: String
    public let transport: FleetSessionTransport
    public let status: String
    public let isLive: Bool
    public let isBusy: Bool
    public let awaitingApproval: Bool
    public let pendingApprovalsCount: Int
    public let pendingApprovalID: String?
    public let unread: Bool
    public var pinned: Bool
    public let skipPermissionsEnabled: Bool
    public let model: String?
    public let adopted: Bool
    public let updatedAtMs: Int64
    public let adoptTargetID: String?
    public let adoptSessionName: String?
    public let isResuming: Bool

    public init(
        sessionID: String,
        conversationID: String? = nil,
        hostID: String? = nil,
        hostLabel: String? = nil,
        title: String,
        agent: String,
        agentDisplayName: String,
        cwd: String,
        workspaceLabel: String,
        transport: FleetSessionTransport,
        status: String,
        isLive: Bool,
        isBusy: Bool,
        awaitingApproval: Bool = false,
        pendingApprovalsCount: Int = 0,
        pendingApprovalID: String? = nil,
        unread: Bool = false,
        pinned: Bool = false,
        skipPermissionsEnabled: Bool = false,
        model: String? = nil,
        adopted: Bool = false,
        updatedAtMs: Int64 = 0,
        adoptTargetID: String? = nil,
        adoptSessionName: String? = nil,
        isResuming: Bool = false
    ) {
        self.id = "\(hostID ?? "local"):session:\(sessionID)"
        self.sessionID = sessionID
        self.conversationID = conversationID
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.title = title
        self.agent = agent
        self.agentDisplayName = agentDisplayName
        self.cwd = cwd
        self.workspaceLabel = workspaceLabel
        self.transport = transport
        self.status = status
        self.isLive = isLive
        self.isBusy = isBusy
        self.awaitingApproval = awaitingApproval || pendingApprovalsCount > 0
        self.pendingApprovalsCount = max(0, pendingApprovalsCount)
        self.pendingApprovalID = pendingApprovalID
        self.unread = unread
        self.pinned = pinned
        self.skipPermissionsEnabled = skipPermissionsEnabled
        self.model = model
        self.adopted = adopted
        self.updatedAtMs = updatedAtMs
        self.adoptTargetID = adoptTargetID
        self.adoptSessionName = adoptSessionName
        self.isResuming = isResuming
    }

    public var isTerminal: Bool {
        transport == .terminal || agent == "shell" || adopted
    }

    public var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? agentDisplayName : trimmed
    }

    public var hashRoute: String {
        FastPathRouteBuilder.sessionHash(sessionID: sessionID, hostID: hostID)
    }

    /// Structured sessions open in `NativeChatView`; raw PTY terminals open in
    /// `NativeTerminalView` (via `nativeTerminalTarget`) or hand off to `WKWebView`.
    public var nativeChatTarget: FastPathTargetSelection? {
        guard !isTerminal else { return nil }
        return .codingSession(
            sessionID: sessionID,
            hostID: hostID,
            title: displayTitle,
            agentDisplayName: agentDisplayName,
            cwd: cwd.isEmpty ? nil : cwd,
            isLive: isLive,
            skipPermissionsEnabled: skipPermissionsEnabled
        )
    }

    /// Native 120 Hz CoreText PTY target when `isTerminal` is true (PA-394).
    public var nativeTerminalTarget: FastPathTargetSelection? {
        guard isTerminal else { return nil }
        return .terminalSession(
            sessionID: sessionID,
            hostID: hostID,
            title: displayTitle,
            agentDisplayName: agentDisplayName,
            cwd: cwd.isEmpty ? nil : cwd,
            isLive: isLive,
            adopted: adopted,
            skipPermissionsEnabled: skipPermissionsEnabled
        )
    }

    public var diffViewerRequest: DiffViewerOpenRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        let safeHost = hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        return DiffViewerOpenRequest(
            sessionId: sessionID,
            hostId: safeHost,
            kind: .session,
            initialTab: .diff,
            transport: isTerminal ? .terminal : .structured
        )
    }
}

/// Pocket Agent chat row (`GET [/h/<hostId>]/api/planner/chats`).
public struct FleetPlannerChatItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let chatID: String
    public let hostID: String?
    public let hostLabel: String?
    public let workspaceID: String?
    public let workspaceName: String
    public let title: String?
    public let lastModelID: String?
    public let isBusy: Bool
    public let awaitingApproval: Bool
    public let pendingApprovalID: String?
    public let unread: Bool
    public var pinned: Bool
    public let skipToolApprovalsEnabled: Bool
    public let parentChatID: String?
    public let cronJobID: String?
    public let lastActivityAtMs: Int64
    public let hasPendingWakeTimer: Bool
    public let pendingSubagentsCount: Int

    public init(
        chatID: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        workspaceID: String? = nil,
        workspaceName: String,
        title: String? = nil,
        lastModelID: String? = nil,
        isBusy: Bool = false,
        awaitingApproval: Bool = false,
        pendingApprovalID: String? = nil,
        unread: Bool = false,
        pinned: Bool = false,
        skipToolApprovalsEnabled: Bool = false,
        parentChatID: String? = nil,
        cronJobID: String? = nil,
        lastActivityAtMs: Int64 = 0,
        hasPendingWakeTimer: Bool = false,
        pendingSubagentsCount: Int = 0
    ) {
        self.id = "\(hostID ?? "local"):planner:\(chatID)"
        self.chatID = chatID
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.workspaceID = workspaceID
        self.workspaceName = workspaceName
        self.title = title
        self.lastModelID = lastModelID
        self.isBusy = isBusy
        self.awaitingApproval = awaitingApproval
        self.pendingApprovalID = pendingApprovalID
        self.unread = unread
        self.pinned = pinned
        self.skipToolApprovalsEnabled = skipToolApprovalsEnabled
        self.parentChatID = parentChatID
        self.cronJobID = cronJobID
        self.lastActivityAtMs = lastActivityAtMs
        self.hasPendingWakeTimer = hasPendingWakeTimer
        self.pendingSubagentsCount = max(0, pendingSubagentsCount)
    }

    public var isWaitingOnBackgroundWork: Bool {
        hasPendingWakeTimer || pendingSubagentsCount > 0
    }

    public var displayTitle: String {
        if let trimmed = title?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
            return trimmed
        }
        return workspaceName.isEmpty ? "Untitled Pocket Chat" : workspaceName
    }

    public var hashRoute: String {
        FastPathRouteBuilder.plannerChatHash(chatID: chatID, hostID: hostID)
    }

    public var nativeChatTarget: FastPathTargetSelection {
        .plannerChat(
            chatID: chatID,
            hostID: hostID,
            title: displayTitle,
            workspaceName: workspaceName,
            skipToolApprovalsEnabled: skipToolApprovalsEnabled
        )
    }

    public var diffViewerRequest: DiffViewerOpenRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        let safeHost = hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        return DiffViewerOpenRequest(
            sessionId: chatID,
            hostId: safeHost,
            kind: .plannerChat,
            initialTab: .artifacts
        )
    }
}

/// Summary of one chat inside a project folder (`GET [/h/<hostId>]/api/projects`).
public struct FleetProjectChatRef: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let sessionID: String?
    public let conversationID: String?
    public let hostID: String?
    public let title: String
    public let agentDisplayName: String
    public let transport: FleetSessionTransport?
    public let isLive: Bool
    public let isBusy: Bool
    public let awaitingApproval: Bool
    public let unread: Bool
    public let pinned: Bool
    public let cwd: String
    public let updatedAtMs: Int64

    public init(
        id: String,
        sessionID: String? = nil,
        conversationID: String? = nil,
        hostID: String? = nil,
        title: String,
        agentDisplayName: String,
        transport: FleetSessionTransport? = nil,
        isLive: Bool = false,
        isBusy: Bool = false,
        awaitingApproval: Bool = false,
        unread: Bool = false,
        pinned: Bool = false,
        cwd: String,
        updatedAtMs: Int64 = 0
    ) {
        self.id = "\(hostID ?? "local"):projchat:\(id)"
        self.sessionID = sessionID
        self.conversationID = conversationID
        self.hostID = hostID
        self.title = title
        self.agentDisplayName = agentDisplayName
        self.transport = transport
        self.isLive = isLive
        self.isBusy = isBusy
        self.awaitingApproval = awaitingApproval
        self.unread = unread
        self.pinned = pinned
        self.cwd = cwd
        self.updatedAtMs = updatedAtMs
    }

    public var isTerminal: Bool {
        transport == .terminal
    }

    public var hashRoute: String {
        if let sessionID {
            return FastPathRouteBuilder.sessionHash(sessionID: sessionID, hostID: hostID)
        }
        if let conversationID {
            return FastPathRouteBuilder.conversationHash(conversationID: conversationID, hostID: hostID)
        }
        return FastPathRouteBuilder.composeHash(cwd: cwd, hostID: hostID)
    }

    public var nativeChatTarget: FastPathTargetSelection? {
        guard !isTerminal else { return nil }
        if let sessionID {
            return .codingSession(
                sessionID: sessionID,
                hostID: hostID,
                title: title,
                agentDisplayName: agentDisplayName,
                cwd: cwd,
                isLive: isLive
            )
        }
        if let conversationID {
            return .conversation(
                conversationID: conversationID,
                hostID: hostID,
                title: title,
                agentDisplayName: agentDisplayName,
                cwd: cwd
            )
        }
        return nil
    }

    /// Native 120 Hz CoreText PTY target for live/existing terminal sessions inside a project (PA-394).
    public var nativeTerminalTarget: FastPathTargetSelection? {
        guard isTerminal, let sessionID else { return nil }
        return .terminalSession(
            sessionID: sessionID,
            hostID: hostID,
            title: title,
            agentDisplayName: agentDisplayName,
            cwd: cwd.isEmpty ? nil : cwd,
            isLive: isLive,
            adopted: false,
            skipPermissionsEnabled: false
        )
    }
}

/// Project / workspace directory row (`GET [/h/<hostId>]/api/projects`).
public struct FleetProjectItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let cwd: String
    public let name: String
    public let workspaceLabel: String
    public let hostID: String?
    public let hostLabel: String?
    public let isGitRepo: Bool
    public let gitBranch: String?
    public let gitStatus: String?
    public let isWorkspace: Bool
    public let browserID: String?
    public let chats: [FleetProjectChatRef]
    public let worktrees: [FleetProjectItem]

    public init(
        cwd: String,
        name: String,
        workspaceLabel: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        isGitRepo: Bool = false,
        gitBranch: String? = nil,
        gitStatus: String? = nil,
        isWorkspace: Bool = true,
        browserID: String? = nil,
        chats: [FleetProjectChatRef] = [],
        worktrees: [FleetProjectItem] = []
    ) {
        self.id = "\(hostID ?? "local"):project:\(cwd)"
        self.cwd = cwd
        self.name = name
        self.workspaceLabel = workspaceLabel
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.isGitRepo = isGitRepo
        self.gitBranch = gitBranch
        self.gitStatus = gitStatus
        self.isWorkspace = isWorkspace
        self.browserID = browserID
        self.chats = chats
        self.worktrees = worktrees
    }

    public var liveChatCount: Int {
        chats.filter(\.isLive).count + worktrees.reduce(0) { $0 + $1.liveChatCount }
    }

    public var totalChatCount: Int {
        chats.count + worktrees.reduce(0) { $0 + $1.totalChatCount }
    }

    public var composeHashRoute: String {
        FastPathRouteBuilder.composeHash(cwd: cwd, hostID: hostID)
    }
}

/// Notes vault entry (`GET [/h/<hostId>]/api/notes/vaults`) for 1-tap handoff into pre-warmed `WKWebView`.
public struct FleetVaultItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let vaultID: String
    public let name: String
    public let hostID: String?
    public let hostLabel: String?
    public var pinned: Bool

    public init(
        vaultID: String,
        name: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        pinned: Bool = false
    ) {
        self.id = "\(hostID ?? "local"):vault:\(vaultID)"
        self.vaultID = vaultID
        self.name = name
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.pinned = pinned
    }

    public var hashRoute: String {
        FastPathRouteBuilder.notesVaultHash(vaultID: vaultID, hostID: hostID)
    }
}

/// Aggregated strictly in-memory snapshot returned by `NativeFleetClient`.
public struct NativeFleetSnapshot: Equatable, Sendable {
    public let hosts: [FleetHostItem]
    public let selectedHostID: String?
    public let pendingApprovals: [FleetPendingApprovalItem]
    public let sessions: [FleetSessionItem]
    public let shells: [FleetSessionItem]
    public let plannerChats: [FleetPlannerChatItem]
    public let projects: [FleetProjectItem]
    public let vaults: [FleetVaultItem]
    public let browsers: [NativeBrowserTreeEntry]
    public let partialWarnings: [String]

    public init(
        hosts: [FleetHostItem] = [],
        selectedHostID: String? = nil,
        pendingApprovals: [FleetPendingApprovalItem] = [],
        sessions: [FleetSessionItem] = [],
        shells: [FleetSessionItem] = [],
        plannerChats: [FleetPlannerChatItem] = [],
        projects: [FleetProjectItem] = [],
        vaults: [FleetVaultItem] = [],
        browsers: [NativeBrowserTreeEntry] = [],
        partialWarnings: [String] = []
    ) {
        self.hosts = hosts
        self.selectedHostID = selectedHostID
        self.pendingApprovals = pendingApprovals
        self.sessions = sessions
        self.shells = shells
        self.plannerChats = plannerChats
        self.projects = projects
        self.vaults = vaults
        self.browsers = browsers
        self.partialWarnings = partialWarnings
    }
}

// MARK: - Pure Request Builders (Origin-Scoped & Hub `/h/<hostId>/` Prefixed)

public enum NativeFleetPinKind: String, Codable, Equatable, Hashable, Sendable {
    case session
    case conversation
    case planner
    case vault
}

public enum NativeFleetRequestBuilder {
    public static func hubHostsRequest(
        baseURLString: String,
        cookieHeader: String
    ) -> URLRequest? {
        makeGet(baseURLString: baseURLString, path: "/api/hub/hosts", cookieHeader: cookieHeader)
    }

    public static func hubAgentsSummaryRequest(
        baseURLString: String,
        cookieHeader: String
    ) -> URLRequest? {
        makeGet(baseURLString: baseURLString, path: "/api/hub/agents/summary", cookieHeader: cookieHeader)
    }

    public static func projectsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/projects", cookieHeader: cookieHeader)
    }

    public static func sessionsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/sessions", cookieHeader: cookieHeader)
    }

    public static func plannerChatsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/planner/chats", cookieHeader: cookieHeader)
    }

    public static func vaultsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/notes/vaults", cookieHeader: cookieHeader)
    }

    public static func setPinRequest(
        baseURLString: String,
        hostID: String?,
        kind: NativeFleetPinKind,
        id: String,
        pinned: Bool,
        sessionID: String? = nil,
        conversationID: String? = nil,
        cookieHeader: String
    ) -> URLRequest? {
        struct Body: Encodable {
            let kind: String
            let id: String
            let pinned: Bool
            let sessionId: String?
            let conversationId: String?
        }
        guard !id.isEmpty else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/chats/pin",
            body: Body(
                kind: kind.rawValue,
                id: id,
                pinned: pinned,
                sessionId: sessionID,
                conversationId: conversationID
            ),
            cookieHeader: cookieHeader
        )
    }

    public static func stopSessionRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encodedID = AttentionInboxRequestBuilder.encodeSegment(sessionID)
        guard let url = URL(string: "\(normalized)\(prefix)/api/sessions/\(encodedID)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "DELETE"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    public static func reattachSessionRequest(
        baseURLString: String,
        hostID: String?,
        agent: String = "shell",
        cwd: String,
        cols: Int = 80,
        rows: Int = 24,
        adoptTargetID: String,
        cookieHeader: String
    ) -> URLRequest? {
        let trimmedTarget = adoptTargetID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTarget.isEmpty else { return nil }
        struct Body: Encodable {
            let agent: String
            let cwd: String
            let cols: Int
            let rows: Int
            let transport: String
            let adoptTargetId: String
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let resolvedAgent = agent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "shell" : agent
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/sessions",
            body: Body(
                agent: resolvedAgent,
                cwd: cwd,
                cols: max(2, cols),
                rows: max(2, rows),
                transport: "terminal",
                adoptTargetId: trimmedTarget
            ),
            cookieHeader: cookieHeader
        )
    }

    public static func listAdoptableRequest(
        baseURLString: String,
        hostID: String?,
        all: Bool = true,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let query = all ? "?all=1" : ""
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/adoptable\(query)",
            cookieHeader: cookieHeader
        )
    }

    public static func createAdoptableSessionRequest(
        baseURLString: String,
        hostID: String?,
        name: String,
        cwd: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else { return nil }
        struct Body: Encodable {
            let name: String
            let cwd: String?
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let trimmedCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/adoptable",
            body: Body(name: trimmedName, cwd: (trimmedCwd?.isEmpty == false) ? trimmedCwd : nil),
            cookieHeader: cookieHeader
        )
    }

    public static func interruptPlannerChatRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encodedID = AttentionInboxRequestBuilder.encodeSegment(chatID)
        struct EmptyBody: Encodable {}
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats/\(encodedID)/interrupt",
            body: EmptyBody(),
            cookieHeader: cookieHeader
        )
    }

    public static func markChatReadRequest(
        baseURLString: String,
        hostID: String?,
        kind: String,
        id: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard kind == "session" || kind == "planner", !id.isEmpty else { return nil }
        struct Body: Encodable {
            let kind: String
            let id: String
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/chats/read",
            body: Body(kind: kind, id: id),
            cookieHeader: cookieHeader
        )
    }

    private static func makeGet(
        baseURLString: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    private static func makeJSONPost<T: Encodable>(
        baseURLString: String,
        path: String,
        body: T,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)"),
              let encoded = try? JSONEncoder().encode(body) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }
}

// MARK: - Service Protocol & Authenticated Client

public protocol NativeFleetService: Sendable {
    func fetchHomeSnapshot(
        profile: ServerProfile,
        selectedHostID: String?
    ) async throws -> NativeFleetSnapshot

    func setPinned(
        profile: ServerProfile,
        hostID: String?,
        kind: NativeFleetPinKind,
        id: String,
        pinned: Bool,
        sessionID: String?,
        conversationID: String?
    ) async throws -> Bool

    func stopSession(
        profile: ServerProfile,
        hostID: String?,
        sessionID: String
    ) async throws

    func reattachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetID: String
    ) async throws -> FleetReattachSessionResult

    func recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        sessionName: String,
        cwd: String
    ) async throws -> FleetReattachSessionResult

    func resolvePendingApproval(
        profile: ServerProfile,
        item: FleetPendingApprovalItem,
        allow: Bool
    ) async -> AttentionApprovalActionOutcome
}

// MARK: - Wire DTOs (Verified Against packages/protocol/src/)

private struct FleetHubHostsResponseDTO: Decodable {
    struct StatusDTO: Decodable {
        let online: Bool
        let version: String?
        let error: String?
    }
    struct EntryDTO: Decodable {
        let id: String
        let label: String
        let baseUrl: String?
        let enabled: Bool?
        let isDefault: Bool?
        let status: StatusDTO?
    }
    let hosts: [EntryDTO]
}

private struct FleetHubAgentsSummaryResponseDTO: Decodable {
    struct SummaryDTO: Decodable {
        let running: Int?
        let needYou: Int?
        let unread: Int?
        let queued: Int?
    }
    struct HostDTO: Decodable {
        let hostId: String
        let label: String
        let online: Bool
        let status: String?
        let summary: SummaryDTO?
    }
    let hosts: [HostDTO]
}

private struct FleetProjectsResponseDTO: Decodable {
    struct ChatDTO: Decodable {
        let id: String
        let sessionId: String?
        let conversationId: String?
        let title: String?
        let agent: String?
        let agentDisplayName: String?
        let transport: String?
        let status: String?
        let live: Bool?
        let updatedAt: Int64?
        let busySince: Int64?
        let awaitingApproval: Bool?
        let unread: Bool?
        let pinned: Bool?
    }

    struct ShellDTO: Decodable {
        let id: String
        let sessionId: String?
        let conversationId: String?
        let title: String?
        let agent: String?
        let agentDisplayName: String?
        let transport: String?
        let status: String?
        let live: Bool?
        let updatedAt: Int64?
        let busySince: Int64?
        let awaitingApproval: Bool?
        let unread: Bool?
        let pinned: Bool?
        let cwd: String?
        let cwdLabel: String?
        let adopted: Bool?
        let adoptTargetId: String?
        let adoptSessionName: String?
        let resuming: Bool?
    }

    struct ProjectDTO: Decodable {
        let cwd: String
        let name: String
        let workspaceLabel: String?
        let isGitRepo: Bool?
        let gitBranch: String?
        let gitStatus: String?
        let hidden: Bool?
        let isWorkspace: Bool?
        let browserId: String?
        let chats: [ChatDTO]?
        let worktrees: [ProjectDTO]?
    }

    struct BrowserTreeEntryDTO: Decodable {
        let id: String
        let kind: String
        let label: String
        let state: String
        let pendingHelp: Int?
    }

    let projects: [ProjectDTO]
    let shells: [ShellDTO]?
    let browsers: [BrowserTreeEntryDTO]?
}

/// Splits Pocket Agent chats into regular chats (plus any explicitly pinned
/// scheduled chats) and unpinned scheduled-job chats (mirroring
/// `packages/protocol/src/agent-summary.ts`'s `isScheduledPlannerChat`).
public struct FleetPlannerChatPartition: Equatable, Sendable {
    public let regular: [FleetPlannerChatItem]
    public let scheduled: [FleetPlannerChatItem]

    public init(regular: [FleetPlannerChatItem], scheduled: [FleetPlannerChatItem]) {
        self.regular = regular
        self.scheduled = scheduled
    }

    public var scheduledBusyCount: Int {
        scheduled.filter { $0.isBusy || $0.isWaitingOnBackgroundWork }.count
    }

    public var scheduledApprovalCount: Int {
        scheduled.filter(\.awaitingApproval).count
    }
}

public extension FleetPlannerChatItem {
    /// Partitions `visible` chats using `all` as the parent-lookup table so
    /// filtering out a parent cron chat during search still keeps its descendant
    /// subagent chat classified as scheduled. Explicitly pinned chats stay in `regular`.
    static func partition(
        visible: [FleetPlannerChatItem],
        all: [FleetPlannerChatItem]
    ) -> FleetPlannerChatPartition {
        var byKey: [String: FleetPlannerChatItem] = [:]
        byKey.reserveCapacity(all.count)
        for item in all {
            byKey["\(item.hostID ?? "local"):\(item.chatID)"] = item
        }

        func isScheduled(_ chat: FleetPlannerChatItem) -> Bool {
            var current: FleetPlannerChatItem? = chat
            var seen: Set<String> = []
            while let cur = current {
                if let cron = cur.cronJobID, !cron.isEmpty {
                    return true
                }
                let key = "\(cur.hostID ?? "local"):\(cur.chatID)"
                guard seen.insert(key).inserted else { return false }
                guard let parentID = cur.parentChatID, !parentID.isEmpty else { return false }
                current = byKey["\(cur.hostID ?? "local"):\(parentID)"]
            }
            return false
        }

        var regular: [FleetPlannerChatItem] = []
        var scheduled: [FleetPlannerChatItem] = []
        for item in visible {
            if !item.pinned && isScheduled(item) {
                scheduled.append(item)
            } else {
                regular.append(item)
            }
        }
        return FleetPlannerChatPartition(regular: regular, scheduled: scheduled)
    }
}

/// Smart sidebar disclosure mode for `skipPermissionsEnabled` / `skipToolApprovalsEnabled`.
/// Avoids repeating "Auto-approve" on every row when global bypass is active while still
/// surfacing per-row overrides on gated hosts (and keeping the open-chat banner unchanged).
public enum FleetAutoApproveDisclosure: Equatable, Hashable, Sendable {
    case none
    case sectionHeader
    case perRow
}

/// Pure formatting helpers shared by iOS, iPadOS, and macOS Fast-Path home sidebars.
public enum FleetSessionRowFormatter {
    private static let shortMonths = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun",
        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]

    public static func autoApproveDisclosure(flags: [Bool]) -> FleetAutoApproveDisclosure {
        let enabledCount = flags.filter { $0 }.count
        if enabledCount == 0 { return .none }
        if enabledCount == flags.count { return .sectionHeader }
        return .perRow
    }

    private static func pathSegments(_ raw: String) -> [String] {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let normalized = trimmed.replacingOccurrences(of: "\\", with: "/")
        return normalized.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
    }

    /// Maps each raw path in `rawPaths` to its last path segment (e.g. `agents-remote-control`),
    /// disambiguating collisions between *distinct* normalized paths with `parent/name`.
    public static func shortWorkspaceLabels(for rawPaths: [String]) -> [String: String] {
        var canonicalByBase: [String: Set<String>] = [:]
        var parsed: [(raw: String, trimmed: String, segments: [String])] = []
        var seenRaw: Set<String> = []
        for raw in rawPaths where seenRaw.insert(raw).inserted {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            let segs = pathSegments(trimmed)
            parsed.append((raw: raw, trimmed: trimmed, segments: segs))
            if let base = segs.last {
                let canonical = segs.joined(separator: "/")
                canonicalByBase[base, default: []].insert(canonical)
            }
        }
        var result: [String: String] = [:]
        result.reserveCapacity(parsed.count)
        for entry in parsed {
            guard let base = entry.segments.last else {
                result[entry.raw] = entry.trimmed
                continue
            }
            if entry.segments.count >= 2, (canonicalByBase[base]?.count ?? 0) > 1 {
                result[entry.raw] = "\(entry.segments[entry.segments.count - 2])/\(base)"
            } else {
                result[entry.raw] = base
            }
        }
        return result
    }

    public static func shortWorkspaceName(_ raw: String) -> String {
        shortWorkspaceLabels(for: [raw])[raw] ?? ""
    }

    public static func shortAgentName(agent: String, displayName: String) -> String {
        switch agent.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "agy": return "Antigravity"
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "gemini": return "Gemini"
        case "opencode": return "OpenCode"
        case "shell": return "Shell"
        case "pi": return "Pi"
        case "copilot": return "Copilot"
        default: break
        }
        let trimmed = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return agent.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        for suffix in [" CLI", " Code"] {
            if trimmed.lowercased().hasSuffix(suffix.lowercased()) {
                let stripped = String(trimmed.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !stripped.isEmpty { return stripped }
            }
        }
        return trimmed
    }

    public static func sessionSubtitle(shortWorkspace: String, agent: String, displayName: String) -> String {
        let shortAgent = shortAgentName(agent: agent, displayName: displayName)
        let ws = shortWorkspace.trimmingCharacters(in: .whitespacesAndNewlines)
        if ws.isEmpty { return shortAgent }
        if shortAgent.isEmpty { return ws }
        return "\(ws) · \(shortAgent)"
    }

    public static func compactRelativeTime(
        fromMs: Int64,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        timeZone: TimeZone = .current
    ) -> String {
        guard fromMs > 0 else { return "" }
        let deltaMs = nowMs - fromMs
        if deltaMs < 60_000 { return "now" }
        if deltaMs < 3_600_000 { return "\(deltaMs / 60_000)m" }
        if deltaMs < 86_400_000 { return "\(deltaMs / 3_600_000)h" }
        if deltaMs < 7 * 86_400_000 { return "\(deltaMs / 86_400_000)d" }

        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let date = Date(timeIntervalSince1970: TimeInterval(fromMs) / 1000.0)
        let nowDate = Date(timeIntervalSince1970: TimeInterval(nowMs) / 1000.0)
        let comps = cal.dateComponents([.year, .month, .day], from: date)
        let nowYear = cal.component(.year, from: nowDate)
        let monthIdx = max(0, min(11, (comps.month ?? 1) - 1))
        let month = shortMonths[monthIdx]
        let day = comps.day ?? 1
        let year = comps.year ?? nowYear
        if year == nowYear || deltaMs < 180 * 86_400_000 {
            return "\(month) \(day)"
        }
        return "\(month) \(year)"
    }

    public static func sessionTooltip(for session: FleetSessionItem) -> String {
        var lines: [String] = [session.displayTitle]
        let fullPath = session.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? session.workspaceLabel.trimmingCharacters(in: .whitespacesAndNewlines)
            : session.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if !fullPath.isEmpty {
            lines.append(fullPath)
        }
        var details: [String] = []
        let agentName = session.agentDisplayName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !agentName.isEmpty { details.append(agentName) }
        if let model = session.model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty {
            details.append(model)
        }
        if session.skipPermissionsEnabled {
            details.append("Auto-approve")
        }
        if !details.isEmpty {
            lines.append(details.joined(separator: " · "))
        }
        return lines.joined(separator: "\n")
    }

    public static func hostMenuLabel(for host: FleetHostItem) -> String {
        var parts: [String] = []
        if host.isDefault { parts.append("Default") }
        if !host.online {
            parts.append("Offline")
        } else if host.runningCount > 0 {
            parts.append("\(host.runningCount) running")
        }
        if host.pendingApprovalsCount > 0 {
            parts.append("\(host.pendingApprovalsCount) pending")
        }
        return parts.isEmpty ? host.label : "\(host.label) · \(parts.joined(separator: " · "))"
    }
}

private struct FleetSessionsResponseDTO: Decodable {
    struct SessionDTO: Decodable {
        let id: String
        let title: String?
        let agent: String?
        let agentDisplayName: String?
        let cwd: String?
        let workspaceLabel: String?
        let status: String?
        let transport: String?
        let agentSessionId: String?
        let busy: Bool?
        let busySince: Int64?
        let createdAt: Int64?
        let startedAt: Int64?
        let lastActivityAt: Int64?
        let pendingApprovalsCount: Int?
        let pendingApprovalId: String?
        let unread: Bool?
        let skipPermissionsEnabled: Bool?
        let model: String?
        let adopted: Bool?
        let adoptTargetId: String?
        let adoptSessionName: String?
        let resuming: Bool?
    }
    let sessions: [SessionDTO]
}

private struct FleetPlannerChatsResponseDTO: Decodable {
    struct PendingWakeTimerDTO: Decodable {}

    struct ChatDTO: Decodable {
        let id: String
        let workspaceId: String?
        let workspaceName: String?
        let title: String?
        let lastModelId: String?
        let createdAt: Int64?
        let lastActivityAt: Int64?
        let skipToolApprovalsEnabled: Bool?
        let parentChatId: String?
        let cronJobId: String?
        let busy: Bool?
        let awaitingApproval: Bool?
        let pendingApprovalId: String?
        let unread: Bool?
        let pinned: Bool?
        let pendingWakeTimer: PendingWakeTimerDTO?
        let pendingSubagentsCount: Int?
    }
    let chats: [ChatDTO]
}

private struct FleetVaultsResponseDTO: Decodable {
    struct VaultDTO: Decodable {
        let id: String
        let name: String
        let pinned: Bool?
    }
    let vaults: [VaultDTO]
}

private struct FleetPinResponseDTO: Decodable {
    let ok: Bool
    let pinned: Bool
}

private struct FleetErrorEnvelopeDTO: Decodable {
    struct Body: Decodable {
        let code: String?
        let message: String?
    }
    let error: Body?
}

/// Origin-scoped, cookie-authenticated Home/Fleet client (`FreeDev` + `PaidRelease`,
/// Foundation-only for iOS 17+ & macOS 14+).
///
/// Enforces `OriginGuard`, `SameOriginRedirectDelegate` (via `HeadlessHTTPTransport`),
/// Hub `/h/<hostId>/` prefixing, and HTTP `401` -> `.unauthorized` handoff.
public final class NativeFleetClient: NativeFleetService, @unchecked Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider
    private let onDetectedServerKind: (@Sendable (UUID, ServerKind) -> Void)?

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider,
        onDetectedServerKind: (@Sendable (UUID, ServerKind) -> Void)? = nil
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.onDetectedServerKind = onDetectedServerKind
    }

    public func fetchHomeSnapshot(
        profile: ServerProfile,
        selectedHostID: String? = nil
    ) async throws -> NativeFleetSnapshot {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)

        var hosts: [FleetHostItem] = []
        var activeHostID: String? = nil
        var activeHostLabel: String? = nil
        var warnings: [String] = []
        var approvalScanHosts: [(hostID: String, label: String)] = []
        var effectiveKind = profile.kind
        var probedHubHosts: FleetHubHostsResponseDTO? = nil

        if effectiveKind == .unknown {
            guard let probeReq = NativeFleetRequestBuilder.hubHostsRequest(
                baseURLString: normalized,
                cookieHeader: cookieHeader
            ) else {
                throw NativeFleetError.notConfigured
            }
            let (probeData, probeHTTP): (Data, HTTPURLResponse)
            do {
                (probeData, probeHTTP) = try await transport.data(for: probeReq, originGuard: originGuard)
            } catch let err as HeadlessClientError {
                switch err {
                case .crossOriginRedirectRefused:
                    throw NativeFleetError.crossOriginRedirectRefused
                case .signedOut:
                    throw NativeFleetError.unauthorized
                default:
                    throw NativeFleetError.networkError(err.localizedDescription)
                }
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                throw NativeFleetError.networkError(error.localizedDescription)
            }

            if probeHTTP.statusCode == 401 {
                throw NativeFleetError.unauthorized
            } else if probeHTTP.statusCode == 404 {
                effectiveKind = .standalone
                onDetectedServerKind?(profile.id, .standalone)
            } else if (200...299).contains(probeHTTP.statusCode),
                      let decodedProbe = try? JSONDecoder().decode(FleetHubHostsResponseDTO.self, from: probeData) {
                effectiveKind = .hub
                probedHubHosts = decodedProbe
                onDetectedServerKind?(profile.id, .hub)
            }
        }

        if effectiveKind == .hub {
            let decodedHosts: FleetHubHostsResponseDTO
            if let probedHubHosts {
                decodedHosts = probedHubHosts
            } else {
                guard let hostsReq = NativeFleetRequestBuilder.hubHostsRequest(
                    baseURLString: normalized,
                    cookieHeader: cookieHeader
                ) else {
                    throw NativeFleetError.notConfigured
                }
                let (hostsData, hostsHTTP) = try await perform(hostsReq, originGuard: originGuard)
                do {
                    decodedHosts = try JSONDecoder().decode(FleetHubHostsResponseDTO.self, from: hostsData)
                } catch {
                    throw NativeFleetError.decodingError("Could not decode Hub hosts list (HTTP \(hostsHTTP.statusCode)).")
                }
            }

            // Best-effort fleet-wide summary for live running/approval counts per host.
            var countsByHostID: [String: (running: Int, needYou: Int)] = [:]
            if let summaryReq = NativeFleetRequestBuilder.hubAgentsSummaryRequest(
                baseURLString: normalized,
                cookieHeader: cookieHeader
            ),
               let (sumData, _) = try? await perform(summaryReq, originGuard: originGuard),
               let sumDTO = try? JSONDecoder().decode(FleetHubAgentsSummaryResponseDTO.self, from: sumData) {
                for entry in sumDTO.hosts {
                    let running = entry.summary?.running ?? 0
                    let needYou = entry.summary?.needYou ?? 0
                    countsByHostID[entry.hostId] = (running: running, needYou: needYou)
                    if entry.online && needYou > 0 {
                        approvalScanHosts.append((entry.hostId, entry.label))
                    }
                }
            }

            hosts = decodedHosts.hosts.map { entry in
                let counts = countsByHostID[entry.id]
                return FleetHostItem(
                    id: entry.id,
                    label: entry.label,
                    baseUrl: entry.baseUrl ?? "",
                    enabled: entry.enabled ?? true,
                    isDefault: entry.isDefault ?? false,
                    online: entry.status?.online ?? false,
                    version: entry.status?.version,
                    error: entry.status?.error,
                    runningCount: counts?.running ?? 0,
                    pendingApprovalsCount: counts?.needYou ?? 0
                )
            }

            let enabledHosts = hosts.filter(\.enabled)
            if let requested = selectedHostID,
               let match = enabledHosts.first(where: { $0.id == requested }) {
                activeHostID = match.id
                activeHostLabel = match.label
            } else if let defOnline = enabledHosts.first(where: { $0.isDefault && $0.online }) {
                activeHostID = defOnline.id
                activeHostLabel = defOnline.label
            } else if let firstOnline = enabledHosts.first(where: \.online) {
                activeHostID = firstOnline.id
                activeHostLabel = firstOnline.label
            } else if let defAny = enabledHosts.first(where: \.isDefault) ?? enabledHosts.first {
                activeHostID = defAny.id
                activeHostLabel = defAny.label
            }

            if activeHostID == nil {
                return NativeFleetSnapshot(
                    hosts: hosts,
                    selectedHostID: nil,
                    pendingApprovals: [],
                    sessions: [],
                    shells: [],
                    plannerChats: [],
                    projects: [],
                    vaults: [],
                    partialWarnings: []
                )
            }
        }

        let resolvedHostID = activeHostID
        let resolvedHostLabel = activeHostLabel

        // Fetch active host's projects, sessions, planner chats, and vaults concurrently.
        async let projectsResult = fetchOptionalProjects(
            baseURLString: normalized,
            hostID: resolvedHostID,
            cookieHeader: cookieHeader,
            originGuard: originGuard
        )
        async let sessionsResult = fetchOptionalSessions(
            baseURLString: normalized,
            hostID: resolvedHostID,
            cookieHeader: cookieHeader,
            originGuard: originGuard
        )
        async let chatsResult = fetchOptionalPlannerChats(
            baseURLString: normalized,
            hostID: resolvedHostID,
            cookieHeader: cookieHeader,
            originGuard: originGuard
        )
        async let vaultsResult = fetchOptionalVaults(
            baseURLString: normalized,
            hostID: resolvedHostID,
            cookieHeader: cookieHeader,
            originGuard: originGuard
        )

        let projectsOutcome = try await projectsResult
        let sessionsOutcome = try await sessionsResult
        let chatsOutcome = try await chatsResult
        let vaultsOutcome = try await vaultsResult

        if let w = projectsOutcome.warning { warnings.append(w) }
        if let w = sessionsOutcome.warning { warnings.append(w) }
        if let w = chatsOutcome.warning { warnings.append(w) }

        // If every primary endpoint failed with a non-401 error (e.g., host unreachable),
        // surface the error cleanly while still preserving any loaded Hub host list.
        if projectsOutcome.dto == nil && sessionsOutcome.dto == nil && chatsOutcome.dto == nil,
           let firstWarning = warnings.first,
           hosts.isEmpty {
            throw NativeFleetError.networkError(firstWarning)
        }

        // Extract pin flags from `/api/projects` to enrich `/api/sessions`.
        var pinnedSessionIDs: Set<String> = []
        var pinnedConversationIDs: Set<String> = []
        if let projDTO = projectsOutcome.dto {
            collectPinnedIDs(from: projDTO.projects, sessions: &pinnedSessionIDs, conversations: &pinnedConversationIDs)
            for shell in projDTO.shells ?? [] where shell.pinned == true {
                if let sid = shell.sessionId { pinnedSessionIDs.insert(sid) }
                if let cid = shell.conversationId { pinnedConversationIDs.insert(cid) }
            }
        }

        var codingSessions: [FleetSessionItem] = []
        var shellSessions: [FleetSessionItem] = []
        var pendingApprovals: [FleetPendingApprovalItem] = []

        if let sessDTO = sessionsOutcome.dto {
            for row in sessDTO.sessions {
                let transport = FleetSessionTransport(rawValue: row.transport ?? "") ?? .structured
                let status = row.status ?? "running"
                let isLive = status == "running" || status == "starting"
                let pendingCount = max(0, row.pendingApprovalsCount ?? 0)
                let isPinned = pinnedSessionIDs.contains(row.id)
                    || (row.agentSessionId.map { pinnedConversationIDs.contains($0) } ?? false)
                let updatedAt = row.lastActivityAt ?? row.startedAt ?? row.createdAt ?? 0
                let item = FleetSessionItem(
                    sessionID: row.id,
                    conversationID: row.agentSessionId,
                    hostID: resolvedHostID,
                    hostLabel: resolvedHostLabel,
                    title: row.title ?? row.agentDisplayName ?? row.agent ?? "Session",
                    agent: row.agent ?? "claude",
                    agentDisplayName: row.agentDisplayName ?? row.agent ?? "Agent",
                    cwd: row.cwd ?? "",
                    workspaceLabel: row.workspaceLabel ?? "",
                    transport: transport,
                    status: status,
                    isLive: isLive,
                    isBusy: row.busy ?? (row.busySince != nil),
                    awaitingApproval: pendingCount > 0,
                    pendingApprovalsCount: pendingCount,
                    pendingApprovalID: row.pendingApprovalId,
                    unread: row.unread ?? false,
                    pinned: isPinned,
                    skipPermissionsEnabled: row.skipPermissionsEnabled ?? false,
                    model: row.model,
                    adopted: row.adopted ?? false,
                    updatedAtMs: updatedAt,
                    adoptTargetID: row.adoptTargetId,
                    adoptSessionName: row.adoptSessionName,
                    isResuming: row.resuming ?? false
                )
                if item.isTerminal {
                    shellSessions.append(item)
                } else {
                    codingSessions.append(item)
                }
            }
        }

        // Include any finished/live shell rows from `/api/projects.shells` not already in `shellSessions`.
        if let shellsDTO = projectsOutcome.dto?.shells {
            let knownIDs = Set(shellSessions.map(\.sessionID))
            for row in shellsDTO {
                let sid = row.sessionId ?? row.id
                guard !knownIDs.contains(sid) else { continue }
                let status = row.status ?? ((row.live == true) ? "running" : "exited")
                shellSessions.append(FleetSessionItem(
                    sessionID: sid,
                    conversationID: row.conversationId,
                    hostID: resolvedHostID,
                    hostLabel: resolvedHostLabel,
                    title: row.title ?? row.agentDisplayName ?? "Shell",
                    agent: row.agent ?? "shell",
                    agentDisplayName: row.agentDisplayName ?? "Shell",
                    cwd: row.cwd ?? "",
                    workspaceLabel: row.cwdLabel ?? "",
                    transport: .terminal,
                    status: status,
                    isLive: row.live ?? false,
                    isBusy: row.busySince != nil,
                    awaitingApproval: row.awaitingApproval ?? false,
                    unread: row.unread ?? false,
                    pinned: row.pinned ?? false,
                    adopted: row.adopted ?? false,
                    updatedAtMs: row.updatedAt ?? 0,
                    adoptTargetID: row.adoptTargetId,
                    adoptSessionName: row.adoptSessionName,
                    isResuming: row.resuming ?? false
                ))
            }
        }

        // Collapse resumed/restarted rows sharing `agentSessionId` (or re-attached adopted
        // tmux panes sharing `adoptTargetId`), matching server `representativeSessions`.
        codingSessions = Self.deduplicateSessions(codingSessions)
        shellSessions = Self.deduplicateSessions(shellSessions)

        for item in codingSessions + shellSessions where item.pendingApprovalsCount > 0 {
            pendingApprovals.append(FleetPendingApprovalItem(
                approvalID: item.pendingApprovalID,
                sessionID: item.sessionID,
                hostID: resolvedHostID,
                hostLabel: resolvedHostLabel,
                agentKind: .coding,
                title: item.displayTitle,
                subtitle: item.agentDisplayName,
                route: item.hashRoute,
                pendingCount: item.pendingApprovalsCount
            ))
        }

        var plannerChats: [FleetPlannerChatItem] = []
        if let chatsDTO = chatsOutcome.dto {
            for row in chatsDTO.chats {
                let item = FleetPlannerChatItem(
                    chatID: row.id,
                    hostID: resolvedHostID,
                    hostLabel: resolvedHostLabel,
                    workspaceID: row.workspaceId,
                    workspaceName: row.workspaceName ?? "Pocket Agent",
                    title: row.title,
                    lastModelID: row.lastModelId,
                    isBusy: row.busy ?? false,
                    awaitingApproval: row.awaitingApproval ?? false,
                    pendingApprovalID: row.pendingApprovalId,
                    unread: row.unread ?? false,
                    pinned: row.pinned ?? false,
                    skipToolApprovalsEnabled: row.skipToolApprovalsEnabled ?? false,
                    parentChatID: row.parentChatId,
                    cronJobID: row.cronJobId,
                    lastActivityAtMs: row.lastActivityAt ?? row.createdAt ?? 0,
                    hasPendingWakeTimer: row.pendingWakeTimer != nil,
                    pendingSubagentsCount: row.pendingSubagentsCount ?? 0
                )
                plannerChats.append(item)

                if item.awaitingApproval {
                    pendingApprovals.append(FleetPendingApprovalItem(
                        approvalID: row.pendingApprovalId,
                        sessionID: row.id,
                        hostID: resolvedHostID,
                        hostLabel: resolvedHostLabel,
                        agentKind: .pocket,
                        title: item.displayTitle,
                        subtitle: item.workspaceName,
                        route: item.hashRoute,
                        pendingCount: 1
                    ))
                }
            }
        }

        // On Hub, also collect pending approvals from sibling online hosts that reported `needYou > 0`.
        if effectiveKind == .hub {
            let siblingApprovalHosts = approvalScanHosts.filter { $0.hostID != resolvedHostID }
            for sibling in siblingApprovalHosts {
                let siblingApprovals = await fetchPendingApprovalsForHost(
                    baseURLString: normalized,
                    hostID: sibling.hostID,
                    hostLabel: sibling.label,
                    cookieHeader: cookieHeader,
                    originGuard: originGuard
                )
                pendingApprovals.append(contentsOf: siblingApprovals)
            }
        }

        // Best-effort enrichment of Pocket Agent pending approvals from `/history`
        // (capped to 5 items) so `NativeHomeView` displays tool name + bounded
        // command/input preview and enforces the same "truncated => Allow disabled" rule.
        pendingApprovals = await enrichPendingApprovalsWithToolPreview(
            pendingApprovals,
            baseURLString: normalized,
            cookieHeader: cookieHeader,
            originGuard: originGuard
        )

        let mappedProjects = (projectsOutcome.dto?.projects ?? [])
            .filter { $0.hidden != true }
            .map { mapProject($0, hostID: resolvedHostID, hostLabel: resolvedHostLabel) }

        let mappedVaults = (vaultsOutcome.dto?.vaults ?? []).map { row in
            FleetVaultItem(
                vaultID: row.id,
                name: row.name,
                hostID: resolvedHostID,
                hostLabel: resolvedHostLabel,
                pinned: row.pinned ?? false
            )
        }

        let mappedBrowsers: [NativeBrowserTreeEntry] = (projectsOutcome.dto?.browsers ?? []).compactMap { row in
            guard NativeBrowserIDValidator.isValid(row.id),
                  let kind = NativeBrowserScopeKind(rawValue: row.kind),
                  let state = NativeBrowserState(rawValue: row.state) else {
                return nil
            }
            return NativeBrowserTreeEntry(
                id: row.id,
                kind: kind,
                label: row.label,
                state: state,
                pendingHelp: row.pendingHelp ?? 0,
                hostID: resolvedHostID,
                hostLabel: resolvedHostLabel
            )
        }

        return NativeFleetSnapshot(
            hosts: hosts,
            selectedHostID: resolvedHostID,
            pendingApprovals: pendingApprovals,
            sessions: Self.sortSessions(codingSessions),
            shells: Self.sortSessions(shellSessions),
            plannerChats: Self.sortPlannerChats(plannerChats),
            projects: mappedProjects,
            vaults: mappedVaults,
            browsers: mappedBrowsers,
            partialWarnings: warnings
        )
    }

    public func setPinned(
        profile: ServerProfile,
        hostID: String?,
        kind: NativeFleetPinKind,
        id: String,
        pinned: Bool,
        sessionID: String? = nil,
        conversationID: String? = nil
    ) async throws -> Bool {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeFleetRequestBuilder.setPinRequest(
            baseURLString: normalized,
            hostID: hostID,
            kind: kind,
            id: id,
            pinned: pinned,
            sessionID: sessionID,
            conversationID: conversationID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeFleetError.notConfigured
        }
        let (data, _) = try await perform(req, originGuard: originGuard)
        if let decoded = try? JSONDecoder().decode(FleetPinResponseDTO.self, from: data) {
            return decoded.pinned
        }
        return pinned
    }

    public func stopSession(
        profile: ServerProfile,
        hostID: String?,
        sessionID: String
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeFleetRequestBuilder.stopSessionRequest(
            baseURLString: normalized,
            hostID: hostID,
            sessionID: sessionID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeFleetError.notConfigured
        }
        _ = try await perform(req, originGuard: originGuard)
    }

    public func reattachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetID: String
    ) async throws -> FleetReattachSessionResult {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeFleetRequestBuilder.reattachSessionRequest(
            baseURLString: normalized,
            hostID: hostID,
            agent: agent,
            cwd: cwd,
            cols: cols,
            rows: rows,
            adoptTargetID: adoptTargetID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeFleetError.notConfigured
        }
        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: req, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            switch err {
            case .appLocked: throw NativeFleetError.appLocked
            case .signedOut: throw NativeFleetError.unauthorized
            case .crossOriginRedirectRefused: throw NativeFleetError.crossOriginRedirectRefused
            case .notConfigured, .invalidServerURL: throw NativeFleetError.notConfigured
            default: throw NativeFleetError.networkError(err.localizedDescription)
            }
        } catch {
            throw NativeFleetError.networkError(error.localizedDescription)
        }
        if http.statusCode == 401 { throw NativeFleetError.unauthorized }
        if !(200...299).contains(http.statusCode) {
            let parsed = AdoptedTmuxSessionHelper.parseAPIError(data: data)
            let msg = parsed.message ?? "HTTP \(http.statusCode)"
            if AdoptedTmuxSessionHelper.isMissingAdoptTargetError(statusCode: http.statusCode, code: parsed.code) {
                throw NativeFleetError.missingAdoptTarget(msg)
            }
            throw NativeFleetError.serverError(statusCode: http.statusCode, message: msg)
        }
        return try Self.decodeReattachResult(from: data)
    }

    public func recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        sessionName: String,
        cwd: String
    ) async throws -> FleetReattachSessionResult {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        let trimmedName = sessionName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else {
            throw NativeFleetError.serverError(statusCode: 400, message: "Missing tmux session name.")
        }

        func findTarget() async throws -> AdoptedTmuxTargetInfo? {
            guard let listReq = NativeFleetRequestBuilder.listAdoptableRequest(
                baseURLString: normalized,
                hostID: hostID,
                all: true,
                cookieHeader: cookieHeader
            ) else {
                throw NativeFleetError.notConfigured
            }
            let (data, _) = try await perform(listReq, originGuard: originGuard)
            struct ListDTO: Decodable { let targets: [AdoptedTmuxTargetInfo] }
            let list = try JSONDecoder().decode(ListDTO.self, from: data)
            return list.targets.first(where: { $0.sessionName == trimmedName })
        }

        var target = try await findTarget()
        if target == nil {
            guard let createReq = NativeFleetRequestBuilder.createAdoptableSessionRequest(
                baseURLString: normalized,
                hostID: hostID,
                name: trimmedName,
                cwd: cwd,
                cookieHeader: cookieHeader
            ) else {
                throw NativeFleetError.notConfigured
            }
            let (data, http): (Data, HTTPURLResponse)
            do {
                (data, http) = try await transport.data(for: createReq, originGuard: originGuard)
            } catch let err as HeadlessClientError {
                switch err {
                case .appLocked: throw NativeFleetError.appLocked
                case .signedOut: throw NativeFleetError.unauthorized
                case .crossOriginRedirectRefused: throw NativeFleetError.crossOriginRedirectRefused
                case .notConfigured, .invalidServerURL: throw NativeFleetError.notConfigured
                default: throw NativeFleetError.networkError(err.localizedDescription)
                }
            } catch {
                throw NativeFleetError.networkError(error.localizedDescription)
            }
            if http.statusCode == 401 { throw NativeFleetError.unauthorized }
            if http.statusCode == 409 {
                target = try await findTarget()
            } else if !(200...299).contains(http.statusCode) {
                let parsed = AdoptedTmuxSessionHelper.parseAPIError(data: data)
                throw NativeFleetError.serverError(statusCode: http.statusCode, message: parsed.message ?? "Could not recreate tmux session.")
            } else {
                target = try JSONDecoder().decode(AdoptedTmuxTargetInfo.self, from: data)
            }
        }
        guard let resolved = target else {
            throw NativeFleetError.missingAdoptTarget("Could not recreate tmux session \"\(trimmedName)\".")
        }
        return try await reattachAdoptedSession(
            profile: profile,
            hostID: hostID,
            agent: "shell",
            cwd: resolved.cwd,
            cols: resolved.cols,
            rows: resolved.rows,
            adoptTargetID: resolved.id
        )
    }

    private static func decodeReattachResult(from data: Data) throws -> FleetReattachSessionResult {
        struct CreatedDTO: Decodable {
            let id: String
            let title: String?
            let agent: String?
            let cwd: String?
            let status: String?
            let cols: Int?
            let rows: Int?
            let adopted: Bool?
            let adoptTargetId: String?
            let adoptSessionName: String?
            let skipPermissions: Bool?
            let skipPermissionsEnabled: Bool?
        }
        do {
            let dto = try JSONDecoder().decode(CreatedDTO.self, from: data)
            return FleetReattachSessionResult(
                id: dto.id,
                title: dto.title ?? "Shell",
                agent: dto.agent ?? "shell",
                cwd: dto.cwd ?? "",
                status: dto.status ?? "running",
                cols: dto.cols ?? 80,
                rows: dto.rows ?? 24,
                adopted: dto.adopted ?? true,
                adoptTargetID: dto.adoptTargetId,
                adoptSessionName: dto.adoptSessionName,
                skipPermissionsEnabled: dto.skipPermissionsEnabled ?? dto.skipPermissions ?? false
            )
        } catch {
            throw NativeFleetError.decodingError("Could not parse re-attached session response.")
        }
    }

    public func resolvePendingApproval(
        profile: ServerProfile,
        item: FleetPendingApprovalItem,
        allow: Bool
    ) async -> AttentionApprovalActionOutcome {
        guard let target = item.decisionTarget, let approvalID = item.approvalID else {
            return .requiresInApp(route: item.route)
        }
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized),
              let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            return .needsReauth
        }

        let path = target.endpointPath()
        guard let url = URL(string: "\(normalized)\(path)"),
              let body = try? JSONEncoder().encode(target.requestBody(allow: allow)) else {
            return .failed("Could not build approval request.")
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(
            target.expectsStreamingResponse ? "text/event-stream, application/json" : "application/json",
            forHTTPHeaderField: "Accept"
        )
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = body

        let statusCode: Int
        do {
            if target.expectsStreamingResponse {
                let http = try await transport.streamSSE(
                    for: req,
                    originGuard: originGuard,
                    maxBytes: 32 * 1024,
                    onLine: { _ in false }
                )
                statusCode = http.statusCode
            } else {
                let (_, http) = try await transport.data(for: req, originGuard: originGuard)
                statusCode = http.statusCode
            }
        } catch let error as HeadlessClientError {
            if error == .crossOriginRedirectRefused {
                return .failed("Refused unexpected cross-origin redirect.")
            }
            return .failed(error.localizedDescription)
        } catch {
            return .failed(error.localizedDescription)
        }

        switch statusCode {
        case 200...299:
            return .resolved(approvalID: approvalID, decision: allow ? .allow : .deny)
        case 401, 403:
            return .needsReauth
        case 404:
            return .alreadyResolved(approvalID: approvalID)
        case 409:
            return .requiresInApp(route: item.route)
        default:
            return .failed("Server returned HTTP \(statusCode).")
        }
    }

    // MARK: - Internal Helpers

    private func authenticatedContext(
        for profile: ServerProfile
    ) async throws -> (normalized: String, originGuard: OriginGuard, cookieHeader: String) {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeFleetError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw NativeFleetError.unauthorized
        }
        return (normalized, originGuard, cookieHeader)
    }

    private func perform(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: request, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            switch err {
            case .crossOriginRedirectRefused:
                throw NativeFleetError.crossOriginRedirectRefused
            case .signedOut:
                throw NativeFleetError.unauthorized
            default:
                throw NativeFleetError.networkError(err.localizedDescription)
            }
        } catch {
            throw NativeFleetError.networkError(error.localizedDescription)
        }

        if http.statusCode == 401 {
            throw NativeFleetError.unauthorized
        }
        guard (200...299).contains(http.statusCode) else {
            let envelope = try? JSONDecoder().decode(FleetErrorEnvelopeDTO.self, from: data)
            throw NativeFleetError.serverError(
                statusCode: http.statusCode,
                message: envelope?.error?.message ?? "Server returned HTTP \(http.statusCode)."
            )
        }
        return (data, http)
    }

    private func fetchOptionalProjects(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String,
        originGuard: OriginGuard
    ) async throws -> (dto: FleetProjectsResponseDTO?, warning: String?) {
        guard let req = NativeFleetRequestBuilder.projectsRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            return (nil, "Invalid projects URL.")
        }
        do {
            let (data, _) = try await perform(req, originGuard: originGuard)
            let decoded = try JSONDecoder().decode(FleetProjectsResponseDTO.self, from: data)
            return (decoded, nil)
        } catch let err as NativeFleetError where err == .unauthorized || err == .crossOriginRedirectRefused {
            throw err
        } catch {
            return (nil, "Projects unavailable: \(error.localizedDescription)")
        }
    }

    private func fetchOptionalSessions(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String,
        originGuard: OriginGuard
    ) async throws -> (dto: FleetSessionsResponseDTO?, warning: String?) {
        guard let req = NativeFleetRequestBuilder.sessionsRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            return (nil, "Invalid sessions URL.")
        }
        do {
            let (data, _) = try await perform(req, originGuard: originGuard)
            let decoded = try JSONDecoder().decode(FleetSessionsResponseDTO.self, from: data)
            return (decoded, nil)
        } catch let err as NativeFleetError where err == .unauthorized || err == .crossOriginRedirectRefused {
            throw err
        } catch {
            return (nil, "Sessions unavailable: \(error.localizedDescription)")
        }
    }

    private func fetchOptionalPlannerChats(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String,
        originGuard: OriginGuard
    ) async throws -> (dto: FleetPlannerChatsResponseDTO?, warning: String?) {
        guard let req = NativeFleetRequestBuilder.plannerChatsRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            return (nil, "Invalid Pocket Agents URL.")
        }
        do {
            let (data, _) = try await perform(req, originGuard: originGuard)
            let decoded = try JSONDecoder().decode(FleetPlannerChatsResponseDTO.self, from: data)
            return (decoded, nil)
        } catch let err as NativeFleetError where err == .unauthorized || err == .crossOriginRedirectRefused {
            throw err
        } catch {
            return (nil, "Pocket Agents unavailable: \(error.localizedDescription)")
        }
    }

    private func fetchOptionalVaults(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String,
        originGuard: OriginGuard
    ) async throws -> (dto: FleetVaultsResponseDTO?, warning: String?) {
        guard let req = NativeFleetRequestBuilder.vaultsRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            return (nil, nil)
        }
        do {
            let (data, _) = try await perform(req, originGuard: originGuard)
            let decoded = try JSONDecoder().decode(FleetVaultsResponseDTO.self, from: data)
            return (decoded, nil)
        } catch let err as NativeFleetError where err == .unauthorized || err == .crossOriginRedirectRefused {
            throw err
        } catch {
            // Notes vaults are optional on older or minimal backends; ignore non-auth errors.
            return (nil, nil)
        }
    }

    private func fetchPendingApprovalsForHost(
        baseURLString: String,
        hostID: String,
        hostLabel: String,
        cookieHeader: String,
        originGuard: OriginGuard
    ) async -> [FleetPendingApprovalItem] {
        var found: [FleetPendingApprovalItem] = []
        if let sessReq = NativeFleetRequestBuilder.sessionsRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ),
           let (data, _) = try? await perform(sessReq, originGuard: originGuard),
           let dto = try? JSONDecoder().decode(FleetSessionsResponseDTO.self, from: data) {
            let representatives = Self.deduplicateByRepresentative(
                dto.sessions,
                groupKey: { row in
                    Self.sessionGroupKey(
                        hostID: hostID,
                        conversationID: row.agentSessionId,
                        adopted: row.adopted ?? false,
                        adoptTargetID: row.adoptTargetId
                    )
                },
                isActive: { row in
                    Self.isActiveSessionStatus(row.status ?? "running", isResuming: row.resuming ?? false)
                },
                updatedAtMs: { row in
                    row.lastActivityAt ?? row.startedAt ?? row.createdAt ?? 0
                },
                tieBreakerID: { $0.id }
            )
            for row in representatives where (row.pendingApprovalsCount ?? 0) > 0 {
                found.append(FleetPendingApprovalItem(
                    approvalID: row.pendingApprovalId,
                    sessionID: row.id,
                    hostID: hostID,
                    hostLabel: hostLabel,
                    agentKind: .coding,
                    title: row.title ?? row.agentDisplayName ?? "Coding Session",
                    subtitle: row.agentDisplayName ?? row.agent ?? "Coding Agent",
                    route: FastPathRouteBuilder.sessionHash(sessionID: row.id, hostID: hostID),
                    pendingCount: row.pendingApprovalsCount ?? 1
                ))
            }
        }
        if let chatReq = NativeFleetRequestBuilder.plannerChatsRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ),
           let (data, _) = try? await perform(chatReq, originGuard: originGuard),
           let dto = try? JSONDecoder().decode(FleetPlannerChatsResponseDTO.self, from: data) {
            for row in dto.chats where row.awaitingApproval == true {
                let title = (row.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                    ? row.title!
                    : (row.workspaceName ?? "Pocket Agent")
                found.append(FleetPendingApprovalItem(
                    approvalID: row.pendingApprovalId,
                    sessionID: row.id,
                    hostID: hostID,
                    hostLabel: hostLabel,
                    agentKind: .pocket,
                    title: title,
                    subtitle: row.workspaceName ?? "Pocket Agent",
                    route: FastPathRouteBuilder.plannerChatHash(chatID: row.id, hostID: hostID),
                    pendingCount: 1
                ))
            }
        }
        return found
    }

    /// Best-effort enrichment of Pocket Agent pending approvals (capped to 5 items)
    /// via `GET [/h/<hostId>]/api/planner/chats/:id/history` so `NativeHomeView` can
    /// render the tool name and bounded command/input preview — and disable Allow
    /// whenever the input is truncated or has interactive questions.
    /// Maximum number of pending approvals enriched per Home refresh. Approvals beyond
    /// this budget keep `isPreviewLoaded == false`, which fail-closed disables inline
    /// Allow and offers Deny + Full View only.
    public static let maxInlineApprovalEnrichments = 5

    /// Best-effort enrichment of pending approvals (both coding sessions via
    /// `GET [/h/<hostId>]/api/sessions/:id/permissions` and Pocket Agent chats via
    /// `GET [/h/<hostId>]/api/planner/chats/:id/history`, capped to
    /// `maxInlineApprovalEnrichments` items per refresh). Any row that cannot be
    /// enriched or exceeds the budget keeps `isPreviewLoaded == false`, so inline
    /// Allow is strictly disabled and the user sees only Deny + Full View.
    private func enrichPendingApprovalsWithToolPreview(
        _ items: [FleetPendingApprovalItem],
        baseURLString: String,
        cookieHeader: String,
        originGuard: OriginGuard
    ) async -> [FleetPendingApprovalItem] {
        guard !items.isEmpty else { return items }
        var enriched = items
        var budget = Self.maxInlineApprovalEnrichments
        for idx in enriched.indices where budget > 0 {
            let item = enriched[idx]
            guard !item.isPreviewLoaded else { continue }
            budget -= 1

            let matched: NativeChatApprovalRequest?
            switch item.agentKind {
            case .coding:
                guard let permReq = NativeChatRequestBuilder.sessionPermissionsRequest(
                    baseURLString: baseURLString,
                    hostID: item.hostID,
                    sessionID: item.sessionID,
                    cookieHeader: cookieHeader
                ),
                      let (data, _) = try? await perform(permReq, originGuard: originGuard),
                      let permissions = try? NativeChatEventParser.parsePendingPermissionsResponse(data: data) else {
                    continue
                }
                if let approvalID = item.approvalID,
                   let exact = permissions.first(where: { $0.id == approvalID }) {
                    matched = exact
                } else {
                    matched = permissions.first(where: { !$0.hasQuestions }) ?? permissions.first
                }

            case .pocket:
                guard let histReq = NativeChatRequestBuilder.plannerHistoryRequest(
                    baseURLString: baseURLString,
                    hostID: item.hostID,
                    chatID: item.sessionID,
                    cookieHeader: cookieHeader
                ),
                      let (data, _) = try? await perform(histReq, originGuard: originGuard),
                      let events = try? NativeChatEventParser.parseHistoryResponse(data: data) else {
                    continue
                }
                if item.approvalID == nil,
                   let help = Self.findPendingBrowserHelp(in: events) {
                    enriched[idx] = FleetPendingApprovalItem(
                        approvalID: nil,
                        sessionID: item.sessionID,
                        hostID: item.hostID,
                        hostLabel: item.hostLabel,
                        agentKind: item.agentKind,
                        title: item.title,
                        subtitle: item.subtitle,
                        route: FastPathRouteBuilder.browserHash(browserID: help.browserID, hostID: item.hostID),
                        pendingCount: item.pendingCount,
                        browserID: help.browserID,
                        browserHelpID: help.id,
                        browserHelpReason: help.reason
                    )
                    continue
                }
                matched = Self.findPendingApproval(in: events, approvalID: item.approvalID)
            }

            guard let matched else { continue }
            enriched[idx] = FleetPendingApprovalItem(
                approvalID: item.approvalID ?? matched.id,
                sessionID: item.sessionID,
                hostID: item.hostID,
                hostLabel: item.hostLabel,
                agentKind: item.agentKind,
                title: item.title,
                subtitle: item.subtitle,
                route: item.route,
                pendingCount: item.pendingCount,
                toolName: matched.displayName ?? matched.toolName,
                inputPreview: matched.inputSummary,
                isPreviewLoaded: true,
                isInputTruncated: matched.isInputTruncated,
                inputTotalChars: matched.inputTotalChars,
                hasQuestions: matched.hasQuestions
            )
        }
        return enriched
    }

    private static func findPendingBrowserHelp(
        in events: [NativeChatEvent]
    ) -> (id: String, browserID: String, reason: String)? {
        var resolved: Set<String> = []
        var requests: [(id: String, browserID: String, reason: String)] = []
        for event in events {
            switch event {
            case .browserHelpRequest(let id, let browserID, let reason) where NativeBrowserIDValidator.isValid(browserID):
                requests.append((id, browserID, reason))
            case .browserHelpResolved(let id, _):
                resolved.insert(id)
            default:
                break
            }
        }
        return requests.last(where: { !resolved.contains($0.id) })
    }

    private static func findPendingApproval(
        in events: [NativeChatEvent],
        approvalID: String?
    ) -> NativeChatApprovalRequest? {
        var resolvedIDs: Set<String> = []
        var pending: [NativeChatApprovalRequest] = []
        for event in events {
            switch event {
            case .permissionRequest(let req):
                pending.append(req)
            case .permissionResolved(let id, _, _):
                resolvedIDs.insert(id)
            default:
                break
            }
        }
        let unresolved = pending.filter { !resolvedIDs.contains($0.id) }
        if let approvalID, let exact = unresolved.last(where: { $0.id == approvalID }) {
            return exact
        }
        return unresolved.last
    }

    private func collectPinnedIDs(
        from projects: [FleetProjectsResponseDTO.ProjectDTO],
        sessions: inout Set<String>,
        conversations: inout Set<String>
    ) {
        for proj in projects {
            for chat in proj.chats ?? [] where chat.pinned == true {
                if let sid = chat.sessionId { sessions.insert(sid) }
                if let cid = chat.conversationId { conversations.insert(cid) }
            }
            if let worktrees = proj.worktrees {
                collectPinnedIDs(from: worktrees, sessions: &sessions, conversations: &conversations)
            }
        }
    }

    private func mapProject(
        _ dto: FleetProjectsResponseDTO.ProjectDTO,
        hostID: String?,
        hostLabel: String?
    ) -> FleetProjectItem {
        let chats = (dto.chats ?? []).map { chat in
            FleetProjectChatRef(
                id: chat.id,
                sessionID: chat.sessionId,
                conversationID: chat.conversationId,
                hostID: hostID,
                title: chat.title ?? chat.agentDisplayName ?? "Chat",
                agentDisplayName: chat.agentDisplayName ?? chat.agent ?? "Agent",
                transport: chat.transport.flatMap(FleetSessionTransport.init(rawValue:)),
                isLive: chat.live ?? false,
                isBusy: chat.busySince != nil,
                awaitingApproval: chat.awaitingApproval ?? false,
                unread: chat.unread ?? false,
                pinned: chat.pinned ?? false,
                cwd: dto.cwd,
                updatedAtMs: chat.updatedAt ?? 0
            )
        }
        let worktrees = (dto.worktrees ?? [])
            .filter { $0.hidden != true }
            .map { mapProject($0, hostID: hostID, hostLabel: hostLabel) }
        return FleetProjectItem(
            cwd: dto.cwd,
            name: dto.name,
            workspaceLabel: dto.workspaceLabel ?? dto.name,
            hostID: hostID,
            hostLabel: hostLabel,
            isGitRepo: dto.isGitRepo ?? false,
            gitBranch: dto.gitBranch,
            gitStatus: dto.gitStatus,
            isWorkspace: dto.isWorkspace ?? true,
            browserID: dto.browserId.flatMap { NativeBrowserIDValidator.isValid($0) ? $0 : nil },
            chats: chats,
            worktrees: worktrees
        )
    }

    /// Terminal session statuses matching `apps/server/src/projects/index.ts`.
    public static let terminalSessionStatuses: Set<String> = [
        "exited",
        "killed",
        "error",
        "interrupted",
    ]

    public static func isActiveSessionStatus(_ status: String, isResuming: Bool) -> Bool {
        !terminalSessionStatuses.contains(status.lowercased()) || isResuming
    }

    /// Namespaced grouping key tying resumed/restarted rows back to the same underlying
    /// conversation (`agentSessionId`) or adopted tmux pane (`adoptTargetId`), scoped by
    /// `hostID` so distinct Hub hosts never collide.
    public static func sessionGroupKey(
        hostID: String?,
        conversationID: String?,
        adopted: Bool,
        adoptTargetID: String?
    ) -> String? {
        let scope = hostID ?? "local"
        if let conv = conversationID?.trimmingCharacters(in: .whitespacesAndNewlines), !conv.isEmpty {
            return "\(scope):agent:\(conv)"
        }
        if adopted,
           let adopt = adoptTargetID?.trimmingCharacters(in: .whitespacesAndNewlines),
           !adopt.isEmpty {
            return "\(scope):adopt:\(adopt)"
        }
        return nil
    }

    /// Collapses rows sharing a non-nil group key into a single representative (mirroring
    /// `apps/server/src/projects/index.ts`'s `representativeSessions`), preferring active
    /// or resuming rows over terminal rows, then the newest `updatedAtMs`, then a
    /// deterministic `tieBreakerID`. Ungrouped items pass through unchanged.
    public static func deduplicateByRepresentative<T>(
        _ items: [T],
        groupKey: (T) -> String?,
        isActive: (T) -> Bool,
        updatedAtMs: (T) -> Int64,
        tieBreakerID: (T) -> String,
        merge: (T, [T]) -> T = { winner, _ in winner }
    ) -> [T] {
        var singles: [T] = []
        var groups: [[T]] = []
        var groupIndexByKey: [String: Int] = [:]
        var slots: [(isGroup: Bool, index: Int)] = []
        slots.reserveCapacity(items.count)

        for item in items {
            guard let key = groupKey(item) else {
                slots.append((false, singles.count))
                singles.append(item)
                continue
            }
            if let existingIdx = groupIndexByKey[key] {
                groups[existingIdx].append(item)
            } else {
                let newIdx = groups.count
                groupIndexByKey[key] = newIdx
                groups.append([item])
                slots.append((true, newIdx))
            }
        }

        var result: [T] = []
        result.reserveCapacity(slots.count)
        for slot in slots {
            if !slot.isGroup {
                result.append(singles[slot.index])
                continue
            }
            let group = groups[slot.index]
            guard var best = group.first else { continue }
            var bestActive = isActive(best)
            var bestUpdated = updatedAtMs(best)
            var bestID = tieBreakerID(best)
            for candidate in group.dropFirst() {
                let candActive = isActive(candidate)
                let candUpdated = updatedAtMs(candidate)
                let candID = tieBreakerID(candidate)
                let isBetter: Bool
                if candActive != bestActive {
                    isBetter = candActive
                } else if candUpdated != bestUpdated {
                    isBetter = candUpdated > bestUpdated
                } else {
                    isBetter = candID > bestID
                }
                if isBetter {
                    best = candidate
                    bestActive = candActive
                    bestUpdated = candUpdated
                    bestID = candID
                }
            }
            result.append(merge(best, group))
        }
        return result
    }

    public static func deduplicateSessions(_ items: [FleetSessionItem]) -> [FleetSessionItem] {
        deduplicateByRepresentative(
            items,
            groupKey: { item in
                sessionGroupKey(
                    hostID: item.hostID,
                    conversationID: item.conversationID,
                    adopted: item.adopted,
                    adoptTargetID: item.adoptTargetID
                )
            },
            isActive: { item in
                isActiveSessionStatus(item.status, isResuming: item.isResuming)
            },
            updatedAtMs: { $0.updatedAtMs },
            tieBreakerID: { $0.sessionID },
            merge: { winner, group in
                guard !winner.pinned, group.contains(where: { $0.pinned }) else { return winner }
                var merged = winner
                merged.pinned = true
                return merged
            }
        )
    }

    public static func sortSessions(_ items: [FleetSessionItem]) -> [FleetSessionItem] {
        items.sorted { lhs, rhs in
            if lhs.pinned != rhs.pinned { return lhs.pinned }
            if lhs.awaitingApproval != rhs.awaitingApproval { return lhs.awaitingApproval }
            if lhs.isLive != rhs.isLive { return lhs.isLive }
            if lhs.isBusy != rhs.isBusy { return lhs.isBusy }
            return lhs.updatedAtMs > rhs.updatedAtMs
        }
    }

    public static func sortPlannerChats(_ items: [FleetPlannerChatItem]) -> [FleetPlannerChatItem] {
        items.sorted { lhs, rhs in
            if lhs.pinned != rhs.pinned { return lhs.pinned }
            if lhs.awaitingApproval != rhs.awaitingApproval { return lhs.awaitingApproval }
            if lhs.isBusy != rhs.isBusy { return lhs.isBusy }
            return lhs.lastActivityAtMs > rhs.lastActivityAtMs
        }
    }
}
