import Combine
import Foundation

// MARK: - Native Session & Chat Launcher Models (PA-393, Strictly In-Memory)

/// Top-level launch mode inside `NativeNewSessionSheet`.
public enum NativeSessionLaunchKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case codingSession
    case pocketAgent

    public var displayTitle: String {
        switch self {
        case .codingSession: return "Coding Session"
        case .pocketAgent: return "Pocket Agent"
        }
    }
}

/// Working-tree choice for a new coding session.
public enum NativeLaunchWorktreeMode: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case main
    case newWorktree

    public var displayTitle: String {
        switch self {
        case .main: return "Selected Workspace"
        case .newWorktree: return "New Git Worktree"
        }
    }
}

/// Branch strategy for `POST [/h/<hostId>]/api/projects/worktree`.
public enum NativeLaunchBranchMode: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case new
    case current

    public var displayTitle: String {
        switch self {
        case .new: return "New branch"
        case .current: return "From current branch tip"
        }
    }
}

public enum NativeSessionLauncherError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case unauthorized
    case crossOriginRedirectRefused
    case invalidPayload(String)
    case serverError(statusCode: Int, message: String)
    case networkError(String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent before starting a new session."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .unauthorized:
            return "Sign in required to start a session."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .invalidPayload(let message):
            return message
        case .serverError(let statusCode, let message):
            return message.isEmpty ? "Server returned HTTP \(statusCode)." : message
        case .networkError(let message):
            return message.isEmpty ? "Could not reach your PocketAgent server." : message
        case .decodingError(let message):
            return message.isEmpty ? "Unexpected server response format." : message
        }
    }
}

public struct NativeLaunchWorkspaceOption: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let path: String
    public let name: String
    public let isRoot: Bool
    public let isGitRepo: Bool
    public let gitBranch: String?
    public let isWorktree: Bool
    public let parentProjectName: String?

    public init(
        path: String,
        name: String,
        isRoot: Bool = true,
        isGitRepo: Bool = false,
        gitBranch: String? = nil,
        isWorktree: Bool = false,
        parentProjectName: String? = nil
    ) {
        self.id = path
        self.path = path
        self.name = name
        self.isRoot = isRoot
        self.isGitRepo = isGitRepo
        self.gitBranch = gitBranch
        self.isWorktree = isWorktree
        self.parentProjectName = parentProjectName
    }

    public var displayLabel: String {
        var base = name
        if isWorktree, let parent = parentProjectName, !parent.isEmpty {
            base = "\(parent) / \(name)"
        }
        if let gitBranch, !gitBranch.isEmpty {
            return "\(base) (\(gitBranch))"
        }
        return base
    }
}

public struct NativeLaunchModelOption: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let value: String
    public let displayName: String
    public let detail: String?

    public init(
        id: String? = nil,
        value: String,
        displayName: String,
        detail: String? = nil
    ) {
        self.id = id ?? value
        self.value = value
        self.displayName = displayName
        self.detail = detail
    }
}

public struct NativeLaunchAgentOption: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let displayName: String
    public let description: String
    public let available: Bool
    public let setupState: String?
    public let setupDetail: String?
    public let transports: [FleetSessionTransport]
    public let defaultTransport: FleetSessionTransport
    public let supportsSkipPermissions: Bool
    public let forcesSkipPermissions: Bool
    public let defaultModel: String?
    public let models: [NativeLaunchModelOption]
    public let providerDisclosure: String?
    public let approvalDisclosure: String?

    public init(
        id: String,
        displayName: String,
        description: String = "",
        available: Bool = true,
        setupState: String? = nil,
        setupDetail: String? = nil,
        transports: [FleetSessionTransport] = [.structured],
        defaultTransport: FleetSessionTransport = .structured,
        supportsSkipPermissions: Bool = false,
        forcesSkipPermissions: Bool = false,
        defaultModel: String? = nil,
        models: [NativeLaunchModelOption] = [],
        providerDisclosure: String? = nil,
        approvalDisclosure: String? = nil
    ) {
        self.id = id
        self.displayName = displayName
        self.description = description
        self.available = available
        self.setupState = setupState
        self.setupDetail = setupDetail
        self.transports = transports.isEmpty ? [defaultTransport] : transports
        self.defaultTransport = defaultTransport
        self.supportsSkipPermissions = supportsSkipPermissions
        self.forcesSkipPermissions = forcesSkipPermissions
        self.defaultModel = defaultModel
        self.models = models
        self.providerDisclosure = providerDisclosure
        self.approvalDisclosure = approvalDisclosure
    }

    public var isShell: Bool {
        id == "shell"
    }

    public var supportsTransportChoice: Bool {
        !isShell && transports.count > 1
    }
}

public struct NativeLaunchPocketAgentOption: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let path: String
    public let isDefault: Bool
    public let defaultModelID: String?
    public let identityPrompt: String?

    public init(
        id: String,
        name: String,
        path: String = "",
        isDefault: Bool = false,
        defaultModelID: String? = nil,
        identityPrompt: String? = nil
    ) {
        self.id = id
        self.name = name
        self.path = path
        self.isDefault = isDefault
        self.defaultModelID = defaultModelID
        self.identityPrompt = identityPrompt
    }
}

public struct NativeLaunchOptionsSnapshot: Equatable, Sendable {
    public let hosts: [FleetHostItem]
    public let selectedHostID: String?
    public let workspaces: [NativeLaunchWorkspaceOption]
    public let agents: [NativeLaunchAgentOption]
    public let pocketAgents: [NativeLaunchPocketAgentOption]
    public let pocketModels: [NativeLaunchModelOption]
    public let partialWarnings: [String]

    public init(
        hosts: [FleetHostItem] = [],
        selectedHostID: String? = nil,
        workspaces: [NativeLaunchWorkspaceOption] = [],
        agents: [NativeLaunchAgentOption] = [],
        pocketAgents: [NativeLaunchPocketAgentOption] = [],
        pocketModels: [NativeLaunchModelOption] = [],
        partialWarnings: [String] = []
    ) {
        self.hosts = hosts
        self.selectedHostID = selectedHostID
        self.workspaces = workspaces
        self.agents = agents
        self.pocketAgents = pocketAgents
        self.pocketModels = pocketModels
        self.partialWarnings = partialWarnings
    }
}

// MARK: - Validated Payloads & Approval Invariants

/// Input draft for creating a coding or terminal session (`POST [/h/<hostId>]/api/sessions`).
///
/// Security invariant: `skipPermissions` is **always `false` by default** and must only be
/// enabled by explicit opt-in with visible disclosure.
public struct NativeCodingSessionLaunchDraft: Equatable, Sendable {
    public var hostID: String?
    public var agent: String
    public var cwd: String
    public var transport: FleetSessionTransport
    public var model: String?
    public var title: String?
    public var skipPermissions: Bool
    public var cols: Int
    public var rows: Int
    public var worktreeMode: NativeLaunchWorktreeMode
    public var branchMode: NativeLaunchBranchMode
    public var branchName: String
    public var initialPrompt: String

    public init(
        hostID: String? = nil,
        agent: String = "",
        cwd: String = "",
        transport: FleetSessionTransport = .structured,
        model: String? = nil,
        title: String? = nil,
        skipPermissions: Bool = false,
        cols: Int = 80,
        rows: Int = 24,
        worktreeMode: NativeLaunchWorktreeMode = .main,
        branchMode: NativeLaunchBranchMode = .new,
        branchName: String = "",
        initialPrompt: String = ""
    ) {
        self.hostID = hostID
        self.agent = agent
        self.cwd = cwd
        self.transport = transport
        self.model = model
        self.title = title
        self.skipPermissions = skipPermissions
        self.cols = cols
        self.rows = rows
        self.worktreeMode = worktreeMode
        self.branchMode = branchMode
        self.branchName = branchName
        self.initialPrompt = initialPrompt
    }
}

/// Wire payload matching `CreateSessionRequest` in `packages/protocol/src/http.ts`.
public struct ValidatedCreateSessionPayload: Encodable, Equatable, Sendable {
    public let agent: String
    public let cwd: String
    public let cols: Int
    public let rows: Int
    public let title: String?
    public let transport: String
    public let skipPermissions: Bool
    public let model: String?

    public init(
        agent: String,
        cwd: String,
        cols: Int = 80,
        rows: Int = 24,
        title: String? = nil,
        transport: FleetSessionTransport,
        skipPermissions: Bool = false,
        model: String? = nil
    ) {
        self.agent = agent
        self.cwd = cwd
        self.cols = cols
        self.rows = rows
        self.title = title
        self.transport = transport.rawValue
        self.skipPermissions = skipPermissions
        self.model = model
    }
}

/// Input draft for creating a Pocket Agent chat (`POST [/h/<hostId>]/api/planner/chats`).
/// Never carries `skipPermissions` (server protocol forbids it).
public struct NativePocketChatLaunchDraft: Equatable, Sendable {
    public var hostID: String?
    public var workspaceID: String?
    public var modelID: String?
    public var title: String?
    public var initialPrompt: String

    public init(
        hostID: String? = nil,
        workspaceID: String? = nil,
        modelID: String? = nil,
        title: String? = nil,
        initialPrompt: String = ""
    ) {
        self.hostID = hostID
        self.workspaceID = workspaceID
        self.modelID = modelID
        self.title = title
        self.initialPrompt = initialPrompt
    }
}

/// Wire payload matching `CreatePlannerChatRequest` in `packages/protocol/src/planner.ts`.
public struct ValidatedCreatePlannerChatPayload: Encodable, Equatable, Sendable {
    public let workspaceId: String?
    public let title: String?
    public let modelId: String?

    public init(
        workspaceId: String? = nil,
        title: String? = nil,
        modelId: String? = nil
    ) {
        self.workspaceId = workspaceId
        self.title = title
        self.modelId = modelId
    }
}

/// Validated worktree creation payload (`POST [/h/<hostId>]/api/projects/worktree`).
public struct ValidatedCreateWorktreePayload: Encodable, Equatable, Sendable {
    public let cwd: String
    public let branchMode: String
    public let branchName: String?

    public init(cwd: String, branchMode: NativeLaunchBranchMode, branchName: String?) {
        self.cwd = cwd
        self.branchMode = branchMode.rawValue
        self.branchName = branchName
    }
}

/// Destination computed after creating a session or Pocket Agent chat.
public enum NativeSessionLaunchDestination: Equatable, Sendable {
    case nativeChat(target: FastPathTargetSelection, initialPrompt: String?)
    case nativeTerminal(target: FastPathTargetSelection)
    case webView(hashRoute: String, reason: WebViewHandoffReason)
}

/// Result returned after `POST /api/sessions` or `POST /api/planner/chats` succeeds.
public struct NativeSessionLaunchResult: Equatable, Sendable {
    public let kind: NativeSessionLaunchKind
    public let id: String
    public let hostID: String?
    public let title: String
    public let agentDisplayName: String
    public let cwd: String?
    public let transport: FleetSessionTransport?
    public let skipPermissionsEnabled: Bool
    public let adopted: Bool
    public let hashRoute: String
    public let initialPrompt: String?

    public init(
        kind: NativeSessionLaunchKind,
        id: String,
        hostID: String? = nil,
        title: String,
        agentDisplayName: String,
        cwd: String? = nil,
        transport: FleetSessionTransport? = nil,
        skipPermissionsEnabled: Bool = false,
        adopted: Bool = false,
        hashRoute: String,
        initialPrompt: String? = nil
    ) {
        self.kind = kind
        self.id = id
        self.hostID = hostID
        self.title = title
        self.agentDisplayName = agentDisplayName
        self.cwd = cwd
        self.transport = transport
        self.skipPermissionsEnabled = skipPermissionsEnabled
        self.adopted = adopted
        self.hashRoute = hashRoute
        self.initialPrompt = initialPrompt
    }

    public var isTerminal: Bool {
        kind == .codingSession && (transport == .terminal || adopted)
    }

    /// Resolves where the app should navigate immediately on creation:
    /// - Pocket Agent chat -> `NativeChatView` (`.plannerChat`)
    /// - Structured coding session -> `NativeChatView` (`.codingSession`)
    /// - Terminal / Shell session -> `NativeTerminalView` (`.terminalSession`, PA-394)
    ///   when `useNativeTerminal` is true, else pre-warmed `WKWebView` (`.terminal`).
    public func destination(useNativeTerminal: Bool) -> NativeSessionLaunchDestination {
        switch kind {
        case .pocketAgent:
            let target = FastPathTargetSelection.plannerChat(
                chatID: id,
                hostID: hostID,
                title: title,
                workspaceName: agentDisplayName,
                skipToolApprovalsEnabled: skipPermissionsEnabled
            )
            return .nativeChat(target: target, initialPrompt: initialPrompt)

        case .codingSession:
            if isTerminal {
                if useNativeTerminal {
                    let target = FastPathTargetSelection.terminalSession(
                        sessionID: id,
                        hostID: hostID,
                        title: title,
                        agentDisplayName: agentDisplayName,
                        cwd: cwd,
                        isLive: true,
                        adopted: adopted,
                        skipPermissionsEnabled: skipPermissionsEnabled
                    )
                    return .nativeTerminal(target: target)
                }
                return .webView(hashRoute: hashRoute, reason: .terminal)
            }
            let target = FastPathTargetSelection.codingSession(
                sessionID: id,
                hostID: hostID,
                title: title,
                agentDisplayName: agentDisplayName,
                cwd: cwd,
                isLive: true,
                skipPermissionsEnabled: skipPermissionsEnabled
            )
            return .nativeChat(target: target, initialPrompt: initialPrompt)
        }
    }
}

// MARK: - Pure Validation & Limits (Foundation-Only)

public enum NativeSessionLauncherLimits {
    public static let minCols = 20
    public static let maxCols = 400
    public static let minRows = 5
    public static let maxRows = 200
    public static let maxAgentLength = 64
    public static let maxCwdLength = 4096
    public static let maxModelLength = 200
    public static let maxTitleLength = 128
    public static let maxPlannerTitleLength = 200
    public static let maxBranchNameLength = 200
    public static let maxInitialPromptLength = 32_768
}

public enum NativeSessionLauncherValidator {
    public static let skipPermissionsDisclosureBanner =
        "Approvals are OFF by default. Enabling Skip Approvals runs every tool call immediately without asking you — only opt in for a throwaway workspace you fully trust."

    public static func forcesSkipPermissionsBanner(agentDisplayName: String) -> String {
        "\(agentDisplayName) has no interactive approval gate in this mode — tool calls execute unattended. This is a CLI limit, not a toggleable setting."
    }

    /// Validates a coding/terminal session draft and produces the exact wire body
    /// for `POST [/h/<hostId>]/api/sessions` plus an optional worktree payload and
    /// sanitized initial prompt (strictly `nil` for raw PTY terminals).
    public static func validateCodingSession(
        draft: NativeCodingSessionLaunchDraft,
        agentOption: NativeLaunchAgentOption? = nil
    ) throws -> (
        sessionPayload: ValidatedCreateSessionPayload,
        worktreePayload: ValidatedCreateWorktreePayload?,
        sanitizedInitialPrompt: String?
    ) {
        let agent = draft.agent.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !agent.isEmpty,
              agent.count <= NativeSessionLauncherLimits.maxAgentLength,
              agent.rangeOfCharacter(from: .controlCharacters) == nil,
              !agent.contains(" ") else {
            throw NativeSessionLauncherError.invalidPayload("Select a valid coding agent.")
        }

        if let agentOption, !agentOption.available {
            throw NativeSessionLauncherError.invalidPayload("\(agentOption.displayName) is not installed on this host.")
        }

        let cwd = draft.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cwd.isEmpty,
              cwd.count <= NativeSessionLauncherLimits.maxCwdLength,
              !cwd.contains("\u{0000}"),
              cwd.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw NativeSessionLauncherError.invalidPayload("Select a valid workspace directory.")
        }

        // Resolve transport strictly against agent capabilities (`shell` is always terminal).
        let effectiveTransport: FleetSessionTransport
        if agent == "shell" {
            effectiveTransport = .terminal
        } else if let agentOption, !agentOption.transports.contains(draft.transport) {
            effectiveTransport = agentOption.defaultTransport
        } else {
            effectiveTransport = draft.transport
        }

        // Approval invariant: `skipPermissions` is ALWAYS false by default and strictly
        // refused if the selected agent does not support opt-in skipPermissions.
        let effectiveSkipPermissions: Bool
        if draft.skipPermissions {
            if agent == "shell" {
                throw NativeSessionLauncherError.invalidPayload("Shell sessions do not support skip-approvals.")
            }
            if let agentOption, !agentOption.supportsSkipPermissions {
                throw NativeSessionLauncherError.invalidPayload("\(agentOption.displayName) does not support skip-approvals.")
            }
            effectiveSkipPermissions = true
        } else {
            effectiveSkipPermissions = false
        }

        // Validate optional git worktree creation.
        let worktreePayload: ValidatedCreateWorktreePayload?
        if draft.worktreeMode == .newWorktree {
            switch draft.branchMode {
            case .new:
                let branch = draft.branchName.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !branch.isEmpty,
                      branch.count <= NativeSessionLauncherLimits.maxBranchNameLength,
                      branch.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
                      branch.rangeOfCharacter(from: .controlCharacters) == nil,
                      !branch.hasPrefix("-"),
                      !branch.contains(".."),
                      !branch.contains("~"),
                      !branch.contains("^"),
                      !branch.contains(":"),
                      !branch.contains("\\") else {
                    throw NativeSessionLauncherError.invalidPayload("Enter a valid git branch name (e.g. feature/my-branch).")
                }
                worktreePayload = ValidatedCreateWorktreePayload(
                    cwd: cwd,
                    branchMode: .new,
                    branchName: branch
                )
            case .current:
                worktreePayload = ValidatedCreateWorktreePayload(
                    cwd: cwd,
                    branchMode: .current,
                    branchName: nil
                )
            }
        } else {
            worktreePayload = nil
        }

        let cleanModel = sanitizeOptionalField(draft.model, maxLength: NativeSessionLauncherLimits.maxModelLength)
        let effectiveModel = effectiveTransport == .structured ? cleanModel : nil
        let cleanTitle = sanitizeOptionalField(draft.title, maxLength: NativeSessionLauncherLimits.maxTitleLength)

        let rawPrompt = draft.initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if rawPrompt.count > NativeSessionLauncherLimits.maxInitialPromptLength {
            throw NativeSessionLauncherError.invalidPayload(
                "Initial prompt exceeds the \(NativeSessionLauncherLimits.maxInitialPromptLength)-character limit."
            )
        }
        // Raw PTY terminals never auto-inject commands on connect; initial prompt is
        // delivered only for structured coding sessions in `NativeChatView`.
        let sanitizedInitialPrompt: String? = (effectiveTransport == .structured && !rawPrompt.isEmpty)
            ? rawPrompt
            : nil

        let cols = min(max(draft.cols, NativeSessionLauncherLimits.minCols), NativeSessionLauncherLimits.maxCols)
        let rows = min(max(draft.rows, NativeSessionLauncherLimits.minRows), NativeSessionLauncherLimits.maxRows)

        let payload = ValidatedCreateSessionPayload(
            agent: agent,
            cwd: cwd,
            cols: cols,
            rows: rows,
            title: cleanTitle,
            transport: effectiveTransport,
            skipPermissions: effectiveSkipPermissions,
            model: effectiveModel
        )
        return (payload, worktreePayload, sanitizedInitialPrompt)
    }

    /// Validates a Pocket Agent chat draft and produces the exact wire body for
    /// `POST [/h/<hostId>]/api/planner/chats`.
    public static func validatePocketChat(
        draft: NativePocketChatLaunchDraft
    ) throws -> (
        chatPayload: ValidatedCreatePlannerChatPayload,
        sanitizedInitialPrompt: String?
    ) {
        let workspaceID = sanitizeOptionalField(draft.workspaceID, maxLength: 128)
        if let workspaceID, !NativeChromeValidator.isValidOpaqueID(workspaceID) {
            throw NativeSessionLauncherError.invalidPayload("Select a valid Pocket Agent workspace.")
        }
        let modelID = sanitizeOptionalField(draft.modelID, maxLength: NativeSessionLauncherLimits.maxModelLength)
        let title = sanitizeOptionalField(draft.title, maxLength: NativeSessionLauncherLimits.maxPlannerTitleLength)

        let rawPrompt = draft.initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if rawPrompt.count > NativeSessionLauncherLimits.maxInitialPromptLength {
            throw NativeSessionLauncherError.invalidPayload(
                "Initial prompt exceeds the \(NativeSessionLauncherLimits.maxInitialPromptLength)-character limit."
            )
        }
        let sanitizedInitialPrompt = rawPrompt.isEmpty ? nil : rawPrompt

        return (
            ValidatedCreatePlannerChatPayload(
                workspaceId: workspaceID,
                title: title,
                modelId: modelID
            ),
            sanitizedInitialPrompt
        )
    }

    private static func sanitizeOptionalField(_ value: String?, maxLength: Int) -> String? {
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let stripped = String(trimmed.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) })
        guard !stripped.isEmpty else { return nil }
        if stripped.count <= maxLength {
            return stripped
        }
        return String(stripped.prefix(maxLength))
    }
}

// MARK: - Pure Request Builders (Origin-Scoped & Hub `/h/<hostId>/` Prefixed)

public enum NativeSessionLauncherRequestBuilder {
    public static func workspacesRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/workspaces", cookieHeader: cookieHeader)
    }

    public static func capabilitiesRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/capabilities", cookieHeader: cookieHeader)
    }

    public static func agentsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/agents", cookieHeader: cookieHeader)
    }

    public static func plannerWorkspacesRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/planner/workspaces", cookieHeader: cookieHeader)
    }

    public static func plannerModelsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/planner/models", cookieHeader: cookieHeader)
    }

    public static func projectsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        NativeFleetRequestBuilder.projectsRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            cookieHeader: cookieHeader
        )
    }

    public static func createWorktreeRequest(
        baseURLString: String,
        hostID: String?,
        payload: ValidatedCreateWorktreePayload,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/projects/worktree",
            body: payload,
            cookieHeader: cookieHeader
        )
    }

    public static func createSessionRequest(
        baseURLString: String,
        hostID: String?,
        payload: ValidatedCreateSessionPayload,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/sessions",
            body: payload,
            cookieHeader: cookieHeader
        )
    }

    public static func createPlannerChatRequest(
        baseURLString: String,
        hostID: String?,
        payload: ValidatedCreatePlannerChatPayload,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/planner/chats",
            body: payload,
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
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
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
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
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

public protocol NativeSessionLauncherService: Sendable {
    func fetchLaunchOptions(
        profile: ServerProfile,
        hostID: String?,
        knownHosts: [FleetHostItem]
    ) async throws -> NativeLaunchOptionsSnapshot

    func launchCodingSession(
        profile: ServerProfile,
        draft: NativeCodingSessionLaunchDraft,
        agentOption: NativeLaunchAgentOption?
    ) async throws -> NativeSessionLaunchResult

    func launchPocketChat(
        profile: ServerProfile,
        draft: NativePocketChatLaunchDraft,
        workspaceNameFallback: String?
    ) async throws -> NativeSessionLaunchResult
}

// MARK: - Wire DTOs (Verified Against packages/protocol/src/)

private struct LauncherHubHostsDTO: Decodable {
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

private struct LauncherWorkspacesDTO: Decodable {
    struct EntryDTO: Decodable {
        let path: String
        let name: String
        let isRoot: Bool?
        let isGitRepo: Bool?
    }
    let workspaces: [EntryDTO]
}

private struct LauncherCapabilitiesDTO: Decodable {
    struct AgentDTO: Decodable {
        let id: String
        let displayName: String
        let available: Bool
        let setupState: String?
        let setupDetail: String?
        let transports: [String]?
        let structured: Bool?
    }
    struct ProjectDTO: Decodable {
        let path: String
        let name: String
        let label: String?
    }
    struct PocketAgentDTO: Decodable {
        let id: String
        let name: String
        let defaultModelId: String?
        let identityPrompt: String?
    }
    let agents: [AgentDTO]?
    let projects: [ProjectDTO]?
    let pocketAgents: [PocketAgentDTO]?
}

private struct LauncherAgentsDTO: Decodable {
    struct ModelDTO: Decodable {
        let value: String
        let displayName: String?
        let description: String?
    }
    struct AgentDTO: Decodable {
        let id: String
        let displayName: String
        let description: String?
        let available: Bool
        let transports: [String]?
        let defaultTransport: String?
        let supportsSkipPermissions: Bool?
        let forcesSkipPermissions: Bool?
        let defaultModel: String?
        let cachedModels: [ModelDTO]?
        let staticModels: [ModelDTO]?
        let providerDisclosure: String?
        let approvalDisclosure: String?
        let setupState: String?
        let setupDetail: String?
    }
    let agents: [AgentDTO]
}

private struct LauncherPlannerWorkspacesDTO: Decodable {
    struct WorkspaceDTO: Decodable {
        let id: String
        let name: String
        let path: String?
        let isDefault: Bool?
        let defaultModelId: String?
        let identityPrompt: String?
    }
    let workspaces: [WorkspaceDTO]
}

private struct LauncherPlannerModelsDTO: Decodable {
    struct ModelDTO: Decodable {
        let id: String
        let modelId: String?
        let label: String
        let capabilities: [String]?
    }
    let models: [ModelDTO]
}

private struct LauncherProjectsDTO: Decodable {
    struct ProjectDTO: Decodable {
        let cwd: String
        let name: String
        let isGitRepo: Bool?
        let gitBranch: String?
        let hidden: Bool?
        let worktrees: [ProjectDTO]?
    }
    let projects: [ProjectDTO]
}

private struct LauncherCreatedWorktreeDTO: Decodable {
    let cwd: String
    let branch: String?
}

private struct LauncherCreatedSessionDTO: Decodable {
    let id: String
    let title: String?
    let agent: String?
    let agentDisplayName: String?
    let cwd: String?
    let transport: String?
    let skipPermissionsEnabled: Bool?
    let adopted: Bool?
}

private struct LauncherCreatedPlannerChatDTO: Decodable {
    let id: String
    let workspaceId: String?
    let workspaceName: String?
    let title: String?
    let skipToolApprovalsEnabled: Bool?
}

private struct LauncherErrorEnvelopeDTO: Decodable {
    struct Body: Decodable {
        let code: String?
        let message: String?
    }
    let error: Body?
}

/// Origin-scoped, cookie-authenticated session & Pocket Agent launcher client
/// (`FreeDev` + `PaidRelease`, Foundation-only for iOS 17+ & macOS 14+).
public final class NativeSessionLauncherClient: NativeSessionLauncherService, @unchecked Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func fetchLaunchOptions(
        profile: ServerProfile,
        hostID: String? = nil,
        knownHosts: [FleetHostItem] = []
    ) async throws -> NativeLaunchOptionsSnapshot {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)

        var hosts = knownHosts
        var resolvedHostID: String? = nil
        var warnings: [String] = []

        if profile.kind == .hub {
            if hosts.isEmpty,
               let hostsReq = NativeFleetRequestBuilder.hubHostsRequest(
                   baseURLString: normalized,
                   cookieHeader: cookieHeader
               ) {
                let (hostsData, _) = try await perform(hostsReq, originGuard: originGuard)
                if let decoded = try? JSONDecoder().decode(LauncherHubHostsDTO.self, from: hostsData) {
                    hosts = decoded.hosts.map { entry in
                        FleetHostItem(
                            id: entry.id,
                            label: entry.label,
                            baseUrl: entry.baseUrl ?? "",
                            enabled: entry.enabled ?? true,
                            isDefault: entry.isDefault ?? false,
                            online: entry.status?.online ?? false,
                            version: entry.status?.version,
                            error: entry.status?.error
                        )
                    }
                }
            }

            let enabledHosts = hosts.filter(\.enabled)
            if let hostID, let match = enabledHosts.first(where: { $0.id == hostID }) {
                resolvedHostID = match.id
            } else if let defOnline = enabledHosts.first(where: { $0.isDefault && $0.online }) {
                resolvedHostID = defOnline.id
            } else if let firstOnline = enabledHosts.first(where: \.online) {
                resolvedHostID = firstOnline.id
            } else {
                resolvedHostID = (enabledHosts.first(where: \.isDefault) ?? enabledHosts.first)?.id
            }

            if resolvedHostID == nil {
                return NativeLaunchOptionsSnapshot(
                    hosts: hosts,
                    selectedHostID: nil,
                    workspaces: [],
                    agents: [],
                    pocketAgents: [],
                    pocketModels: [],
                    partialWarnings: ["No enabled hosts available on this Hub."]
                )
            }
        }

        async let workspacesTask = fetchOptional(
            NativeSessionLauncherRequestBuilder.workspacesRequest(
                baseURLString: normalized,
                hostID: resolvedHostID,
                cookieHeader: cookieHeader
            ),
            as: LauncherWorkspacesDTO.self,
            originGuard: originGuard
        )
        async let capabilitiesTask = fetchOptional(
            NativeSessionLauncherRequestBuilder.capabilitiesRequest(
                baseURLString: normalized,
                hostID: resolvedHostID,
                cookieHeader: cookieHeader
            ),
            as: LauncherCapabilitiesDTO.self,
            originGuard: originGuard
        )
        async let agentsTask = fetchOptional(
            NativeSessionLauncherRequestBuilder.agentsRequest(
                baseURLString: normalized,
                hostID: resolvedHostID,
                cookieHeader: cookieHeader
            ),
            as: LauncherAgentsDTO.self,
            originGuard: originGuard
        )
        async let plannerWorkspacesTask = fetchOptional(
            NativeSessionLauncherRequestBuilder.plannerWorkspacesRequest(
                baseURLString: normalized,
                hostID: resolvedHostID,
                cookieHeader: cookieHeader
            ),
            as: LauncherPlannerWorkspacesDTO.self,
            originGuard: originGuard
        )
        async let plannerModelsTask = fetchOptional(
            NativeSessionLauncherRequestBuilder.plannerModelsRequest(
                baseURLString: normalized,
                hostID: resolvedHostID,
                cookieHeader: cookieHeader
            ),
            as: LauncherPlannerModelsDTO.self,
            originGuard: originGuard
        )
        async let projectsTask = fetchOptional(
            NativeSessionLauncherRequestBuilder.projectsRequest(
                baseURLString: normalized,
                hostID: resolvedHostID,
                cookieHeader: cookieHeader
            ),
            as: LauncherProjectsDTO.self,
            originGuard: originGuard
        )

        let workspacesDTO = try await workspacesTask
        let capabilitiesDTO = try await capabilitiesTask
        let agentsDTO = try await agentsTask
        let plannerWorkspacesDTO = try await plannerWorkspacesTask
        let plannerModelsDTO = try await plannerModelsTask
        let projectsDTO = try await projectsTask

        if workspacesDTO == nil && capabilitiesDTO == nil && agentsDTO == nil && plannerWorkspacesDTO == nil {
            throw NativeSessionLauncherError.networkError("Could not load workspaces or agents from server.")
        }

        // Index git branches and existing worktrees from `/api/projects`.
        var branchByCwd: [String: String] = [:]
        var existingWorktrees: [NativeLaunchWorkspaceOption] = []
        if let projects = projectsDTO?.projects {
            for project in projects where project.hidden != true {
                if let branch = project.gitBranch, !branch.isEmpty {
                    branchByCwd[project.cwd] = branch
                }
                for wt in project.worktrees ?? [] where wt.hidden != true {
                    if let branch = wt.gitBranch, !branch.isEmpty {
                        branchByCwd[wt.cwd] = branch
                    }
                    existingWorktrees.append(NativeLaunchWorkspaceOption(
                        path: wt.cwd,
                        name: wt.name,
                        isRoot: false,
                        isGitRepo: wt.isGitRepo ?? true,
                        gitBranch: wt.gitBranch,
                        isWorktree: true,
                        parentProjectName: project.name
                    ))
                }
            }
        }

        var workspaces: [NativeLaunchWorkspaceOption] = []
        var seenPaths: Set<String> = []
        for entry in workspacesDTO?.workspaces ?? [] {
            guard seenPaths.insert(entry.path).inserted else { continue }
            workspaces.append(NativeLaunchWorkspaceOption(
                path: entry.path,
                name: entry.name,
                isRoot: entry.isRoot ?? true,
                isGitRepo: entry.isGitRepo ?? false,
                gitBranch: branchByCwd[entry.path],
                isWorktree: false,
                parentProjectName: nil
            ))
        }
        // Append folded git worktrees so operators can launch directly in an existing worktree.
        for wt in existingWorktrees where seenPaths.insert(wt.path).inserted {
            workspaces.append(wt)
        }
        // Fallback to capability projects if `/api/workspaces` was unavailable.
        if workspaces.isEmpty {
            for proj in capabilitiesDTO?.projects ?? [] where seenPaths.insert(proj.path).inserted {
                workspaces.append(NativeLaunchWorkspaceOption(
                    path: proj.path,
                    name: proj.name,
                    isRoot: true,
                    isGitRepo: false,
                    gitBranch: branchByCwd[proj.path]
                ))
            }
        }

        // Build agent list from `/api/agents` (rich metadata: models, skipPermissions, disclosures)
        // merged with `/api/capabilities` fallback when `/api/agents` is absent.
        let agents = Self.mergeAgents(agentsDTO: agentsDTO, capabilitiesDTO: capabilitiesDTO)
        if agents.isEmpty {
            warnings.append("No coding agents reported by this host.")
        }

        var pocketAgents: [NativeLaunchPocketAgentOption] = []
        if let plannerWS = plannerWorkspacesDTO?.workspaces, !plannerWS.isEmpty {
            pocketAgents = plannerWS.map { ws in
                NativeLaunchPocketAgentOption(
                    id: ws.id,
                    name: ws.name,
                    path: ws.path ?? "",
                    isDefault: ws.isDefault ?? false,
                    defaultModelID: ws.defaultModelId,
                    identityPrompt: ws.identityPrompt
                )
            }
        } else if let capPocket = capabilitiesDTO?.pocketAgents, !capPocket.isEmpty {
            pocketAgents = capPocket.enumerated().map { idx, ws in
                NativeLaunchPocketAgentOption(
                    id: ws.id,
                    name: ws.name,
                    isDefault: idx == 0,
                    defaultModelID: ws.defaultModelId,
                    identityPrompt: ws.identityPrompt
                )
            }
        }

        let pocketModels: [NativeLaunchModelOption] = (plannerModelsDTO?.models ?? [])
            .filter { model in
                guard let caps = model.capabilities, !caps.isEmpty else { return true }
                return caps.contains("chat")
            }
            .map { model in
                NativeLaunchModelOption(
                    id: model.id,
                    value: model.id,
                    displayName: model.label,
                    detail: model.modelId != model.label ? model.modelId : nil
                )
            }

        return NativeLaunchOptionsSnapshot(
            hosts: hosts,
            selectedHostID: resolvedHostID,
            workspaces: workspaces,
            agents: agents,
            pocketAgents: pocketAgents,
            pocketModels: pocketModels,
            partialWarnings: warnings
        )
    }

    public func launchCodingSession(
        profile: ServerProfile,
        draft: NativeCodingSessionLaunchDraft,
        agentOption: NativeLaunchAgentOption? = nil
    ) async throws -> NativeSessionLaunchResult {
        let validated = try NativeSessionLauncherValidator.validateCodingSession(
            draft: draft,
            agentOption: agentOption
        )
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        let hostID = profile.kind == .hub ? draft.hostID : nil

        var targetCwd = validated.sessionPayload.cwd
        if let wtPayload = validated.worktreePayload {
            guard let wtReq = NativeSessionLauncherRequestBuilder.createWorktreeRequest(
                baseURLString: normalized,
                hostID: hostID,
                payload: wtPayload,
                cookieHeader: cookieHeader
            ) else {
                throw NativeSessionLauncherError.notConfigured
            }
            let (wtData, _) = try await perform(wtReq, originGuard: originGuard)
            let createdWT: LauncherCreatedWorktreeDTO
            do {
                createdWT = try JSONDecoder().decode(LauncherCreatedWorktreeDTO.self, from: wtData)
            } catch {
                throw NativeSessionLauncherError.decodingError("Could not decode created worktree response.")
            }
            targetCwd = createdWT.cwd
        }

        let finalPayload = ValidatedCreateSessionPayload(
            agent: validated.sessionPayload.agent,
            cwd: targetCwd,
            cols: validated.sessionPayload.cols,
            rows: validated.sessionPayload.rows,
            title: validated.sessionPayload.title,
            transport: FleetSessionTransport(rawValue: validated.sessionPayload.transport) ?? .structured,
            skipPermissions: validated.sessionPayload.skipPermissions,
            model: validated.sessionPayload.model
        )

        guard let req = NativeSessionLauncherRequestBuilder.createSessionRequest(
            baseURLString: normalized,
            hostID: hostID,
            payload: finalPayload,
            cookieHeader: cookieHeader
        ) else {
            throw NativeSessionLauncherError.notConfigured
        }

        let (data, _) = try await perform(req, originGuard: originGuard)
        let created: LauncherCreatedSessionDTO
        do {
            created = try JSONDecoder().decode(LauncherCreatedSessionDTO.self, from: data)
        } catch {
            throw NativeSessionLauncherError.decodingError("Could not decode created session response.")
        }

        let resolvedTransport = FleetSessionTransport(rawValue: created.transport ?? "")
            ?? FleetSessionTransport(rawValue: finalPayload.transport)
            ?? .structured
        let displayAgent = created.agentDisplayName ?? agentOption?.displayName ?? created.agent ?? finalPayload.agent
        let resolvedTitle = (created.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? created.title!
            : displayAgent

        return NativeSessionLaunchResult(
            kind: .codingSession,
            id: created.id,
            hostID: hostID,
            title: resolvedTitle,
            agentDisplayName: displayAgent,
            cwd: created.cwd ?? targetCwd,
            transport: resolvedTransport,
            skipPermissionsEnabled: created.skipPermissionsEnabled ?? finalPayload.skipPermissions,
            adopted: created.adopted ?? false,
            hashRoute: FastPathRouteBuilder.sessionHash(sessionID: created.id, hostID: hostID),
            initialPrompt: resolvedTransport == .structured ? validated.sanitizedInitialPrompt : nil
        )
    }

    public func launchPocketChat(
        profile: ServerProfile,
        draft: NativePocketChatLaunchDraft,
        workspaceNameFallback: String? = nil
    ) async throws -> NativeSessionLaunchResult {
        let validated = try NativeSessionLauncherValidator.validatePocketChat(draft: draft)
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        let hostID = profile.kind == .hub ? draft.hostID : nil

        guard let req = NativeSessionLauncherRequestBuilder.createPlannerChatRequest(
            baseURLString: normalized,
            hostID: hostID,
            payload: validated.chatPayload,
            cookieHeader: cookieHeader
        ) else {
            throw NativeSessionLauncherError.notConfigured
        }

        let (data, _) = try await perform(req, originGuard: originGuard)
        let created: LauncherCreatedPlannerChatDTO
        do {
            created = try JSONDecoder().decode(LauncherCreatedPlannerChatDTO.self, from: data)
        } catch {
            throw NativeSessionLauncherError.decodingError("Could not decode created Pocket Agent chat response.")
        }

        let workspaceName = created.workspaceName ?? workspaceNameFallback ?? "Pocket Agent"
        let title = (created.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? created.title!
            : workspaceName

        return NativeSessionLaunchResult(
            kind: .pocketAgent,
            id: created.id,
            hostID: hostID,
            title: title,
            agentDisplayName: workspaceName,
            cwd: nil,
            transport: nil,
            skipPermissionsEnabled: created.skipToolApprovalsEnabled ?? false,
            adopted: false,
            hashRoute: FastPathRouteBuilder.plannerChatHash(chatID: created.id, hostID: hostID),
            initialPrompt: validated.sanitizedInitialPrompt
        )
    }

    // MARK: - Internal Helpers

    private static let canonicalAgentOrder: [String] = [
        "claude", "codex", "gemini", "agy", "opencode", "pi",
    ]

    private static func mergeAgents(
        agentsDTO: LauncherAgentsDTO?,
        capabilitiesDTO: LauncherCapabilitiesDTO?
    ) -> [NativeLaunchAgentOption] {
        var result: [NativeLaunchAgentOption] = []
        var seenIDs: Set<String> = []

        if let list = agentsDTO?.agents {
            for dto in list where seenIDs.insert(dto.id).inserted {
                let transports = (dto.transports ?? []).compactMap(FleetSessionTransport.init(rawValue:))
                let defTransport = dto.defaultTransport.flatMap(FleetSessionTransport.init(rawValue:))
                    ?? transports.first
                    ?? (dto.id == "shell" ? .terminal : .structured)
                let rawModels = (dto.staticModels?.isEmpty == false ? dto.staticModels : dto.cachedModels) ?? []
                let models = rawModels.map { m in
                    NativeLaunchModelOption(
                        value: m.value,
                        displayName: (m.displayName?.isEmpty == false) ? m.displayName! : m.value,
                        detail: m.description
                    )
                }
                result.append(NativeLaunchAgentOption(
                    id: dto.id,
                    displayName: dto.displayName,
                    description: dto.description ?? "",
                    available: dto.available,
                    setupState: dto.setupState,
                    setupDetail: dto.setupDetail,
                    transports: transports.isEmpty ? [defTransport] : transports,
                    defaultTransport: defTransport,
                    supportsSkipPermissions: dto.supportsSkipPermissions ?? false,
                    forcesSkipPermissions: dto.forcesSkipPermissions ?? false,
                    defaultModel: dto.defaultModel,
                    models: models,
                    providerDisclosure: dto.providerDisclosure,
                    approvalDisclosure: dto.approvalDisclosure
                ))
            }
        }

        if let capAgents = capabilitiesDTO?.agents {
            for dto in capAgents where seenIDs.insert(dto.id).inserted {
                let transports = (dto.transports ?? []).compactMap(FleetSessionTransport.init(rawValue:))
                let defTransport: FleetSessionTransport =
                    (dto.structured == true || transports.contains(.structured)) ? .structured : .terminal
                result.append(NativeLaunchAgentOption(
                    id: dto.id,
                    displayName: dto.displayName,
                    available: dto.available,
                    setupState: dto.setupState,
                    setupDetail: dto.setupDetail,
                    transports: transports.isEmpty ? [defTransport] : transports,
                    defaultTransport: defTransport,
                    supportsSkipPermissions: false,
                    forcesSkipPermissions: false
                ))
            }
        }

        // Ensure raw interactive Shell is always available as a terminal launch option
        // when capabilities was the only source returned.
        if !seenIDs.contains("shell") && !result.isEmpty {
            result.append(NativeLaunchAgentOption(
                id: "shell",
                displayName: "Shell",
                description: "Interactive PTY shell",
                available: true,
                transports: [.terminal],
                defaultTransport: .terminal,
                supportsSkipPermissions: false,
                forcesSkipPermissions: false
            ))
        }

        return result.sorted { lhs, rhs in
            if lhs.id == "shell" && rhs.id != "shell" { return false }
            if rhs.id == "shell" && lhs.id != "shell" { return true }
            if lhs.available != rhs.available { return lhs.available }
            let lhsIdx = canonicalAgentOrder.firstIndex(of: lhs.id) ?? Int.max
            let rhsIdx = canonicalAgentOrder.firstIndex(of: rhs.id) ?? Int.max
            if lhsIdx != rhsIdx { return lhsIdx < rhsIdx }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }
    }

    private func authenticatedContext(
        for profile: ServerProfile
    ) async throws -> (normalized: String, originGuard: OriginGuard, cookieHeader: String) {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeSessionLauncherError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw NativeSessionLauncherError.unauthorized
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
                throw NativeSessionLauncherError.crossOriginRedirectRefused
            case .signedOut:
                throw NativeSessionLauncherError.unauthorized
            default:
                throw NativeSessionLauncherError.networkError(err.localizedDescription)
            }
        } catch {
            throw NativeSessionLauncherError.networkError(error.localizedDescription)
        }

        if http.statusCode == 401 {
            throw NativeSessionLauncherError.unauthorized
        }
        guard (200...299).contains(http.statusCode) else {
            let envelope = try? JSONDecoder().decode(LauncherErrorEnvelopeDTO.self, from: data)
            throw NativeSessionLauncherError.serverError(
                statusCode: http.statusCode,
                message: envelope?.error?.message ?? "Server returned HTTP \(http.statusCode)."
            )
        }
        return (data, http)
    }

    private func fetchOptional<T: Decodable>(
        _ request: URLRequest?,
        as type: T.Type,
        originGuard: OriginGuard
    ) async throws -> T? {
        guard let request else { return nil }
        do {
            let (data, _) = try await perform(request, originGuard: originGuard)
            return try? JSONDecoder().decode(T.self, from: data)
        } catch let err as NativeSessionLauncherError
            where err == .unauthorized || err == .crossOriginRedirectRefused {
            throw err
        } catch {
            return nil
        }
    }
}

// MARK: - Strictly In-Memory Store Driving `NativeNewSessionSheet`

@MainActor
public final class NativeSessionLauncherStore: ObservableObject {
    @Published public var launchKind: NativeSessionLaunchKind = .codingSession
    @Published public private(set) var hosts: [FleetHostItem] = []
    @Published public var selectedHostID: String?
    @Published public private(set) var workspaces: [NativeLaunchWorkspaceOption] = []
    @Published public private(set) var agents: [NativeLaunchAgentOption] = []
    @Published public private(set) var pocketAgents: [NativeLaunchPocketAgentOption] = []
    @Published public private(set) var pocketModels: [NativeLaunchModelOption] = []

    // Coding session form fields (strictly memory-only; `skipPermissions` ALWAYS defaults OFF).
    @Published public var selectedAgentID: String = ""
    @Published public var selectedWorkspacePath: String = ""
    @Published public var selectedTransport: FleetSessionTransport = .structured
    @Published public var selectedModelValue: String = ""
    @Published public var sessionTitle: String = ""
    @Published public var skipPermissions: Bool = false
    @Published public var worktreeMode: NativeLaunchWorktreeMode = .main
    @Published public var branchMode: NativeLaunchBranchMode = .new
    @Published public var branchName: String = ""

    // Pocket Agent form fields.
    @Published public var selectedPocketAgentID: String = ""
    @Published public var selectedPocketModelID: String = ""
    @Published public var pocketChatTitle: String = ""

    // Optional initial prompt (delivered strictly in-memory for structured / Pocket Agent chats).
    @Published public var initialPrompt: String = ""

    @Published public private(set) var isLoading: Bool = false
    @Published public private(set) var isSubmitting: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var partialWarnings: [String] = []
    @Published public private(set) var requiresWebLogin: Bool = false
    @Published public private(set) var isLocked: Bool = false

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeSessionLauncherService
    private var stateGeneration: UInt64 = 0
    private var loadToken: UInt64 = 0

    public init(service: NativeSessionLauncherService) {
        self.service = service
    }

    public var selectedAgent: NativeLaunchAgentOption? {
        agents.first(where: { $0.id == selectedAgentID })
    }

    public var selectedWorkspace: NativeLaunchWorkspaceOption? {
        workspaces.first(where: { $0.path == selectedWorkspacePath })
    }

    public var selectedPocketAgent: NativeLaunchPocketAgentOption? {
        pocketAgents.first(where: { $0.id == selectedPocketAgentID })
    }

    public var supportsInitialPrompt: Bool {
        switch launchKind {
        case .pocketAgent:
            return true
        case .codingSession:
            return selectedTransport == .structured && selectedAgentID != "shell"
        }
    }

    public var canSubmit: Bool {
        guard !isLocked, !isLoading, !isSubmitting else { return false }
        switch launchKind {
        case .codingSession:
            guard let agent = selectedAgent, agent.available, !selectedWorkspacePath.isEmpty else {
                return false
            }
            if worktreeMode == .newWorktree && branchMode == .new {
                return !branchName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
            return true
        case .pocketAgent:
            return true
        }
    }

    // MARK: - Lifecycle & Privacy Wipes

    public func clearAll() {
        stateGeneration &+= 1
        loadToken &+= 1
        hosts = []
        selectedHostID = nil
        workspaces = []
        agents = []
        pocketAgents = []
        pocketModels = []
        selectedAgentID = ""
        selectedWorkspacePath = ""
        selectedTransport = .structured
        selectedModelValue = ""
        sessionTitle = ""
        skipPermissions = false
        worktreeMode = .main
        branchMode = .new
        branchName = ""
        selectedPocketAgentID = ""
        selectedPocketModelID = ""
        pocketChatTitle = ""
        initialPrompt = ""
        isLoading = false
        isSubmitting = false
        errorMessage = nil
        partialWarnings = []
        requiresWebLogin = false
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            clearAll()
            requiresWebLogin = true
        } else {
            requiresWebLogin = false
        }
    }

    public func handleServerSwitched() {
        clearAll()
    }

    public func handleServerDeleted() {
        clearAll()
    }

    // MARK: - Form Selection Helpers (Never Carry Over Skip Permissions)

    public func selectAgent(_ agentID: String) {
        selectedAgentID = agentID
        // Approval invariant: switching agent ALWAYS resets skipPermissions back to false.
        skipPermissions = false
        if let agent = agents.first(where: { $0.id == agentID }) {
            selectedTransport = agent.defaultTransport
            selectedModelValue = agent.defaultModel ?? ""
        }
    }

    public func selectWorkspace(_ path: String) {
        selectedWorkspacePath = path
        worktreeMode = .main
        branchMode = .new
        branchName = ""
    }

    public func selectPocketAgent(_ workspaceID: String) {
        selectedPocketAgentID = workspaceID
        if let ws = pocketAgents.first(where: { $0.id == workspaceID }) {
            selectedPocketModelID = ws.defaultModelID ?? ""
        }
    }

    /// Synthesizes a launchable workspace option for a valid subdirectory (such as a
    /// freshly created sessionless `.worktrees/<slug>` checkout) contained inside one of
    /// the host's registered workspace roots. Refuses traversal segments (`..`), NUL/control
    /// characters, and paths outside every configured root so we never silently redirect to
    /// a different repository.
    public static func synthesizeContainedWorktreeOption(
        for rawPath: String,
        in workspaces: [NativeLaunchWorkspaceOption]
    ) -> NativeLaunchWorkspaceOption? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= NativeSessionLauncherLimits.maxCwdLength,
              !trimmed.contains("\u{0000}"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil else {
            return nil
        }
        let segments = trimmed.split(separator: "/", omittingEmptySubsequences: false)
        guard !segments.contains("..") else { return nil }

        // Match longest containing workspace root to preserve exact parent repo metadata.
        let matchingParent = workspaces
            .sorted { $0.path.count > $1.path.count }
            .first { ws in
                let base = ws.path.hasSuffix("/") ? ws.path : "\(ws.path)/"
                return trimmed.hasPrefix(base) && trimmed.count > base.count
            }
        guard let parent = matchingParent else { return nil }

        let leaf = (trimmed as NSString).lastPathComponent
        let isWorktree = trimmed.contains("/.worktrees/")
        return NativeLaunchWorkspaceOption(
            path: trimmed,
            name: leaf.isEmpty ? trimmed : leaf,
            isRoot: false,
            isGitRepo: parent.isGitRepo || isWorktree,
            gitBranch: nil,
            isWorktree: isWorktree,
            parentProjectName: parent.name
        )
    }

    // MARK: - Load & Submit

    public func loadOptions(
        profile: ServerProfile?,
        initialKind: NativeSessionLaunchKind? = nil,
        hostID: String? = nil,
        prefillCwd: String? = nil,
        knownHosts: [FleetHostItem] = []
    ) async {
        guard AppLockPolicy.allowsSessionLauncherPresentation(isLocked: isLocked),
              AppLockPolicy.allowsSessionLauncherNetworkActivity(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            return
        }

        if let initialKind {
            launchKind = initialKind
        }
        // Always start every launch sheet with skipPermissions OFF.
        skipPermissions = false

        let capturedGen = stateGeneration
        loadToken &+= 1
        let myToken = loadToken
        isLoading = true
        errorMessage = nil
        requiresWebLogin = false

        do {
            let snapshot = try await service.fetchLaunchOptions(
                profile: profile,
                hostID: profile.kind == .hub ? (hostID ?? selectedHostID) : nil,
                knownHosts: knownHosts
            )
            guard !isLocked, stateGeneration == capturedGen, loadToken == myToken else { return }

            hosts = snapshot.hosts
            selectedHostID = snapshot.selectedHostID
            workspaces = snapshot.workspaces
            agents = snapshot.agents
            pocketAgents = snapshot.pocketAgents
            pocketModels = snapshot.pocketModels
            partialWarnings = snapshot.partialWarnings

            if let rawPrefill = prefillCwd?.trimmingCharacters(in: .whitespacesAndNewlines),
               !rawPrefill.isEmpty {
                if snapshot.workspaces.contains(where: { $0.path == rawPrefill }) {
                    selectWorkspace(rawPrefill)
                } else if let synthesized = Self.synthesizeContainedWorktreeOption(
                    for: rawPrefill,
                    in: snapshot.workspaces
                ) {
                    workspaces.append(synthesized)
                    selectWorkspace(synthesized.path)
                } else {
                    // Never silently launch into a different repository/tree when an explicit
                    // directory was requested (PA-401 Round 1 fix).
                    selectedWorkspacePath = ""
                    worktreeMode = .main
                    branchMode = .new
                    branchName = ""
                    errorMessage = "Directory \"\(rawPrefill)\" is not in this host's configured workspaces."
                }
            } else if !snapshot.workspaces.contains(where: { $0.path == selectedWorkspacePath }) {
                selectWorkspace(snapshot.workspaces.first?.path ?? "")
            }

            if !snapshot.agents.contains(where: { $0.id == selectedAgentID && $0.available }) {
                let preferred = snapshot.agents.first(where: { $0.available && !$0.isShell })
                    ?? snapshot.agents.first(where: \.available)
                    ?? snapshot.agents.first
                selectAgent(preferred?.id ?? "")
            } else {
                skipPermissions = false
            }

            if !snapshot.pocketAgents.contains(where: { $0.id == selectedPocketAgentID }) {
                let defaultPA = snapshot.pocketAgents.first(where: \.isDefault) ?? snapshot.pocketAgents.first
                selectPocketAgent(defaultPA?.id ?? "")
            }

            isLoading = false
        } catch let err as NativeSessionLauncherError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen, loadToken == myToken else { return }
            clearAll()
            requiresWebLogin = true
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == capturedGen, loadToken == myToken else { return }
            isLoading = false
            errorMessage = error.localizedDescription
        }
    }

    public func switchHost(to hostID: String, profile: ServerProfile?) async {
        guard !isLocked, AppLockPolicy.allowsSessionLauncherNetworkActivity(isLocked: isLocked) else { return }
        selectedHostID = hostID
        // Isolate host-scoped options immediately so a failed or slow fetch for the new
        // host can never expose or submit the previous host's workspace, agent, or model.
        workspaces = []
        agents = []
        pocketAgents = []
        pocketModels = []
        selectedAgentID = ""
        selectedWorkspacePath = ""
        selectedTransport = .structured
        selectedModelValue = ""
        selectedPocketAgentID = ""
        selectedPocketModelID = ""
        worktreeMode = .main
        branchMode = .new
        branchName = ""
        skipPermissions = false
        partialWarnings = []
        errorMessage = nil
        await loadOptions(profile: profile, hostID: hostID, knownHosts: hosts)
    }

    public func submit(profile: ServerProfile?) async -> NativeSessionLaunchResult? {
        guard !isLocked,
              AppLockPolicy.allowsSessionLauncherPresentation(isLocked: isLocked),
              AppLockPolicy.allowsSessionLauncherNetworkActivity(isLocked: isLocked),
              let profile else {
            return nil
        }
        guard !isSubmitting else { return nil }

        let capturedGen = stateGeneration
        isSubmitting = true
        errorMessage = nil

        do {
            let result: NativeSessionLaunchResult
            switch launchKind {
            case .codingSession:
                let draft = NativeCodingSessionLaunchDraft(
                    hostID: profile.kind == .hub ? selectedHostID : nil,
                    agent: selectedAgentID,
                    cwd: selectedWorkspacePath,
                    transport: selectedTransport,
                    model: selectedModelValue.isEmpty ? nil : selectedModelValue,
                    title: sessionTitle.isEmpty ? nil : sessionTitle,
                    skipPermissions: skipPermissions,
                    worktreeMode: (selectedWorkspace?.isGitRepo == true) ? worktreeMode : .main,
                    branchMode: branchMode,
                    branchName: branchName,
                    initialPrompt: initialPrompt
                )
                result = try await service.launchCodingSession(
                    profile: profile,
                    draft: draft,
                    agentOption: selectedAgent
                )

            case .pocketAgent:
                let draft = NativePocketChatLaunchDraft(
                    hostID: profile.kind == .hub ? selectedHostID : nil,
                    workspaceID: selectedPocketAgentID.isEmpty ? nil : selectedPocketAgentID,
                    modelID: selectedPocketModelID.isEmpty ? nil : selectedPocketModelID,
                    title: pocketChatTitle.isEmpty ? nil : pocketChatTitle,
                    initialPrompt: initialPrompt
                )
                result = try await service.launchPocketChat(
                    profile: profile,
                    draft: draft,
                    workspaceNameFallback: selectedPocketAgent?.name
                )
            }

            guard !isLocked, stateGeneration == capturedGen else { return nil }
            isSubmitting = false
            return result
        } catch let err as NativeSessionLauncherError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return nil }
            clearAll()
            requiresWebLogin = true
            errorMessage = err.errorDescription
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return nil }
            isSubmitting = false
            errorMessage = error.localizedDescription
            return nil
        }
    }
}
