import Foundation

// MARK: - Grouped Standing Disclosures (PA-431, mirrors TopbarDisclosureBadge.tsx)

/// Severity level for a standing disclosure notice in a session or chat header.
/// Sorted strictly `danger -> warn -> info` so the grouped header pill always
/// carries the highest-severity visual cue.
public enum NativeDisclosureVariant: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case danger
    case warn
    case info

    public var sortPriority: Int {
        switch self {
        case .danger: return 0
        case .warn: return 1
        case .info: return 2
        }
    }
}

/// Semantic icon kind for a standing disclosure item.
public enum NativeDisclosureIcon: String, Codable, Equatable, Hashable, Sendable {
    case shield
    case info
    case hub
    case search
    case globe
    case laptop

    public var sfSymbolName: String {
        switch self {
        case .shield: return "exclamationmark.shield.fill"
        case .info: return "info.circle.fill"
        case .hub: return "network"
        case .search: return "magnifyingglass"
        case .globe: return "globe"
        case .laptop: return "laptopcomputer"
        }
    }
}

/// One standing disclosure notice (e.g. Auto-approve, Edits auto-approved,
/// Provider notice, MCP attachments, Notes search, Gemini Live).
public struct NativeDisclosureItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let variant: NativeDisclosureVariant
    public let icon: NativeDisclosureIcon
    /// Short pill label (e.g. `"Auto-approve"`, `"Auto-approve · Auto"`, `"Edits auto-approved"`).
    public let label: String
    /// Full standing explanation shown in the expandable drawer and accessible tooltips.
    public let detail: String

    public init(
        id: String,
        variant: NativeDisclosureVariant,
        icon: NativeDisclosureIcon,
        label: String,
        detail: String
    ) {
        self.id = id
        self.variant = variant
        self.icon = icon
        self.label = label
        self.detail = detail
    }
}

/// Pre-computed presentation model for the grouped header `DisclosurePillButton`.
public struct NativeDisclosurePillSummary: Equatable, Sendable {
    public let primary: NativeDisclosureItem
    public let sortedItems: [NativeDisclosureItem]
    public let extraCount: Int
    public let totalCount: Int
    /// Primary label + optional ` +N` suffix for wide headers.
    public let wideTitle: String
    /// Compact count badge (`"1"`, `"2"`, ...) shown next to the icon on narrow panes.
    public let compactCountText: String
    /// Multi-line hover tooltip summarizing every active notice.
    public let hoverTooltip: String
    /// Single-line VoiceOver summary across every active notice.
    public let accessibilitySummary: String

    public init(sortedItems: [NativeDisclosureItem]) {
        precondition(!sortedItems.isEmpty, "NativeDisclosurePillSummary requires at least one item")
        self.primary = sortedItems[0]
        self.sortedItems = sortedItems
        self.extraCount = max(0, sortedItems.count - 1)
        self.totalCount = sortedItems.count
        self.wideTitle = extraCount > 0 ? "\(primary.label) +\(extraCount)" : primary.label
        self.compactCountText = "\(sortedItems.count)"
        self.hoverTooltip = sortedItems
            .map { "\($0.label) — \($0.detail)" }
            .joined(separator: "\n")
        self.accessibilitySummary = sortedItems
            .map { "\($0.label): \($0.detail)" }
            .joined(separator: " · ")
    }
}

/// Pure Foundation helper for sorting, formatting, and building standing disclosures
/// across macOS, iOS/iPadOS, and future native surfaces.
public enum NativeDisclosureBuilder {
    /// Modes known NOT to escalate tool auto-approval beyond the host's base policy
    /// (mirrors `SAFE_AGENT_MODES` in `packages/protocol/src/agent-events.ts`).
    public static let safeAgentModes: Set<String> = ["default", "plan", "dontask"]

    /// Clarifying note shown inside the agent mode picker when session-wide
    /// `skipPermissionsEnabled` is active (PA-314).
    public static let skipPermissionsModeNote =
        "Session-wide auto-approve is on — tool calls are bypassed regardless of mode."

    /// Standing PA-96 disclosure for Gemini Live when configured and available.
    public static let geminiLiveDisclosureText =
        "Live mode in this chat uses Gemini Live. While it is on, your voice, this conversation and tool results (such as files it reads and session output) are sent to Google. Gemini bills audio for as long as the mic is open."

    /// Standing PA-96 disclosure when the agent selects Gemini Live but the server lacks a usable model/key.
    public static let geminiLiveUnavailableText =
        "This agent is set to use Gemini Live for live mode, but no usable Gemini Live model and API key are configured on this server, so live mode is unavailable here. Assign a live model on a Gemini provider in Providers and Models."

    /// Fails closed: any non-empty mode outside `safeAgentModes` is treated as auto-approving.
    public static func isAutoApprovingAgentMode(_ mode: String?) -> Bool {
        guard let mode else { return false }
        let normalized = mode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return false }
        return !safeAgentModes.contains(normalized)
    }

    /// Stable sort by severity (`danger -> warn -> info`) preserving caller order
    /// within the same severity level.
    public static func sort(_ items: [NativeDisclosureItem]) -> [NativeDisclosureItem] {
        items.enumerated()
            .sorted { lhs, rhs in
                let lp = lhs.element.variant.sortPriority
                let rp = rhs.element.variant.sortPriority
                if lp != rp { return lp < rp }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
    }

    public static func pillSummary(for items: [NativeDisclosureItem]) -> NativeDisclosurePillSummary? {
        guard !items.isEmpty else { return nil }
        return NativeDisclosurePillSummary(sortedItems: sort(items))
    }

    /// Builds standing disclosures for a coding session, mirroring `AgentPane.tsx`.
    public static func buildCodingSessionDisclosures(
        session: NativeChatSessionMetadata?,
        currentModeID: String?,
        currentModeLabel: String?,
        fallbackSkipPermissions: Bool = false,
        fallbackAgentDisplayName: String? = nil
    ) -> [NativeDisclosureItem] {
        var items: [NativeDisclosureItem] = []

        let skipPermissions = session?.skipPermissionsEnabled ?? fallbackSkipPermissions
        let modeAutoApproves = isAutoApprovingAgentMode(currentModeID)
        let agentName = nonEmpty(session?.agentDisplayName) ?? nonEmpty(fallbackAgentDisplayName) ?? "The agent"

        if skipPermissions || modeAutoApproves {
            let detail: String
            if modeAutoApproves {
                switch currentModeID {
                case "auto":
                    detail = "Mode: Auto — \(agentName) auto-approves file edits and safe commands without asking. Any session-wide skip-permissions or host settings bypass also remains active."
                case "accept-edits", "acceptEdits":
                    detail = "Mode: Accept edits — \(agentName) auto-approves file edits in the workspace without asking. Any session-wide skip-permissions or host settings bypass also remains active."
                case "bypassPermissions":
                    detail = "Mode: Bypass permissions — \(agentName) bypasses all tool approval checks without asking."
                default:
                    let modeTitle = nonEmpty(currentModeLabel) ?? nonEmpty(currentModeID) ?? "Auto"
                    detail = "Mode: \(modeTitle) — this mode may auto-approve tool calls without asking."
                }
            } else {
                detail = "Approvals are bypassed for this session — tool calls run unattended."
            }
            let label: String
            if modeAutoApproves, let modeLabel = nonEmpty(currentModeLabel) ?? nonEmpty(currentModeID) {
                label = "Auto-approve · \(modeLabel)"
            } else {
                label = "Auto-approve"
            }
            items.append(NativeDisclosureItem(
                id: "auto-approve",
                variant: .danger,
                icon: .shield,
                label: label,
                detail: detail
            ))
        }

        if let approvalDisclosure = nonEmpty(session?.approvalDisclosure) {
            items.append(NativeDisclosureItem(
                id: "approval-disclosure",
                variant: .warn,
                icon: .info,
                label: "Edits auto-approved",
                detail: approvalDisclosure
            ))
        }

        if let providerDisclosure = nonEmpty(session?.providerDisclosure) {
            items.append(NativeDisclosureItem(
                id: "provider-disclosure",
                variant: .warn,
                icon: .info,
                label: "Notice",
                detail: providerDisclosure
            ))
        }

        if session?.fleetMcpAttached == true {
            items.append(NativeDisclosureItem(
                id: "fleet-mcp",
                variant: .warn,
                icon: .hub,
                label: "Fleet MCP",
                detail: "Fleet MCP is attached: this session’s agent can list the Hub’s hosts and start work on them. Approvals on those hosts still wait for a person there."
            ))
        }

        if session?.notesMcpAttached == true {
            items.append(NativeDisclosureItem(
                id: "notes-mcp",
                variant: .info,
                icon: .search,
                label: "Notes search",
                detail: "Notes search MCP is attached (read-only): this session can list vaults, search across all Notes vaults, and read notes via PocketAgent's /mcp. No MCP write tool is exposed; file edits still go through this agent's approval-gated tools."
            ))
        }

        if session?.browserMcpAttached == true {
            items.append(NativeDisclosureItem(
                id: "browser-mcp",
                variant: .warn,
                icon: .globe,
                label: "Browser MCP",
                detail: "Browser MCP is attached (loopback, session-scoped): this session can inspect and drive this project's shared Chromium browser. Password fields are refused; logins stay in the shared profile."
            ))
        }

        if session?.desktopMcpAttached == true {
            items.append(NativeDisclosureItem(
                id: "desktop-mcp",
                variant: .warn,
                icon: .laptop,
                label: "Desktop MCP",
                detail: "Desktop MCP is attached (loopback, session-scoped): this session can capture the screen, inspect UI Automation, and send approval-gated input on this host. Password fields are refused; UAC prompts and elevated windows require a person at the machine."
            ))
        }

        return sort(items)
    }

    /// Builds standing disclosures for a Pocket Agent chat, mirroring `PlannerChatPane.tsx`.
    public static func buildPlannerChatDisclosures(
        chat: NativeChatPlannerMetadata?,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace?,
        fallbackSkipToolApprovals: Bool = false,
        geminiLiveStatus: NativeChatGeminiLiveStatus? = nil,
        includeGeminiLiveInPill: Bool = false
    ) -> [NativeDisclosureItem] {
        var items: [NativeDisclosureItem] = []

        let skipApprovals = chat?.skipToolApprovalsEnabled ?? fallbackSkipToolApprovals
        if skipApprovals {
            items.append(NativeDisclosureItem(
                id: "skip-tool-approvals",
                variant: .danger,
                icon: .shield,
                label: "Auto-approve",
                detail: "Tool approvals are bypassed in this chat. It was started by a trigger configured to skip them, so its file and command tools run without asking."
            ))
        }

        let workspaceAutoApprove: (name: String, active: Bool) = {
            if let ws = attachedDocWorkspace {
                return (ws.name, ws.autoApproveEdits && ws.versionStoreAvailable)
            }
            if chat?.docWorkspaceAutoApproveEdits == true {
                return (nonEmpty(chat?.docWorkspaceName) ?? "attached workspace", true)
            }
            return ("", false)
        }()

        if workspaceAutoApprove.active {
            items.append(NativeDisclosureItem(
                id: "workspace-auto-approve-edits",
                variant: .warn,
                icon: .info,
                label: "Edits auto-approved",
                detail: "Auto-approve edits is enabled for workspace \(workspaceAutoApprove.name). File, notebook, annotation, sticker, and image tools inside this workspace run without asking (file, notebook, and annotation changes save automatic version snapshots for undo; sticker and image generation may incur provider API cost). Shell commands, MCP tools, settings, and paths outside this workspace still require approval."
            ))
        }

        if includeGeminiLiveInPill, let gemini = geminiLiveStatus, gemini.selectedForAgent {
            items.append(NativeDisclosureItem(
                id: "gemini-live",
                variant: gemini.serverAvailable ? .info : .warn,
                icon: .info,
                label: gemini.serverAvailable ? "Gemini Live" : "Gemini Live unavailable",
                detail: gemini.disclosureText
            ))
        }

        return sort(items)
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

// MARK: - Topbar Connection & Session Status Badges

public enum NativeChatConnectionBadgeState: String, Equatable, Hashable, Sendable {
    case connecting
    case connected
    case reconnecting
    case disconnected

    public var label: String {
        switch self {
        case .connecting: return "Connecting"
        case .connected: return "Connected"
        case .reconnecting: return "Reconnecting"
        case .disconnected: return "Disconnected"
        }
    }
}

public enum NativeChatSessionStatusBadge: String, Equatable, Hashable, Sendable {
    case starting
    case running
    case idle
    case resuming
    case exited
    case killed
    case error
    case interrupted

    public var label: String {
        switch self {
        case .starting: return "Starting"
        case .running: return "Running"
        case .idle: return "Idle"
        case .resuming: return "Resuming"
        case .exited: return "Exited"
        case .killed: return "Killed"
        case .error: return "Error"
        case .interrupted: return "Interrupted"
        }
    }

    public var isAliveOrResuming: Bool {
        switch self {
        case .starting, .running, .idle, .resuming:
            return true
        case .exited, .killed, .error, .interrupted:
            return false
        }
    }
}

// MARK: - Session Holder / Durability Chip

public enum NativeSessionHolderMode: String, Equatable, Hashable, Sendable {
    case held
    case tmux
    case direct
}

public struct NativeSessionHolderPresentation: Equatable, Hashable, Sendable {
    public let mode: NativeSessionHolderMode
    public let label: String
    public let tooltip: String

    public init(mode: NativeSessionHolderMode, label: String, tooltip: String) {
        self.mode = mode
        self.label = label
        self.tooltip = tooltip
    }
}

// MARK: - Agent Mode, Model, Context Usage, Rate Limit

public struct NativeAgentModeInfo: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let description: String

    public init(id: String, name: String, description: String = "") {
        self.id = id
        self.name = name
        self.description = description
    }

    public var isAutoApproving: Bool {
        NativeDisclosureBuilder.isAutoApprovingAgentMode(id)
    }

    public var isPlan: Bool {
        id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "plan"
    }
}

public struct NativeChatModelInfo: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { value }
    public let value: String
    public let resolvedModel: String?
    public let displayName: String
    public let description: String
    public let group: String?
    /// Whether this model accepts an explicit effort level (from `ModelInfo.supportsEffort`).
    public let supportsEffort: Bool
    /// Free-form effort levels reported by the backend (never hard-coded).
    public let supportedEffortLevels: [String]
    /// True for dedicated image-only models in Pocket Agent.
    public let imageOnly: Bool

    public init(
        value: String,
        resolvedModel: String? = nil,
        displayName: String,
        description: String = "",
        group: String? = nil,
        supportsEffort: Bool = false,
        supportedEffortLevels: [String] = [],
        imageOnly: Bool = false
    ) {
        self.value = value
        self.resolvedModel = resolvedModel
        self.displayName = displayName
        self.description = description
        self.group = group
        self.supportsEffort = supportsEffort
        self.supportedEffortLevels = supportedEffortLevels
        self.imageOnly = imageOnly
    }

    public static func parse(dictionary entry: [String: Any]) -> NativeChatModelInfo? {
        guard let value = entry["value"] as? String, !value.isEmpty else { return nil }
        let displayName = (entry["displayName"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? value
        let resolvedModel = (entry["resolvedModel"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let description = (entry["description"] as? String) ?? ""
        let group = (entry["group"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let supportsEffort = (entry["supportsEffort"] as? Bool) ?? false
        let rawLevels = entry["supportedEffortLevels"] as? [Any] ?? []
        let supportedEffortLevels: [String] = rawLevels.compactMap { item in
            guard let level = item as? String else { return nil }
            let trimmed = level.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        let imageOnly = (entry["imageOnly"] as? Bool) ?? false
        return NativeChatModelInfo(
            value: value,
            resolvedModel: resolvedModel,
            displayName: displayName,
            description: description,
            group: group,
            supportsEffort: supportsEffort,
            supportedEffortLevels: supportedEffortLevels,
            imageOnly: imageOnly
        )
    }
}

public struct NativeContextUsage: Equatable, Hashable, Sendable {
    public let usedTokens: Int
    public let contextWindow: Int

    public init(usedTokens: Int, contextWindow: Int) {
        self.usedTokens = max(0, usedTokens)
        self.contextWindow = max(0, contextWindow)
    }
}

public enum NativeContextUsageLevel: String, Equatable, Hashable, Sendable {
    case normal
    case warn
    case danger
}

public struct NativeContextUsagePresentation: Equatable, Hashable, Sendable {
    public let percent: Int
    public let label: String
    public let detail: String
    public let level: NativeContextUsageLevel

    public init(percent: Int, label: String, detail: String, level: NativeContextUsageLevel) {
        self.percent = percent
        self.label = label
        self.detail = detail
        self.level = level
    }
}

public struct NativeRateLimitInfo: Equatable, Hashable, Sendable {
    public let provider: String
    public let resetsAtMs: Int64?
    public let limitType: String?
    public let resetsAtLabel: String?

    public init(
        provider: String,
        resetsAtMs: Int64? = nil,
        limitType: String? = nil,
        resetsAtLabel: String? = nil
    ) {
        self.provider = provider
        self.resetsAtMs = resetsAtMs
        self.limitType = limitType
        self.resetsAtLabel = resetsAtLabel
    }

    public func detailText(
        locale: Locale = .current,
        timeZone: TimeZone = .current
    ) -> String {
        if let resetsAtMs, resetsAtMs > 0 {
            let date = Date(timeIntervalSince1970: TimeInterval(resetsAtMs) / 1000.0)
            let formatter = DateFormatter()
            formatter.locale = locale
            formatter.timeZone = timeZone
            formatter.dateStyle = .medium
            formatter.timeStyle = .short
            return "Usage limit reached. Resets \(formatter.string(from: date))."
        }
        if let resetsAtLabel, !resetsAtLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "Usage limit reached. Resets \(resetsAtLabel)."
        }
        return "Usage limit reached. Reset time is unavailable."
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeRateLimitInfo? {
        guard let provider = raw["provider"] as? String, !provider.isEmpty else { return nil }
        let resetsAtMs: Int64?
        if let n = raw["resetsAt"] as? Int64 {
            resetsAtMs = n
        } else if let n = raw["resetsAt"] as? Int {
            resetsAtMs = Int64(n)
        } else if let n = raw["resetsAt"] as? NSNumber {
            resetsAtMs = n.int64Value
        } else {
            resetsAtMs = nil
        }
        let limitType = raw["limitType"] as? String
        let resetsAtLabel = raw["resetsAtLabel"] as? String
        return NativeRateLimitInfo(
            provider: provider,
            resetsAtMs: resetsAtMs,
            limitType: limitType,
            resetsAtLabel: resetsAtLabel
        )
    }
}

// MARK: - Background Tasks Pill & Drawer Models (mirrors BackgroundTasksBar.tsx)

public enum NativeChatBackgroundTaskItem: Identifiable, Equatable, Hashable, Sendable {
    case command(id: String, command: String)
    case subagentSession(
        id: String,
        sessionID: String,
        title: String,
        subtitle: String,
        running: Bool,
        hostID: String?,
        cwd: String?,
        agentDisplayName: String,
        skipPermissionsEnabled: Bool
    )
    case subagentChat(
        id: String,
        chatID: String,
        title: String,
        subtitle: String,
        running: Bool,
        hostID: String?,
        workspaceName: String,
        skipToolApprovalsEnabled: Bool
    )
    case wakeTimer(id: String, dueAtMs: Int64, delaySeconds: Int)

    public var id: String {
        switch self {
        case .command(let id, _),
             .subagentSession(let id, _, _, _, _, _, _, _, _),
             .subagentChat(let id, _, _, _, _, _, _, _),
             .wakeTimer(let id, _, _):
            return id
        }
    }

    public var isRunning: Bool {
        switch self {
        case .command, .wakeTimer:
            return true
        case .subagentSession(_, _, _, _, let running, _, _, _, _),
             .subagentChat(_, _, _, _, let running, _, _, _):
            return running
        }
    }

    public var isWakeTimer: Bool {
        if case .wakeTimer = self { return true }
        return false
    }

    public var isCommand: Bool {
        if case .command = self { return true }
        return false
    }

    public var nativeTarget: FastPathTargetSelection? {
        switch self {
        case .subagentSession(_, let sessionID, let title, _, let running, let hostID, let cwd, let agentDisplayName, let skip):
            return .codingSession(
                sessionID: sessionID,
                hostID: hostID,
                title: title,
                agentDisplayName: agentDisplayName,
                cwd: cwd,
                isLive: running,
                skipPermissionsEnabled: skip
            )
        case .subagentChat(_, let chatID, let title, _, _, let hostID, let workspaceName, let skip):
            return .plannerChat(
                chatID: chatID,
                hostID: hostID,
                title: title,
                workspaceName: workspaceName,
                skipToolApprovalsEnabled: skip
            )
        case .command, .wakeTimer:
            return nil
        }
    }
}

public struct NativeBackgroundTasksSummary: Equatable, Hashable, Sendable {
    public let activeCount: Int
    public let finishedCount: Int
    public let label: String
    public let preview: String?

    public init(activeCount: Int, finishedCount: Int, label: String, preview: String?) {
        self.activeCount = activeCount
        self.finishedCount = finishedCount
        self.label = label
        self.preview = preview
    }
}

// MARK: - Git Context & Metadata Models (Strictly Memory-Only)

public struct NativeChatGitContext: Equatable, Hashable, Sendable {
    public let projectName: String?
    public let worktreeName: String?
    public let gitBranch: String?
    public let gitStatus: String?
    public let gitCommit: String?

    public init(
        projectName: String? = nil,
        worktreeName: String? = nil,
        gitBranch: String? = nil,
        gitStatus: String? = nil,
        gitCommit: String? = nil
    ) {
        self.projectName = projectName
        self.worktreeName = worktreeName
        self.gitBranch = gitBranch
        self.gitStatus = gitStatus
        self.gitCommit = gitCommit
    }

    public var branchDisplayLabel: String {
        if let gitBranch, !gitBranch.isEmpty { return gitBranch }
        return "HEAD"
    }

    public var showWorktree: Bool {
        guard let worktreeName, !worktreeName.isEmpty else { return false }
        return worktreeName != gitBranch
    }

    public var gitStatusLabel: String? {
        switch gitStatus {
        case "clean": return "Clean working tree"
        case "unpushed": return "Unpushed commits"
        case "dirty": return "Uncommitted changes"
        default: return nil
        }
    }
}

/// Session metadata decoded from `GET [/h/<hostId>]/api/sessions/:id` and WS
/// `attached` / `status` frames. All newly surfaced fields are optional so older
/// backends remain fully compatible.
public struct NativeChatSessionMetadata: Equatable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let agent: String
    public let agentDisplayName: String
    public let cwd: String
    public let workspaceLabel: String
    public let status: String
    public let backend: String
    public let transport: String
    public let agentSessionId: String?
    public let durable: Bool
    public let skipPermissionsEnabled: Bool
    public let providerDisclosure: String?
    public let approvalDisclosure: String?
    public let backgroundCommands: [String]
    public let fleetMcpAttached: Bool
    public let notesMcpAttached: Bool
    public let browserMcpAttached: Bool
    public let desktopMcpAttached: Bool
    public let holderProcessId: String?
    public let holderMode: String?
    public let holderDirectReason: String?
    public let busy: Bool
    public let rateLimit: NativeRateLimitInfo?
    public let agentMode: String?
    public let additionalDirectories: [String]
    public let model: String?
    public let resuming: Bool
    public let resumingReason: String?
    public let gitBranch: String?
    public let gitStatus: String?
    public let gitCommit: String?
    public let worktreeName: String?

    public init(
        id: String,
        title: String = "",
        agent: String = "",
        agentDisplayName: String = "",
        cwd: String = "",
        workspaceLabel: String = "",
        status: String = "running",
        backend: String = "direct",
        transport: String = "structured",
        agentSessionId: String? = nil,
        durable: Bool = false,
        skipPermissionsEnabled: Bool = false,
        providerDisclosure: String? = nil,
        approvalDisclosure: String? = nil,
        backgroundCommands: [String] = [],
        fleetMcpAttached: Bool = false,
        notesMcpAttached: Bool = false,
        browserMcpAttached: Bool = false,
        desktopMcpAttached: Bool = false,
        holderProcessId: String? = nil,
        holderMode: String? = nil,
        holderDirectReason: String? = nil,
        busy: Bool = false,
        rateLimit: NativeRateLimitInfo? = nil,
        agentMode: String? = nil,
        additionalDirectories: [String] = [],
        model: String? = nil,
        resuming: Bool = false,
        resumingReason: String? = nil,
        gitBranch: String? = nil,
        gitStatus: String? = nil,
        gitCommit: String? = nil,
        worktreeName: String? = nil
    ) {
        self.id = id
        self.title = title
        self.agent = agent
        self.agentDisplayName = agentDisplayName
        self.cwd = cwd
        self.workspaceLabel = workspaceLabel
        self.status = status
        self.backend = backend
        self.transport = transport
        self.agentSessionId = agentSessionId
        self.durable = durable
        self.skipPermissionsEnabled = skipPermissionsEnabled
        self.providerDisclosure = providerDisclosure
        self.approvalDisclosure = approvalDisclosure
        self.backgroundCommands = backgroundCommands
        self.fleetMcpAttached = fleetMcpAttached
        self.notesMcpAttached = notesMcpAttached
        self.browserMcpAttached = browserMcpAttached
        self.desktopMcpAttached = desktopMcpAttached
        self.holderProcessId = holderProcessId
        self.holderMode = holderMode
        self.holderDirectReason = holderDirectReason
        self.busy = busy
        self.rateLimit = rateLimit
        self.agentMode = agentMode
        self.additionalDirectories = additionalDirectories
        self.model = model
        self.resuming = resuming
        self.resumingReason = resumingReason
        self.gitBranch = gitBranch
        self.gitStatus = gitStatus
        self.gitCommit = gitCommit
        self.worktreeName = worktreeName
    }

    public var isLive: Bool {
        status == "running" || status == "starting"
    }

    /// Preserves REST-fetched git fields when a subsequent WebSocket `attached` or
    /// `status` frame omits them (mirrors `mergeSessionGitMeta` in `SessionHeaderSubtitle.tsx`).
    public func mergingGitMetadata(from previous: NativeChatSessionMetadata?) -> NativeChatSessionMetadata {
        guard let previous, previous.id == id, previous.cwd == cwd else { return self }
        let nextHasGit = gitBranch != nil || gitStatus != nil || gitCommit != nil || worktreeName != nil
        if nextHasGit { return self }
        let prevHasGit = previous.gitBranch != nil || previous.gitStatus != nil || previous.gitCommit != nil || previous.worktreeName != nil
        guard prevHasGit else { return self }
        return NativeChatSessionMetadata(
            id: id,
            title: title,
            agent: agent,
            agentDisplayName: agentDisplayName,
            cwd: cwd,
            workspaceLabel: workspaceLabel,
            status: status,
            backend: backend,
            transport: transport,
            agentSessionId: agentSessionId,
            durable: durable,
            skipPermissionsEnabled: skipPermissionsEnabled,
            providerDisclosure: providerDisclosure,
            approvalDisclosure: approvalDisclosure,
            backgroundCommands: backgroundCommands,
            fleetMcpAttached: fleetMcpAttached,
            notesMcpAttached: notesMcpAttached,
            browserMcpAttached: browserMcpAttached,
            desktopMcpAttached: desktopMcpAttached,
            holderProcessId: holderProcessId,
            holderMode: holderMode,
            holderDirectReason: holderDirectReason,
            busy: busy,
            rateLimit: rateLimit,
            agentMode: agentMode,
            additionalDirectories: additionalDirectories,
            model: model,
            resuming: resuming,
            resumingReason: resumingReason,
            gitBranch: previous.gitBranch,
            gitStatus: previous.gitStatus,
            gitCommit: previous.gitCommit,
            worktreeName: previous.worktreeName
        )
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeChatSessionMetadata? {
        guard let id = raw["id"] as? String, !id.isEmpty else { return nil }
        let rateLimitDict = raw["rateLimit"] as? [String: Any]
        return NativeChatSessionMetadata(
            id: id,
            title: (raw["title"] as? String) ?? "",
            agent: (raw["agent"] as? String) ?? "",
            agentDisplayName: (raw["agentDisplayName"] as? String) ?? ((raw["agent"] as? String) ?? "Agent"),
            cwd: (raw["cwd"] as? String) ?? "",
            workspaceLabel: (raw["workspaceLabel"] as? String) ?? "",
            status: (raw["status"] as? String) ?? "running",
            backend: (raw["backend"] as? String) ?? "direct",
            transport: (raw["transport"] as? String) ?? "structured",
            agentSessionId: raw["agentSessionId"] as? String,
            durable: (raw["durable"] as? Bool) ?? false,
            skipPermissionsEnabled: (raw["skipPermissionsEnabled"] as? Bool) ?? false,
            providerDisclosure: raw["providerDisclosure"] as? String,
            approvalDisclosure: raw["approvalDisclosure"] as? String,
            backgroundCommands: (raw["backgroundCommands"] as? [String]) ?? [],
            fleetMcpAttached: (raw["fleetMcpAttached"] as? Bool) ?? false,
            notesMcpAttached: (raw["notesMcpAttached"] as? Bool) ?? false,
            browserMcpAttached: (raw["browserMcpAttached"] as? Bool) ?? false,
            desktopMcpAttached: (raw["desktopMcpAttached"] as? Bool) ?? false,
            holderProcessId: raw["holderProcessId"] as? String,
            holderMode: raw["holderMode"] as? String,
            holderDirectReason: raw["holderDirectReason"] as? String,
            busy: (raw["busy"] as? Bool) ?? false,
            rateLimit: rateLimitDict.flatMap(NativeRateLimitInfo.parse(dictionary:)),
            agentMode: raw["agentMode"] as? String,
            additionalDirectories: (raw["additionalDirectories"] as? [String]) ?? [],
            model: raw["model"] as? String,
            resuming: (raw["resuming"] as? Bool) ?? false,
            resumingReason: raw["resumingReason"] as? String,
            gitBranch: raw["gitBranch"] as? String,
            gitStatus: raw["gitStatus"] as? String,
            gitCommit: raw["gitCommit"] as? String,
            worktreeName: raw["worktreeName"] as? String
        )
    }
}

public struct NativePlannerWakeTimer: Equatable, Hashable, Sendable {
    public let dueAtMs: Int64
    public let delaySeconds: Int

    public init(dueAtMs: Int64, delaySeconds: Int) {
        self.dueAtMs = dueAtMs
        self.delaySeconds = max(1, delaySeconds)
    }
}

public struct NativeChatPlannerMetadata: Equatable, Hashable, Sendable {
    public let id: String
    public let workspaceId: String?
    public let workspaceName: String
    public let title: String?
    public let lastModelId: String?
    public let lastEffort: String?
    public let thinkingEnabled: Bool
    public let skipToolApprovalsEnabled: Bool
    public let parentChatId: String?
    public let docWorkspaceId: String?
    public let docWorkspaceName: String?
    public let docWorkspaceAutoApproveEdits: Bool
    public let pendingWakeTimer: NativePlannerWakeTimer?
    public let pendingSubagentsCount: Int
    public let busy: Bool

    public init(
        id: String,
        workspaceId: String? = nil,
        workspaceName: String = "Pocket Agent",
        title: String? = nil,
        lastModelId: String? = nil,
        lastEffort: String? = nil,
        thinkingEnabled: Bool = true,
        skipToolApprovalsEnabled: Bool = false,
        parentChatId: String? = nil,
        docWorkspaceId: String? = nil,
        docWorkspaceName: String? = nil,
        docWorkspaceAutoApproveEdits: Bool = false,
        pendingWakeTimer: NativePlannerWakeTimer? = nil,
        pendingSubagentsCount: Int = 0,
        busy: Bool = false
    ) {
        self.id = id
        self.workspaceId = workspaceId
        self.workspaceName = workspaceName
        self.title = title
        self.lastModelId = lastModelId
        self.lastEffort = lastEffort
        self.thinkingEnabled = thinkingEnabled
        self.skipToolApprovalsEnabled = skipToolApprovalsEnabled
        self.parentChatId = parentChatId
        self.docWorkspaceId = docWorkspaceId
        self.docWorkspaceName = docWorkspaceName
        self.docWorkspaceAutoApproveEdits = docWorkspaceAutoApproveEdits
        self.pendingWakeTimer = pendingWakeTimer
        self.pendingSubagentsCount = max(0, pendingSubagentsCount)
        self.busy = busy
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeChatPlannerMetadata? {
        guard let id = raw["id"] as? String, !id.isEmpty else { return nil }
        var wakeTimer: NativePlannerWakeTimer?
        if let timerDict = raw["pendingWakeTimer"] as? [String: Any] {
            let dueAt: Int64?
            if let v = timerDict["dueAt"] as? Int64 { dueAt = v }
            else if let v = timerDict["dueAt"] as? Int { dueAt = Int64(v) }
            else if let v = timerDict["dueAt"] as? NSNumber { dueAt = v.int64Value }
            else { dueAt = nil }
            let delay = (timerDict["delaySeconds"] as? Int) ?? (timerDict["delaySeconds"] as? NSNumber)?.intValue ?? 0
            if let dueAt, delay > 0 {
                wakeTimer = NativePlannerWakeTimer(dueAtMs: dueAt, delaySeconds: delay)
            }
        }
        let rawEffort = (raw["lastEffort"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return NativeChatPlannerMetadata(
            id: id,
            workspaceId: raw["workspaceId"] as? String,
            workspaceName: (raw["workspaceName"] as? String) ?? "Pocket Agent",
            title: raw["title"] as? String,
            lastModelId: raw["lastModelId"] as? String,
            lastEffort: (rawEffort?.isEmpty == false) ? rawEffort : nil,
            thinkingEnabled: (raw["thinkingEnabled"] as? Bool) ?? true,
            skipToolApprovalsEnabled: (raw["skipToolApprovalsEnabled"] as? Bool) ?? false,
            parentChatId: raw["parentChatId"] as? String,
            docWorkspaceId: raw["docWorkspaceId"] as? String,
            docWorkspaceName: raw["docWorkspaceName"] as? String,
            docWorkspaceAutoApproveEdits: (raw["docWorkspaceAutoApproveEdits"] as? Bool) ?? false,
            pendingWakeTimer: wakeTimer,
            pendingSubagentsCount: (raw["pendingSubagentsCount"] as? Int) ?? 0,
            busy: (raw["busy"] as? Bool) ?? false
        )
    }
}

public struct NativeChatSharedBrowserScope: Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let state: String
    public let pendingHelp: Int

    public init(id: String, label: String, state: String, pendingHelp: Int = 0) {
        self.id = id
        self.label = label
        self.state = state
        self.pendingHelp = max(0, pendingHelp)
    }

    public var isRunning: Bool {
        state == "running"
    }

    public var tooltip: String {
        isRunning
            ? "The shared browser is running — watch or drive it"
            : "Open the shared browser (keeps logins)"
    }

    public func openRequest(hostID: String?, hostLabel: String?) -> NativeBrowserOpenRequest {
        NativeBrowserOpenRequest(
            browserID: id,
            hostID: hostID,
            hostLabel: hostLabel,
            label: label.isEmpty ? "Shared Browser" : label
        )
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeChatSharedBrowserScope? {
        guard let browser = raw["browser"] as? [String: Any],
              let id = browser["id"] as? String,
              NativeBrowserIDValidator.isValid(id) else {
            return nil
        }
        let label = (browser["label"] as? String) ?? "Shared Browser"
        let state = (browser["state"] as? String) ?? "stopped"
        let pendingHelp = (browser["pendingHelp"] as? Int) ?? 0
        return NativeChatSharedBrowserScope(id: id, label: label, state: state, pendingHelp: pendingHelp)
    }
}

public struct NativeChatAttachedDocWorkspace: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let path: String
    public let kind: String
    public let autoApproveEdits: Bool
    public let versionStoreAvailable: Bool

    public init(
        id: String,
        name: String,
        path: String = "",
        kind: String = "documents",
        autoApproveEdits: Bool = false,
        versionStoreAvailable: Bool = true
    ) {
        self.id = id
        self.name = name
        self.path = path
        self.kind = kind
        self.autoApproveEdits = autoApproveEdits
        self.versionStoreAvailable = versionStoreAvailable
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeChatAttachedDocWorkspace? {
        guard let id = raw["id"] as? String, !id.isEmpty,
              let name = raw["name"] as? String else {
            return nil
        }
        return NativeChatAttachedDocWorkspace(
            id: id,
            name: name,
            path: (raw["path"] as? String) ?? "",
            kind: (raw["kind"] as? String) ?? "documents",
            autoApproveEdits: (raw["autoApproveEdits"] as? Bool) ?? false,
            versionStoreAvailable: (raw["versionStoreAvailable"] as? Bool) ?? true
        )
    }
}

public struct NativeChatGeminiLiveStatus: Equatable, Hashable, Sendable {
    public static let `default` = NativeChatGeminiLiveStatus(
        selectedForAgent: false,
        serverAvailable: false
    )

    public let selectedForAgent: Bool
    public let serverAvailable: Bool

    public init(selectedForAgent: Bool, serverAvailable: Bool) {
        self.selectedForAgent = selectedForAgent
        self.serverAvailable = serverAvailable
    }

    public var isConfigured: Bool {
        selectedForAgent && serverAvailable
    }

    public func toggleTooltip(isActive: Bool) -> String {
        if !serverAvailable {
            return "Gemini Live is not configured on this server (assign a Gemini Live model in Providers and Models)"
        }
        if !selectedForAgent {
            return "Gemini Live is not enabled for this agent (select Gemini Live in agent settings)"
        }
        if isActive {
            return "Gemini Live is active (listening) — click to turn off"
        }
        return "Gemini Live is configured — click to enable hands-free live mode"
    }

    public var disclosureText: String {
        serverAvailable
            ? NativeDisclosureBuilder.geminiLiveDisclosureText
            : NativeDisclosureBuilder.geminiLiveUnavailableText
    }
}

public struct NativeChatSessionArtifactsSummary: Equatable, Hashable, Sendable {
    public static let empty = NativeChatSessionArtifactsSummary(supported: false, totalCount: 0, primaryCount: 0)

    public let supported: Bool
    public let totalCount: Int
    public let primaryCount: Int

    public init(supported: Bool, totalCount: Int, primaryCount: Int) {
        self.supported = supported
        self.totalCount = max(0, totalCount)
        self.primaryCount = max(0, primaryCount)
    }
}

public struct NativeBrowseDirectoryEntry: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public let name: String
    public let path: String

    public init(name: String, path: String) {
        self.name = name
        self.path = path
    }
}

public struct NativeBrowseDirectoryResponse: Equatable, Hashable, Sendable {
    public let path: String
    public let label: String
    public let parent: String?
    public let entries: [NativeBrowseDirectoryEntry]

    public init(path: String, label: String, parent: String?, entries: [NativeBrowseDirectoryEntry]) {
        self.path = path
        self.label = label
        self.parent = parent
        self.entries = entries
    }

    public static func parse(data: Data) -> NativeBrowseDirectoryResponse? {
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let path = raw["path"] as? String else {
            return nil
        }
        let label = (raw["label"] as? String) ?? path
        let parent = raw["parent"] as? String
        let rawEntries = raw["entries"] as? [[String: Any]] ?? []
        let entries = rawEntries.compactMap { entry -> NativeBrowseDirectoryEntry? in
            guard let name = entry["name"] as? String,
                  let entryPath = entry["path"] as? String else {
                return nil
            }
            return NativeBrowseDirectoryEntry(name: name, path: entryPath)
        }
        return NativeBrowseDirectoryResponse(path: path, label: label, parent: parent, entries: entries)
    }
}

// MARK: - Formatting & Resolution Helpers

public enum NativeChatHeaderFormatter {
    /// Formats session durability / holder mode chip (`pa-holder`, `tmux`, `direct`).
    public static func describeHolderMode(
        session: NativeChatSessionMetadata
    ) -> NativeSessionHolderPresentation? {
        let isHeld = session.holderMode == "held"
            || (session.holderMode == nil && !(session.holderProcessId ?? "").isEmpty)
        if isHeld {
            return NativeSessionHolderPresentation(
                mode: .held,
                label: "pa-holder",
                tooltip: "Held by the session holder (pa-holder) — this agent keeps running across PocketAgent restarts and reattaches automatically."
            )
        }
        if session.backend.lowercased() == "tmux" {
            return NativeSessionHolderPresentation(
                mode: .tmux,
                label: "tmux",
                tooltip: "Running in tmux — this session survives PocketAgent restarts."
            )
        }
        guard session.transport == "structured" || session.holderMode == "direct" || session.backend == "direct" else {
            return nil
        }
        return NativeSessionHolderPresentation(
            mode: .direct,
            label: "direct",
            tooltip: formatDirectTooltip(reason: session.holderDirectReason)
        )
    }

    private static func formatDirectTooltip(reason: String?) -> String {
        switch reason {
        case "setting_disabled":
            return "Direct — will stop if PocketAgent restarts (\"Keep agents running across restarts\" was off when started)."
        case "engine_unsupported":
            return "Direct — will stop if PocketAgent restarts (this agent engine does not support the session holder yet)."
        case "holder_not_configured":
            return "Direct — will stop if PocketAgent restarts (no session holder is configured on this host)."
        case "holder_unreachable":
            return "Direct — will stop if PocketAgent restarts (the session holder was unreachable when started)."
        case "holder_incompatible":
            return "Direct — will stop if PocketAgent restarts (the session holder protocol version is incompatible)."
        case "reattach_failed":
            return "Direct — could not reattach to the previous held process after restart; running directly."
        case "terminal_transport":
            return "Direct — terminal sessions use the configured process backend rather than the session holder."
        default:
            return "Direct — will stop if PocketAgent restarts."
        }
    }

    /// Formats context-window occupancy (`62% of context`, `<1% of context`, warn >= 75%, danger >= 90%).
    public static func formatContextUsage(_ usage: NativeContextUsage) -> NativeContextUsagePresentation {
        let ratio = usage.contextWindow > 0 ? Double(usage.usedTokens) / Double(usage.contextWindow) : 0
        let percent = min(100, max(0, Int(ratio * 100.0 + 0.5)))
        let label = (usage.usedTokens > 0 && percent == 0) ? "<1% of context" : "\(percent)% of context"
        let level: NativeContextUsageLevel
        if percent >= 90 {
            level = .danger
        } else if percent >= 75 {
            level = .warn
        } else {
            level = .normal
        }
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_US")
        formatter.numberStyle = .decimal
        let usedText = formatter.string(from: NSNumber(value: usage.usedTokens)) ?? "\(usage.usedTokens)"
        let windowText = formatter.string(from: NSNumber(value: usage.contextWindow)) ?? "\(usage.contextWindow)"
        let detail = "\(usedText) / \(windowText) tokens (\(label))"
        return NativeContextUsagePresentation(percent: percent, label: label, detail: detail, level: level)
    }

    /// Matches a requested model string against a backend's catalog of `NativeChatModelInfo`
    /// entries, mirroring `findMatchingModel` in `apps/web/src/agent/transcript.ts`.
    public static func findMatchingModel(
        models: [NativeChatModelInfo],
        modelID: String?
    ) -> NativeChatModelInfo? {
        guard let raw = modelID?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        if let exact = models.first(where: { $0.value == raw }) {
            return exact
        }
        if let nonDefault = models.first(where: { $0.value != "default" && $0.resolvedModel == raw }) {
            return nonDefault
        }
        return models.first(where: { $0.resolvedModel == raw })
    }

    /// Resolves the active `NativeChatModelInfo` entry, falling back to `models.first`
    /// when nothing is confirmed yet (mirrors `resolveCurrentModel` in `transcript.ts`).
    public static func resolveCurrentModel(
        models: [NativeChatModelInfo],
        modelID: String?
    ) -> NativeChatModelInfo? {
        if let match = findMatchingModel(models: models, modelID: modelID) {
            return match
        }
        return models.first
    }

    /// Resolves human-friendly model label (matching `modelDisplayName` in `transcript.ts`).
    public static func modelDisplayName(
        models: [NativeChatModelInfo],
        modelID: String?
    ) -> String? {
        guard let raw = modelID?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return models.first?.displayName
        }
        if let match = findMatchingModel(models: models, modelID: raw) {
            return match.displayName
        }
        // Strip leading "claude-" / "claude " vendor prefix to avoid duplicating the agent label.
        if let range = raw.range(of: #"^claude[\s-]+"#, options: [.regularExpression, .caseInsensitive]) {
            let stripped = String(raw[range.upperBound...])
            return stripped.isEmpty ? raw : stripped
        }
        return raw
    }

    /// Human-friendly label for a free-form backend effort level string
    /// (mirrors `effortLabel` in `apps/web/src/components/PromptBox.tsx`).
    /// Never constrains or hard-codes the set of valid effort strings.
    public static func effortLabel(_ level: String) -> String {
        let trimmed = level.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Default" }
        switch trimmed.lowercased() {
        case "low": return "Low"
        case "medium": return "Medium"
        case "high": return "High"
        case "xhigh": return "Extra high"
        case "max": return "Max"
        case "off": return "Off"
        default:
            guard let first = trimmed.first else { return trimmed }
            return first.uppercased() + trimmed.dropFirst()
        }
    }

    /// Compact single-control label for the composer model + effort button (PA-439).
    public static func compactModelAndEffortLabel(
        modelLabel: String?,
        supportsEffort: Bool,
        effort: String?,
        thinkingEnabled: Bool
    ) -> String {
        let base = modelLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let modelPart = (base?.isEmpty == false) ? base! : "Model"
        guard supportsEffort else {
            return modelPart
        }
        if !thinkingEnabled || effort?.lowercased() == "off" {
            return "\(modelPart) · Think off"
        }
        if let effort, !effort.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "\(modelPart) · \(effortLabel(effort))"
        }
        return modelPart
    }

    public static func resolveCurrentMode(
        modes: [NativeAgentModeInfo],
        modeID: String?
    ) -> NativeAgentModeInfo? {
        if let modeID, !modeID.isEmpty,
           let exact = modes.first(where: { $0.id == modeID }) {
            return exact
        }
        return modes.first
    }

    /// Summarizes a potentially long shell command for the collapsed background tasks pill.
    public static func summarizeBackgroundCommand(_ raw: String, maxChars: Int = 32) -> String {
        let collapsed = raw
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        guard !collapsed.isEmpty else { return "background task" }

        var head = collapsed
        var hasMore = false
        if let chainRange = collapsed.range(of: #"\s*(?:;|&&|\|\|)\s+"#, options: .regularExpression) {
            head = String(collapsed[..<chainRange.lowerBound]).trimmingCharacters(in: .whitespaces)
            hasMore = true
        }
        if hasMore || head.count > maxChars {
            if let strippedRange = head.range(
                of: #"(?:\s+(?:\d?>{1,2}|&>)\s*\S+|\s+\d?>&\d+)+$"#,
                options: .regularExpression
            ) {
                let candidate = String(head[..<strippedRange.lowerBound]).trimmingCharacters(in: .whitespaces)
                if !candidate.isEmpty {
                    head = candidate
                }
            }
        }
        if head.count > maxChars {
            let limit = max(1, maxChars - 1)
            let clipped = String(head.prefix(limit)).trimmingCharacters(in: .whitespaces)
            return "\(clipped)…"
        }
        return hasMore ? "\(head)…" : head
    }

    /// Human countdown for a pending `check_back_in` wake timer.
    public static func formatWakeCountdown(remainingMs: Int64) -> String {
        guard remainingMs > 0 else { return "waking…" }
        let totalSec = Int((remainingMs + 999) / 1000)
        if totalSec < 60 { return "\(totalSec)s" }
        let minutes = totalSec / 60
        let seconds = totalSec % 60
        return seconds > 0 ? "\(minutes)m \(seconds)s" : "\(minutes)m"
    }

    /// Summarizes background tasks for the collapsed strip pill (mirrors `describeBackgroundTasks`).
    public static func describeBackgroundTasks(
        _ items: [NativeChatBackgroundTaskItem],
        nowMs: Int64
    ) -> NativeBackgroundTasksSummary {
        var activeCount = 0
        var finishedCount = 0
        for item in items {
            if item.isRunning { activeCount += 1 } else { finishedCount += 1 }
        }

        if items.count == 1, case .wakeTimer(_, let dueAtMs, _) = items[0] {
            let remaining = dueAtMs - nowMs
            let countdown = formatWakeCountdown(remainingMs: remaining)
            return NativeBackgroundTasksSummary(
                activeCount: 1,
                finishedCount: 0,
                label: remaining <= 0 ? "Waking soon…" : "Wake in \(countdown)",
                preview: nil
            )
        }

        if !items.isEmpty && items.allSatisfy(\.isCommand) {
            let label = items.count == 1 ? "1 background task" : "\(items.count) background tasks"
            let preview: String?
            if items.count == 1, case .command(_, let cmd) = items[0] {
                preview = summarizeBackgroundCommand(cmd)
            } else {
                preview = nil
            }
            return NativeBackgroundTasksSummary(
                activeCount: activeCount,
                finishedCount: 0,
                label: label,
                preview: preview
            )
        }

        if activeCount > 0 {
            let label: String
            if finishedCount > 0 {
                label = "\(activeCount) running · \(finishedCount) done"
            } else if activeCount == 1 {
                label = "1 background task"
            } else {
                label = "\(activeCount) background tasks"
            }
            return NativeBackgroundTasksSummary(
                activeCount: activeCount,
                finishedCount: finishedCount,
                label: label,
                preview: nil
            )
        }

        return NativeBackgroundTasksSummary(
            activeCount: 0,
            finishedCount: finishedCount,
            label: "\(finishedCount) subagent\(finishedCount == 1 ? "" : "s")",
            preview: nil
        )
    }

    /// Resolves git checkout context from polled `FleetProjectItem`s (zero extra requests),
    /// falling back to REST `GET /api/sessions/:id` optional git fields (mirrors `resolveSessionGitContext`).
    public static func resolveGitContext(
        session: NativeChatSessionMetadata?,
        projects: [FleetProjectItem] = []
    ) -> NativeChatGitContext? {
        guard let session else { return nil }
        let targetCwd = normalizePath(session.cwd)

        if !targetCwd.isEmpty && !projects.isEmpty {
            // 1. Exact cwd match (worktrees first, then top-level projects).
            for project in projects {
                for wt in project.worktrees where normalizePath(wt.cwd) == targetCwd {
                    if let ctx = contextFromProject(owner: project, entry: wt, isWorktree: true, fallbackCommit: session.gitCommit) {
                        return ctx
                    }
                }
                if normalizePath(project.cwd) == targetCwd {
                    if let ctx = contextFromProject(owner: project, entry: project, isWorktree: false, fallbackCommit: session.gitCommit) {
                        return ctx
                    }
                }
            }

            // 2. Deepest ancestor directory match.
            var best: (owner: FleetProjectItem, entry: FleetProjectItem, isWorktree: Bool, length: Int)?
            for project in projects {
                for wt in project.worktrees {
                    let wtNorm = normalizePath(wt.cwd)
                    if isDescendantPath(parent: wtNorm, child: targetCwd),
                       best == nil || wtNorm.count > best!.length {
                        best = (project, wt, true, wtNorm.count)
                    }
                }
                let projNorm = normalizePath(project.cwd)
                if isDescendantPath(parent: projNorm, child: targetCwd),
                   best == nil || projNorm.count > best!.length {
                    best = (project, project, false, projNorm.count)
                }
            }
            if let best,
               let ctx = contextFromProject(owner: best.owner, entry: best.entry, isWorktree: best.isWorktree, fallbackCommit: session.gitCommit) {
                return ctx
            }
        }

        if session.gitBranch != nil || session.gitStatus != nil || session.gitCommit != nil {
            return NativeChatGitContext(
                projectName: inferProjectName(from: session),
                worktreeName: session.worktreeName,
                gitBranch: session.gitBranch,
                gitStatus: session.gitStatus,
                gitCommit: session.gitCommit
            )
        }
        return nil
    }

    public static func formatGitTooltip(
        session: NativeChatSessionMetadata,
        git: NativeChatGitContext
    ) -> String {
        let projectPart: String?
        if let projectName = git.projectName, !projectName.isEmpty {
            if let wt = git.worktreeName, !wt.isEmpty {
                projectPart = "\(projectName) / \(wt)"
            } else {
                projectPart = projectName
            }
        } else {
            projectPart = git.worktreeName
        }
        let shortCommit = git.gitCommit.map { String($0.prefix(7)) }
        let workspacePart = (!session.workspaceLabel.isEmpty && session.workspaceLabel != projectPart)
            ? session.workspaceLabel
            : (!session.cwd.isEmpty && session.cwd != projectPart ? session.cwd : nil)
        return [
            projectPart,
            git.branchDisplayLabel,
            shortCommit,
            git.gitStatusLabel,
            workspacePart,
        ]
        .compactMap { part -> String? in
            guard let part, !part.isEmpty else { return nil }
            return part
        }
        .joined(separator: " · ")
    }

    public static func formatTitleTooltip(
        title: String,
        workspaceLabel: String?,
        cwd: String?
    ) -> String {
        var lines: [String] = []
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanTitle.isEmpty { lines.append(cleanTitle) }
        if let ws = workspaceLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !ws.isEmpty {
            lines.append(ws)
        }
        if let cwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines),
           !cwd.isEmpty,
           cwd != workspaceLabel?.trimmingCharacters(in: .whitespacesAndNewlines) {
            lines.append(cwd)
        }
        return lines.joined(separator: "\n")
    }

    /// Converts an absolute touched file path into a clean workspace-relative path when
    /// it falls inside `sessionCwd`, or returns a validated relative path unchanged.
    public static func relativeFilePath(_ rawPath: String, sessionCwd: String?) -> String? {
        let cleaned = rawPath
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        guard !cleaned.isEmpty else { return nil }

        if let sessionCwd, !sessionCwd.isEmpty {
            let normCwd = normalizePath(sessionCwd)
            if cleaned.hasPrefix("\(normCwd)/") {
                let rel = String(cleaned.dropFirst(normCwd.count + 1))
                return (try? DiffViewerRequestValidator.validateOptionalRelativePath(rel)) ?? nil
            }
        }
        if !cleaned.hasPrefix("/") {
            return (try? DiffViewerRequestValidator.validateOptionalRelativePath(cleaned)) ?? nil
        }
        return nil
    }

    private static func contextFromProject(
        owner: FleetProjectItem,
        entry: FleetProjectItem,
        isWorktree: Bool,
        fallbackCommit: String?
    ) -> NativeChatGitContext? {
        guard entry.isGitRepo || entry.gitBranch != nil || entry.gitStatus != nil else {
            return nil
        }
        return NativeChatGitContext(
            projectName: owner.name,
            worktreeName: isWorktree ? entry.name : nil,
            gitBranch: entry.gitBranch,
            gitStatus: entry.gitStatus,
            gitCommit: fallbackCommit
        )
    }

    private static func normalizePath(_ p: String) -> String {
        let unified = p.replacingOccurrences(of: "\\", with: "/")
        if unified.count > 1 {
            return unified.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
        }
        return unified
    }

    private static func isDescendantPath(parent: String, child: String) -> Bool {
        guard !parent.isEmpty, !child.isEmpty else { return false }
        if parent == "/" { return child.hasPrefix("/") }
        return child.hasPrefix("\(parent)/")
    }

    private static func inferProjectName(from session: NativeChatSessionMetadata) -> String? {
        let normCwd = normalizePath(session.cwd)
        if session.worktreeName != nil,
           let range = normCwd.range(of: "/.worktrees/", options: .backwards) {
            let mainPart = String(normCwd[..<range.lowerBound])
            if let base = mainPart.split(separator: "/").last, !base.isEmpty {
                return String(base)
            }
        }
        let source = normalizePath(session.workspaceLabel.isEmpty ? session.cwd : session.workspaceLabel)
        return source.split(separator: "/").last.map(String.init)
    }
}
