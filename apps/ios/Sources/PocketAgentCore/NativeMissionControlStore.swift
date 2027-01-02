import Combine
import Foundation

// MARK: - Native Agent Mission Control / Kanban Models (PA-393, Strictly In-Memory)

/// The three Kanban columns rendered by `NativeMissionControlView`.
public enum MissionControlColumn: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case needsYou
    case running
    case idleRecent

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .needsYou: return "Needs You"
        case .running: return "Running"
        case .idleRecent: return "Idle / Recent"
        }
    }

    public var compactTitle: String {
        switch self {
        case .needsYou: return "Needs You"
        case .running: return "Running"
        case .idleRecent: return "Idle"
        }
    }

    public var subtitle: String {
        switch self {
        case .needsYou: return "Pending tool approvals — pinned at top"
        case .running: return "Active turns & live work"
        case .idleRecent: return "Unread replies, live idle & recent"
        }
    }
}

public enum MissionControlCardKind: String, Codable, Equatable, Hashable, Sendable {
    case codingSession
    case terminalSession
    case pocketAgent

    public var shortLabel: String {
        switch self {
        case .codingSession: return "Coding"
        case .terminalSession: return "Terminal"
        case .pocketAgent: return "Pocket Agent"
        }
    }

    public var approvalAgentKind: NativeApprovalAgentKind {
        self == .pocketAgent ? .pocket : .coding
    }
}

public enum MissionControlError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case unauthorized
    case crossOriginRedirectRefused
    case serverError(statusCode: Int, message: String)
    case networkError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to view Agent Mission Control."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .unauthorized:
            return "Sign in required to load active agents."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .serverError(let statusCode, let message):
            return message.isEmpty ? "Server returned HTTP \(statusCode)." : message
        case .networkError(let message):
            return message.isEmpty ? "Could not reach your PocketAgent server." : message
        }
    }
}

/// One card on the 120 Hz Native Mission Control Kanban board (coding agent session,
/// raw PTY terminal session, or Pocket Agent chat). Strictly memory-only.
public struct MissionControlCard: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: MissionControlCardKind
    public let itemID: String
    public let hostID: String?
    public let hostLabel: String?
    public let title: String
    public let agentID: String?
    public let agentDisplayName: String
    public let projectName: String?
    public let workspaceLabel: String
    public let gitBranch: String?
    public let cwd: String?
    public let model: String?
    public let transport: FleetSessionTransport?
    public let isLive: Bool
    public let isBusy: Bool
    public let isResuming: Bool
    public let busySinceMs: Int64?
    public let updatedAtMs: Int64
    public let awaitingApproval: Bool
    public let pendingApprovalsCount: Int
    public let pendingApprovalID: String?
    public let approvalToolName: String?
    public let approvalInputPreview: String?
    /// Fail-closed (`false` by default): inline Allow is strictly disabled unless
    /// full approval tool/input details were loaded and are not truncated/questions.
    public let isApprovalPreviewLoaded: Bool
    public let isApprovalInputTruncated: Bool
    public let approvalInputTotalChars: Int?
    public let approvalHasQuestions: Bool
    /// Active `browser_help_request` waiting on a human takeover in the shared Chromium (PA-400).
    public let pendingBrowserHelpID: String?
    public let pendingBrowserID: String?
    public let pendingBrowserHelpReason: String?
    public let unread: Bool
    public let pinned: Bool
    public let adopted: Bool
    public let skipPermissionsEnabled: Bool

    public init(
        kind: MissionControlCardKind,
        itemID: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        title: String,
        agentID: String? = nil,
        agentDisplayName: String,
        projectName: String? = nil,
        workspaceLabel: String = "",
        gitBranch: String? = nil,
        cwd: String? = nil,
        model: String? = nil,
        transport: FleetSessionTransport? = nil,
        isLive: Bool = true,
        isBusy: Bool = false,
        isResuming: Bool = false,
        busySinceMs: Int64? = nil,
        updatedAtMs: Int64 = 0,
        awaitingApproval: Bool = false,
        pendingApprovalsCount: Int = 0,
        pendingApprovalID: String? = nil,
        approvalToolName: String? = nil,
        approvalInputPreview: String? = nil,
        isApprovalPreviewLoaded: Bool = false,
        isApprovalInputTruncated: Bool = false,
        approvalInputTotalChars: Int? = nil,
        approvalHasQuestions: Bool = false,
        pendingBrowserHelpID: String? = nil,
        pendingBrowserID: String? = nil,
        pendingBrowserHelpReason: String? = nil,
        unread: Bool = false,
        pinned: Bool = false,
        adopted: Bool = false,
        skipPermissionsEnabled: Bool = false
    ) {
        self.id = "\(hostID ?? "local"):\(kind.rawValue):\(itemID)"
        self.kind = kind
        self.itemID = itemID
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.title = title
        self.agentID = agentID
        self.agentDisplayName = agentDisplayName
        self.projectName = projectName
        self.workspaceLabel = workspaceLabel
        self.gitBranch = gitBranch
        self.cwd = cwd
        self.model = model
        self.transport = transport
        self.isLive = isLive
        self.isBusy = isBusy
        self.isResuming = isResuming
        self.busySinceMs = busySinceMs
        self.updatedAtMs = updatedAtMs
        self.awaitingApproval = awaitingApproval || pendingApprovalsCount > 0
        self.pendingApprovalsCount = max(pendingApprovalsCount, self.awaitingApproval ? 1 : 0)
        self.pendingApprovalID = pendingApprovalID
        self.approvalToolName = approvalToolName
        self.approvalInputPreview = approvalInputPreview
        self.isApprovalPreviewLoaded = isApprovalPreviewLoaded
        self.isApprovalInputTruncated = isApprovalInputTruncated
        self.approvalInputTotalChars = approvalInputTotalChars
        self.approvalHasQuestions = approvalHasQuestions
        self.pendingBrowserHelpID = pendingBrowserHelpID
        self.pendingBrowserID = pendingBrowserID
        self.pendingBrowserHelpReason = pendingBrowserHelpReason
        self.unread = unread
        self.pinned = pinned
        self.adopted = adopted
        self.skipPermissionsEnabled = skipPermissionsEnabled
    }

    public var displayTitle: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? agentDisplayName : trimmed
    }

    /// Canonical Kanban bucket:
    /// 1. `needsYou` — any pending approval (always highest priority)
    /// 2. `running` — actively mid-turn or resuming
    /// 3. `idleRecent` — unread finished turns, live idle sessions, and recent chats
    public var column: MissionControlColumn {
        if awaitingApproval || pendingApprovalsCount > 0 {
            return .needsYou
        }
        if isBusy || isResuming {
            return .running
        }
        return .idleRecent
    }

    public var fullWebHashRoute: String {
        switch kind {
        case .codingSession, .terminalSession:
            return FastPathRouteBuilder.sessionHash(sessionID: itemID, hostID: hostID)
        case .pocketAgent:
            return FastPathRouteBuilder.plannerChatHash(chatID: itemID, hostID: hostID)
        }
    }

    /// Thresholds below which a non-truncated approval preview renders completely
    /// unclipped on the card without requiring expansion into the scrollable viewer.
    public static let collapsedPreviewMaxChars = 120
    public static let collapsedPreviewMaxLines = 3

    public var canDecideDirectly: Bool {
        guard awaitingApproval, let id = pendingApprovalID else { return false }
        return !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Stable key binding UI expansion and approval decisions to the exact
    /// `(card.id, pendingApprovalID)` pair so a background poll swapping in a new
    /// approval resets expansion state and invalidates stale taps.
    public var approvalBindingKey: String? {
        guard let id = pendingApprovalID?.trimmingCharacters(in: .whitespacesAndNewlines),
              !id.isEmpty else {
            return nil
        }
        return "\(self.id)::\(id)"
    }

    /// True when the server/parser truncated the tool input (e.g. > 16 KiB) or
    /// reported a larger total length than what is present in `approvalInputPreview`.
    public var hasHiddenOrTruncatedInput: Bool {
        if isApprovalInputTruncated { return true }
        if let total = approvalInputTotalChars {
            let previewLen = approvalInputPreview?.count ?? 0
            if total > previewLen { return true }
        }
        return false
    }

    /// Number of lines in `approvalInputPreview` (0 when empty/nil).
    public var approvalInputLineCount: Int {
        guard let preview = approvalInputPreview, !preview.isEmpty else { return 0 }
        return preview.components(separatedBy: .newlines).count
    }

    /// True when the approval preview is long or multi-line enough that the collapsed
    /// card hides part of it. The user must expand the card's scrollable full-input
    /// view (`isInputExpanded == true`) before inline Allow unlocks.
    public var approvalPreviewNeedsExpansion: Bool {
        guard let preview = approvalInputPreview, !preview.isEmpty else { return false }
        return preview.count > Self.collapsedPreviewMaxChars
            || approvalInputLineCount > Self.collapsedPreviewMaxLines
    }

    /// Strict fail-closed safety invariant: never allows inline Approve without loaded,
    /// complete, non-question, fully visible approval details.
    /// When `approvalPreviewNeedsExpansion` is `true`, callers must pass
    /// `isInputExpanded: true` only while the unclipped scrollable full input is shown.
    public var allowsInlineApproval: Bool {
        allowsInlineApproval(isInputExpanded: false)
    }

    public func allowsInlineApproval(isInputExpanded: Bool) -> Bool {
        guard canDecideDirectly,
              isApprovalPreviewLoaded,
              !approvalHasQuestions,
              !hasHiddenOrTruncatedInput else {
            return false
        }
        if approvalPreviewNeedsExpansion {
            return isInputExpanded
        }
        return true
    }

    public var decisionTarget: ApprovalDecisionTarget? {
        guard let approvalID = pendingApprovalID else { return nil }
        switch kind {
        case .codingSession, .terminalSession:
            return .session(sessionID: itemID, approvalID: approvalID, hostID: hostID)
        case .pocketAgent:
            return .planner(chatID: itemID, approvalID: approvalID, hostID: hostID)
        }
    }

    public var canStop: Bool {
        switch kind {
        case .codingSession, .terminalSession:
            return isLive
        case .pocketAgent:
            return isBusy || awaitingApproval
        }
    }

    public var stopVerb: String {
        if kind == .terminalSession && adopted {
            return "Detach"
        }
        if kind == .pocketAgent {
            return "Interrupt"
        }
        return "Stop"
    }

    public var nativeChatTarget: FastPathTargetSelection? {
        switch kind {
        case .codingSession:
            return .codingSession(
                sessionID: itemID,
                hostID: hostID,
                title: displayTitle,
                agentDisplayName: agentDisplayName,
                cwd: cwd,
                isLive: isLive,
                skipPermissionsEnabled: skipPermissionsEnabled
            )
        case .pocketAgent:
            return .plannerChat(
                chatID: itemID,
                hostID: hostID,
                title: displayTitle,
                workspaceName: agentDisplayName,
                skipToolApprovalsEnabled: skipPermissionsEnabled
            )
        case .terminalSession:
            return nil
        }
    }

    public var nativeTerminalTarget: FastPathTargetSelection? {
        guard kind == .terminalSession else { return nil }
        return .terminalSession(
            sessionID: itemID,
            hostID: hostID,
            title: displayTitle,
            agentDisplayName: agentDisplayName,
            cwd: cwd,
            isLive: isLive,
            adopted: adopted,
            skipPermissionsEnabled: skipPermissionsEnabled
        )
    }

    public var browserHelpOpenRequest: NativeBrowserOpenRequest? {
        guard let browserID = pendingBrowserID,
              NativeBrowserIDValidator.isValid(browserID) else {
            return nil
        }
        return NativeBrowserOpenRequest(
            browserID: browserID,
            hostID: hostID,
            hostLabel: hostLabel,
            label: displayTitle,
            initialHelpID: pendingBrowserHelpID,
            initialHelpReason: pendingBrowserHelpReason,
            initialChatID: kind == .pocketAgent ? itemID : nil,
            initialChatTitle: displayTitle
        )
    }

    public var diffViewerRequest: DiffViewerOpenRequest? {
        guard NativeChromeValidator.isValidOpaqueID(itemID) else { return nil }
        let safeHost = hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        switch kind {
        case .codingSession:
            return DiffViewerOpenRequest(
                sessionId: itemID,
                hostId: safeHost,
                kind: .session,
                initialTab: .diff,
                transport: .structured
            )
        case .terminalSession:
            return DiffViewerOpenRequest(
                sessionId: itemID,
                hostId: safeHost,
                kind: .session,
                initialTab: .diff,
                transport: .terminal
            )
        case .pocketAgent:
            return DiffViewerOpenRequest(
                sessionId: itemID,
                hostId: safeHost,
                kind: .plannerChat,
                initialTab: .artifacts
            )
        }
    }

    /// Formats the live elapsed duration for a running turn (`0:42`, `4m 12s`, `1h 05m`).
    public func formattedElapsed(now: Date = Date()) -> String? {
        guard let sinceMs = busySinceMs, sinceMs > 0 else { return nil }
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let deltaSec = max(0, (nowMs - sinceMs) / 1000)
        if deltaSec < 60 {
            return "\(deltaSec)s"
        }
        let mins = deltaSec / 60
        let remSec = deltaSec % 60
        if mins < 60 {
            return "\(mins)m \(String(format: "%02d", remSec))s"
        }
        let hours = mins / 60
        let remMin = mins % 60
        if hours < 24 {
            return "\(hours)h \(String(format: "%02d", remMin))m"
        }
        return "\(hours / 24)d \(hours % 24)h"
    }

    /// Formats a compact relative timestamp (`just now`, `3m ago`, `2h ago`, `1d ago`).
    public func formattedRelativeUpdated(now: Date = Date()) -> String? {
        guard updatedAtMs > 0 else { return nil }
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let deltaSec = max(0, (nowMs - updatedAtMs) / 1000)
        if deltaSec < 60 { return "just now" }
        if deltaSec < 3600 { return "\(deltaSec / 60)m ago" }
        if deltaSec < 86_400 { return "\(deltaSec / 3600)h ago" }
        return "\(deltaSec / 86_400)d ago"
    }
}

public struct MissionControlSnapshot: Equatable, Sendable {
    public let hosts: [FleetHostItem]
    public let cards: [MissionControlCard]
    public let partialWarnings: [String]
    public let refreshedAt: Date

    public init(
        hosts: [FleetHostItem] = [],
        cards: [MissionControlCard] = [],
        partialWarnings: [String] = [],
        refreshedAt: Date = Date()
    ) {
        self.hosts = hosts
        self.cards = cards
        self.partialWarnings = partialWarnings
        self.refreshedAt = refreshedAt
    }
}

// MARK: - Pure Bucketing & Filtering Engine (Foundation-Only)

public struct MissionControlBuckets: Equatable, Sendable {
    public let needsYou: [MissionControlCard]
    public let running: [MissionControlCard]
    public let idleRecent: [MissionControlCard]

    public init(
        needsYou: [MissionControlCard] = [],
        running: [MissionControlCard] = [],
        idleRecent: [MissionControlCard] = []
    ) {
        self.needsYou = needsYou
        self.running = running
        self.idleRecent = idleRecent
    }

    public func cards(for column: MissionControlColumn) -> [MissionControlCard] {
        switch column {
        case .needsYou: return needsYou
        case .running: return running
        case .idleRecent: return idleRecent
        }
    }

    public var totalCount: Int {
        needsYou.count + running.count + idleRecent.count
    }

    public var preferredInitialColumn: MissionControlColumn {
        if !needsYou.isEmpty { return .needsYou }
        if !running.isEmpty { return .running }
        return .idleRecent
    }
}

public enum MissionControlBucketer {
    public static let maxIdleRecentCards = 30

    public static func bucket(
        cards: [MissionControlCard],
        hostFilterID: String? = nil,
        searchQuery: String = "",
        includeTerminals: Bool = true
    ) -> MissionControlBuckets {
        let trimmedQuery = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        let filtered = cards.filter { card in
            if !includeTerminals && card.kind == .terminalSession {
                return false
            }
            if let hostFilterID, !hostFilterID.isEmpty, card.hostID != hostFilterID {
                return false
            }
            if !trimmedQuery.isEmpty {
                let haystack = [
                    card.displayTitle,
                    card.agentDisplayName,
                    card.projectName ?? "",
                    card.workspaceLabel,
                    card.gitBranch ?? "",
                    card.model ?? "",
                    card.hostLabel ?? "",
                    card.approvalToolName ?? "",
                ].joined(separator: " ").lowercased()
                if !haystack.contains(trimmedQuery) {
                    return false
                }
            }
            return true
        }

        var needsYou: [MissionControlCard] = []
        var running: [MissionControlCard] = []
        var idleRecent: [MissionControlCard] = []

        for card in filtered {
            switch card.column {
            case .needsYou:
                needsYou.append(card)
            case .running:
                running.append(card)
            case .idleRecent:
                idleRecent.append(card)
            }
        }

        // Needs You: pinned approvals first, then newest activity first.
        needsYou.sort { lhs, rhs in
            if lhs.pinned != rhs.pinned { return lhs.pinned }
            if lhs.pendingApprovalsCount != rhs.pendingApprovalsCount {
                return lhs.pendingApprovalsCount > rhs.pendingApprovalsCount
            }
            return lhs.updatedAtMs > rhs.updatedAtMs
        }

        // Running: pinned first, then longest-running or most recent turn start.
        running.sort { lhs, rhs in
            if lhs.pinned != rhs.pinned { return lhs.pinned }
            let lhsStart = lhs.busySinceMs ?? lhs.updatedAtMs
            let rhsStart = rhs.busySinceMs ?? rhs.updatedAtMs
            return lhsStart > rhsStart
        }

        // Idle / Recent: unread finished turns first, then live idle, then recent history.
        idleRecent.sort { lhs, rhs in
            if lhs.unread != rhs.unread { return lhs.unread }
            if lhs.pinned != rhs.pinned { return lhs.pinned }
            if lhs.isLive != rhs.isLive { return lhs.isLive }
            return lhs.updatedAtMs > rhs.updatedAtMs
        }

        if idleRecent.count > maxIdleRecentCards {
            idleRecent = Array(idleRecent.prefix(maxIdleRecentCards))
        }

        return MissionControlBuckets(
            needsYou: needsYou,
            running: running,
            idleRecent: idleRecent
        )
    }
}

// MARK: - Service Protocol & Multi-Host Authenticated Client

public protocol NativeMissionControlService: Sendable {
    func fetchBoardSnapshot(
        profile: ServerProfile,
        knownHosts: [FleetHostItem]
    ) async throws -> MissionControlSnapshot

    func resolveApproval(
        profile: ServerProfile,
        card: MissionControlCard,
        expectedApprovalID: String,
        allow: Bool
    ) async -> AttentionApprovalActionOutcome

    func stopCard(
        profile: ServerProfile,
        card: MissionControlCard
    ) async throws
}

// MARK: - Wire DTOs

private struct MissionHubHostsDTO: Decodable {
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

private struct MissionSessionsDTO: Decodable {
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
        let resuming: Bool?
        let createdAt: Int64?
        let startedAt: Int64?
        let lastTurnEndedAt: Int64?
        let lastActivityAt: Int64?
        let pendingApprovalsCount: Int?
        let pendingApprovalId: String?
        let unread: Bool?
        let skipPermissionsEnabled: Bool?
        let model: String?
        let adopted: Bool?
        let adoptTargetId: String?
        let gitBranch: String?
        let cronJobId: String?
        let plannerChatId: String?
    }
    let sessions: [SessionDTO]
}

private struct MissionPlannerChatsDTO: Decodable {
    struct ChatDTO: Decodable {
        let id: String
        let parentChatId: String?
        let cronJobId: String?
        let workspaceId: String?
        let workspaceName: String?
        let title: String?
        let lastModelId: String?
        let createdAt: Int64?
        let lastActivityAt: Int64?
        let skipToolApprovalsEnabled: Bool?
        let busy: Bool?
        let awaitingApproval: Bool?
        let pendingApprovalId: String?
        let unread: Bool?
        let pinned: Bool?
    }
    let chats: [ChatDTO]
}

private struct MissionProjectsDTO: Decodable {
    struct ChatDTO: Decodable {
        let sessionId: String?
        let conversationId: String?
        let pinned: Bool?
    }
    struct ProjectDTO: Decodable {
        let cwd: String
        let name: String
        let gitBranch: String?
        let chats: [ChatDTO]?
        let worktrees: [ProjectDTO]?
    }
    let projects: [ProjectDTO]
}

private struct MissionErrorEnvelopeDTO: Decodable {
    struct Body: Decodable {
        let code: String?
        let message: String?
    }
    let error: Body?
}

/// Origin-scoped, cookie-authenticated Mission Control client supporting both
/// standalone servers and multi-host Hub fleets (`FreeDev` + `PaidRelease`).
public final class NativeMissionControlClient: NativeMissionControlService, @unchecked Sendable {
    public static let maxConcurrentHubHosts = 12
    public static let maxApprovalEnrichments = 8

    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func fetchBoardSnapshot(
        profile: ServerProfile,
        knownHosts: [FleetHostItem] = []
    ) async throws -> MissionControlSnapshot {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)

        var hosts = knownHosts
        var targets: [(hostID: String?, hostLabel: String?)] = []
        var warnings: [String] = []

        if profile.kind == .hub {
            if let hostsReq = NativeFleetRequestBuilder.hubHostsRequest(
                baseURLString: normalized,
                cookieHeader: cookieHeader
            ) {
                let (data, _) = try await perform(hostsReq, originGuard: originGuard)
                if let decoded = try? JSONDecoder().decode(MissionHubHostsDTO.self, from: data) {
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
            let onlineHosts = hosts.filter { $0.enabled && $0.online }.prefix(Self.maxConcurrentHubHosts)
            targets = onlineHosts.map { ($0.id, $0.label) }
            if targets.isEmpty {
                return MissionControlSnapshot(
                    hosts: hosts,
                    cards: [],
                    partialWarnings: hosts.isEmpty ? [] : ["All Hub hosts are currently offline."],
                    refreshedAt: Date()
                )
            }
        } else {
            targets = [(nil, nil)]
        }

        // Fan out concurrently across standalone or all online Hub hosts.
        var collectedCards: [MissionControlCard] = []
        try await withThrowingTaskGroup(of: (cards: [MissionControlCard], warning: String?).self) { group in
            for target in targets {
                group.addTask {
                    try await self.fetchHostCards(
                        baseURLString: normalized,
                        hostID: target.hostID,
                        hostLabel: target.hostLabel,
                        cookieHeader: cookieHeader,
                        originGuard: originGuard
                    )
                }
            }
            for try await outcome in group {
                collectedCards.append(contentsOf: outcome.cards)
                if let warning = outcome.warning {
                    warnings.append(warning)
                }
            }
        }

        // Enrich pending approvals with bounded command/tool previews (fail-closed).
        collectedCards = await enrichPendingApprovalCards(
            collectedCards,
            baseURLString: normalized,
            cookieHeader: cookieHeader,
            originGuard: originGuard
        )

        // Annotate Hub host running/approval counts from the fresh board snapshot.
        if profile.kind == .hub && !hosts.isEmpty {
            var runningByHost: [String: Int] = [:]
            var approvalByHost: [String: Int] = [:]
            for card in collectedCards {
                guard let hid = card.hostID else { continue }
                if card.column == .needsYou {
                    approvalByHost[hid, default: 0] += max(1, card.pendingApprovalsCount)
                } else if card.column == .running {
                    runningByHost[hid, default: 0] += 1
                }
            }
            hosts = hosts.map { h in
                FleetHostItem(
                    id: h.id,
                    label: h.label,
                    baseUrl: h.baseUrl,
                    enabled: h.enabled,
                    isDefault: h.isDefault,
                    online: h.online,
                    version: h.version,
                    error: h.error,
                    runningCount: runningByHost[h.id] ?? 0,
                    pendingApprovalsCount: approvalByHost[h.id] ?? 0
                )
            }
        }

        return MissionControlSnapshot(
            hosts: hosts,
            cards: collectedCards,
            partialWarnings: warnings,
            refreshedAt: Date()
        )
    }

    public func resolveApproval(
        profile: ServerProfile,
        card: MissionControlCard,
        expectedApprovalID: String,
        allow: Bool
    ) async -> AttentionApprovalActionOutcome {
        let trimmedExpected = expectedApprovalID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedExpected.isEmpty,
              let approvalID = card.pendingApprovalID,
              approvalID == trimmedExpected,
              let target = card.decisionTarget else {
            return .staleGeneration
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
            return .requiresInApp(route: card.fullWebHashRoute)
        default:
            return .failed("Server returned HTTP \(statusCode).")
        }
    }

    public func stopCard(
        profile: ServerProfile,
        card: MissionControlCard
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        let req: URLRequest?
        switch card.kind {
        case .codingSession, .terminalSession:
            req = NativeFleetRequestBuilder.stopSessionRequest(
                baseURLString: normalized,
                hostID: card.hostID,
                sessionID: card.itemID,
                cookieHeader: cookieHeader
            )
        case .pocketAgent:
            req = NativeFleetRequestBuilder.interruptPlannerChatRequest(
                baseURLString: normalized,
                hostID: card.hostID,
                chatID: card.itemID,
                cookieHeader: cookieHeader
            )
        }
        guard let req else {
            throw MissionControlError.notConfigured
        }
        _ = try await perform(req, originGuard: originGuard)
    }

    // MARK: - Internal Helpers

    private func fetchHostCards(
        baseURLString: String,
        hostID: String?,
        hostLabel: String?,
        cookieHeader: String,
        originGuard: OriginGuard
    ) async throws -> (cards: [MissionControlCard], warning: String?) {
        async let sessionsDTO = fetchOptional(
            NativeFleetRequestBuilder.sessionsRequest(
                baseURLString: baseURLString,
                hostID: hostID,
                cookieHeader: cookieHeader
            ),
            as: MissionSessionsDTO.self,
            originGuard: originGuard
        )
        async let chatsDTO = fetchOptional(
            NativeFleetRequestBuilder.plannerChatsRequest(
                baseURLString: baseURLString,
                hostID: hostID,
                cookieHeader: cookieHeader
            ),
            as: MissionPlannerChatsDTO.self,
            originGuard: originGuard
        )
        async let projectsDTO = fetchOptional(
            NativeFleetRequestBuilder.projectsRequest(
                baseURLString: baseURLString,
                hostID: hostID,
                cookieHeader: cookieHeader
            ),
            as: MissionProjectsDTO.self,
            originGuard: originGuard
        )

        let sessions = try await sessionsDTO
        let chats = try await chatsDTO
        let projects = try await projectsDTO

        if sessions == nil && chats == nil {
            let label = hostLabel ?? "Server"
            return ([], "\(label): could not fetch active sessions.")
        }

        var projectContextByCwd: [String: (name: String, branch: String?)] = [:]
        var pinnedSessionIDs: Set<String> = []
        var pinnedConversationIDs: Set<String> = []
        if let projectList = projects?.projects {
            Self.indexProjects(
                projectList,
                contextByCwd: &projectContextByCwd,
                pinnedSessionIDs: &pinnedSessionIDs,
                pinnedConversationIDs: &pinnedConversationIDs
            )
        }

        let annotatedSessions: [(row: MissionSessionsDTO.SessionDTO, pinned: Bool)] =
            (sessions?.sessions ?? []).map { row in
                let isPinned = pinnedSessionIDs.contains(row.id)
                    || (row.agentSessionId.map { pinnedConversationIDs.contains($0) } ?? false)
                return (row: row, pinned: isPinned)
            }
        let representativeSessions = NativeFleetClient.deduplicateByRepresentative(
            annotatedSessions,
            groupKey: { entry in
                NativeFleetClient.sessionGroupKey(
                    hostID: hostID,
                    conversationID: entry.row.agentSessionId,
                    adopted: entry.row.adopted ?? false,
                    adoptTargetID: entry.row.adoptTargetId
                )
            },
            isActive: { entry in
                NativeFleetClient.isActiveSessionStatus(
                    entry.row.status ?? "running",
                    isResuming: entry.row.resuming ?? false
                )
            },
            updatedAtMs: { entry in
                entry.row.lastActivityAt ?? entry.row.startedAt ?? entry.row.createdAt ?? 0
            },
            tieBreakerID: { $0.row.id },
            merge: { winner, group in
                (row: winner.row, pinned: winner.pinned || group.contains(where: { $0.pinned }))
            }
        )

        let plannerChats = chats?.chats ?? []
        let plannerChatByID = Dictionary(
            uniqueKeysWithValues: plannerChats.map { ($0.id, $0) }
        )
        let scheduledPlannerChatIDs: Set<String> = Set(
            plannerChats.compactMap { chat in
                var cur: MissionPlannerChatsDTO.ChatDTO? = chat
                var seen = Set<String>()
                while let node = cur {
                    if let cron = node.cronJobId, !cron.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        return chat.id
                    }
                    guard seen.insert(node.id).inserted,
                          let parentID = node.parentChatId,
                          !parentID.isEmpty else {
                        break
                    }
                    cur = plannerChatByID[parentID]
                }
                return nil
            }
        )

        var cards: [MissionControlCard] = []

        for (row, isPinned) in representativeSessions {
            if let cron = row.cronJobId, !cron.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                continue
            }
            if let plannerID = row.plannerChatId, scheduledPlannerChatIDs.contains(plannerID) {
                continue
            }

            let status = row.status ?? "running"
            let isLive = status == "running" || status == "starting"
            let isResuming = row.resuming ?? false
            // Exclude long-dead terminal/exited sessions unless live or resuming; keep recent finished structured sessions.
            let transport = FleetSessionTransport(rawValue: row.transport ?? "") ?? .structured
            let isTerminal = transport == .terminal || row.agent == "shell" || (row.adopted ?? false)
            if !isLive && !isResuming && isTerminal {
                continue
            }

            let cwd = row.cwd ?? ""
            let projCtx = projectContextByCwd[cwd]
            let pendingCount = max(0, row.pendingApprovalsCount ?? 0)
            let isBusy = isLive && ((row.busy ?? false) || row.busySince != nil || status == "starting")
            let busySince = isBusy ? (row.busySince ?? row.startedAt ?? row.createdAt) : nil
            let updatedAt = row.lastActivityAt ?? row.lastTurnEndedAt ?? row.startedAt ?? row.createdAt ?? 0

            cards.append(MissionControlCard(
                kind: isTerminal ? .terminalSession : .codingSession,
                itemID: row.id,
                hostID: hostID,
                hostLabel: hostLabel,
                title: row.title ?? row.agentDisplayName ?? row.agent ?? "Session",
                agentID: row.agent,
                agentDisplayName: row.agentDisplayName ?? row.agent ?? "Agent",
                projectName: projCtx?.name,
                workspaceLabel: row.workspaceLabel ?? "",
                gitBranch: row.gitBranch ?? projCtx?.branch,
                cwd: cwd.isEmpty ? nil : cwd,
                model: row.model,
                transport: transport,
                isLive: isLive,
                isBusy: isBusy,
                isResuming: isResuming,
                busySinceMs: busySince,
                updatedAtMs: updatedAt,
                awaitingApproval: pendingCount > 0,
                pendingApprovalsCount: pendingCount,
                pendingApprovalID: row.pendingApprovalId,
                unread: row.unread ?? false,
                pinned: isPinned,
                adopted: row.adopted ?? false,
                skipPermissionsEnabled: row.skipPermissionsEnabled ?? false
            ))
        }

        for row in plannerChats {
            if scheduledPlannerChatIDs.contains(row.id) {
                continue
            }

            let awaiting = row.awaitingApproval ?? false
            let busy = row.busy ?? false
            let unread = row.unread ?? false
            let updatedAt = row.lastActivityAt ?? row.createdAt ?? 0

            cards.append(MissionControlCard(
                kind: .pocketAgent,
                itemID: row.id,
                hostID: hostID,
                hostLabel: hostLabel,
                title: (row.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                    ? row.title!
                    : (row.workspaceName ?? "Pocket Agent"),
                agentID: row.workspaceId,
                agentDisplayName: row.workspaceName ?? "Pocket Agent",
                projectName: row.workspaceName,
                workspaceLabel: row.workspaceName ?? "Pocket Agent",
                model: row.lastModelId,
                transport: nil,
                isLive: busy || awaiting || unread,
                isBusy: busy,
                busySinceMs: busy ? updatedAt : nil,
                updatedAtMs: updatedAt,
                awaitingApproval: awaiting,
                pendingApprovalsCount: awaiting ? 1 : 0,
                pendingApprovalID: row.pendingApprovalId,
                unread: unread,
                pinned: row.pinned ?? false,
                adopted: false,
                skipPermissionsEnabled: row.skipToolApprovalsEnabled ?? false
            ))
        }

        return (cards, nil)
    }

    private func enrichPendingApprovalCards(
        _ cards: [MissionControlCard],
        baseURLString: String,
        cookieHeader: String,
        originGuard: OriginGuard
    ) async -> [MissionControlCard] {
        var result = cards
        var budget = Self.maxApprovalEnrichments

        for idx in result.indices where budget > 0 {
            let card = result[idx]
            guard card.awaitingApproval, !card.isApprovalPreviewLoaded else {
                continue
            }

            let trimmedApprovalID = card.pendingApprovalID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

            // Pocket Agent `browser_help_request` sets `awaitingApproval == true` with
            // `pendingApprovalID == nil`. Enrich from `/history` so Mission Control shows
            // an inline native browser takeover card (PA-400).
            if trimmedApprovalID.isEmpty {
                guard card.kind == .pocketAgent, card.pendingBrowserID == nil else { continue }
                budget -= 1
                guard let histReq = NativeChatRequestBuilder.plannerHistoryRequest(
                    baseURLString: baseURLString,
                    hostID: card.hostID,
                    chatID: card.itemID,
                    cookieHeader: cookieHeader
                ),
                      let (data, _) = try? await perform(histReq, originGuard: originGuard),
                      let events = try? NativeChatEventParser.parseHistoryResponse(data: data),
                      let help = Self.findPendingBrowserHelp(in: events) else {
                    continue
                }
                result[idx] = MissionControlCard(
                    kind: card.kind,
                    itemID: card.itemID,
                    hostID: card.hostID,
                    hostLabel: card.hostLabel,
                    title: card.title,
                    agentID: card.agentID,
                    agentDisplayName: card.agentDisplayName,
                    projectName: card.projectName,
                    workspaceLabel: card.workspaceLabel,
                    gitBranch: card.gitBranch,
                    cwd: card.cwd,
                    model: card.model,
                    transport: card.transport,
                    isLive: card.isLive,
                    isBusy: card.isBusy,
                    isResuming: card.isResuming,
                    busySinceMs: card.busySinceMs,
                    updatedAtMs: card.updatedAtMs,
                    awaitingApproval: card.awaitingApproval,
                    pendingApprovalsCount: card.pendingApprovalsCount,
                    pendingApprovalID: nil,
                    pendingBrowserHelpID: help.id,
                    pendingBrowserID: help.browserID,
                    pendingBrowserHelpReason: help.reason,
                    unread: card.unread,
                    pinned: card.pinned,
                    adopted: card.adopted,
                    skipPermissionsEnabled: card.skipPermissionsEnabled
                )
                continue
            }

            let expectedApprovalID = trimmedApprovalID
            budget -= 1

            let matched: NativeChatApprovalRequest?
            switch card.kind {
            case .codingSession, .terminalSession:
                guard let permReq = NativeChatRequestBuilder.sessionPermissionsRequest(
                    baseURLString: baseURLString,
                    hostID: card.hostID,
                    sessionID: card.itemID,
                    cookieHeader: cookieHeader
                ),
                      let (data, _) = try? await perform(permReq, originGuard: originGuard),
                      let perms = try? NativeChatEventParser.parsePendingPermissionsResponse(data: data) else {
                    continue
                }
                // Strict exact-ID match only: NEVER fall back to another pending request,
                // or a preview from request B could be shown while approving request A.
                matched = perms.first(where: { $0.id == expectedApprovalID })

            case .pocketAgent:
                guard let histReq = NativeChatRequestBuilder.plannerHistoryRequest(
                    baseURLString: baseURLString,
                    hostID: card.hostID,
                    chatID: card.itemID,
                    cookieHeader: cookieHeader
                ),
                      let (data, _) = try? await perform(histReq, originGuard: originGuard),
                      let events = try? NativeChatEventParser.parseHistoryResponse(data: data) else {
                    continue
                }
                matched = Self.findPendingApproval(in: events, exactApprovalID: expectedApprovalID)
            }

            guard let matched, matched.id == expectedApprovalID else { continue }
            result[idx] = MissionControlCard(
                kind: card.kind,
                itemID: card.itemID,
                hostID: card.hostID,
                hostLabel: card.hostLabel,
                title: card.title,
                agentID: card.agentID,
                agentDisplayName: card.agentDisplayName,
                projectName: card.projectName,
                workspaceLabel: card.workspaceLabel,
                gitBranch: card.gitBranch,
                cwd: card.cwd,
                model: card.model,
                transport: card.transport,
                isLive: card.isLive,
                isBusy: card.isBusy,
                isResuming: card.isResuming,
                busySinceMs: card.busySinceMs,
                updatedAtMs: card.updatedAtMs,
                awaitingApproval: card.awaitingApproval,
                pendingApprovalsCount: card.pendingApprovalsCount,
                pendingApprovalID: expectedApprovalID,
                approvalToolName: matched.displayName ?? matched.toolName,
                approvalInputPreview: matched.inputSummary,
                isApprovalPreviewLoaded: true,
                isApprovalInputTruncated: matched.isInputTruncated,
                approvalInputTotalChars: matched.inputTotalChars,
                approvalHasQuestions: matched.hasQuestions,
                unread: card.unread,
                pinned: card.pinned,
                adopted: card.adopted,
                skipPermissionsEnabled: card.skipPermissionsEnabled
            )
        }
        return result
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
        exactApprovalID: String
    ) -> NativeChatApprovalRequest? {
        guard !exactApprovalID.isEmpty else { return nil }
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
        // Exact ID match only — never fall back to another pending request.
        return unresolved.last(where: { $0.id == exactApprovalID })
    }

    private static func indexProjects(
        _ projects: [MissionProjectsDTO.ProjectDTO],
        contextByCwd: inout [String: (name: String, branch: String?)],
        pinnedSessionIDs: inout Set<String>,
        pinnedConversationIDs: inout Set<String>
    ) {
        for proj in projects {
            contextByCwd[proj.cwd] = (proj.name, proj.gitBranch)
            for chat in proj.chats ?? [] where chat.pinned == true {
                if let sid = chat.sessionId {
                    pinnedSessionIDs.insert(sid)
                }
                if let cid = chat.conversationId {
                    pinnedConversationIDs.insert(cid)
                }
            }
            if let worktrees = proj.worktrees {
                indexProjects(
                    worktrees,
                    contextByCwd: &contextByCwd,
                    pinnedSessionIDs: &pinnedSessionIDs,
                    pinnedConversationIDs: &pinnedConversationIDs
                )
            }
        }
    }

    private func authenticatedContext(
        for profile: ServerProfile
    ) async throws -> (normalized: String, originGuard: OriginGuard, cookieHeader: String) {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw MissionControlError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw MissionControlError.unauthorized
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
                throw MissionControlError.crossOriginRedirectRefused
            case .signedOut:
                throw MissionControlError.unauthorized
            default:
                throw MissionControlError.networkError(err.localizedDescription)
            }
        } catch {
            throw MissionControlError.networkError(error.localizedDescription)
        }

        if http.statusCode == 401 {
            throw MissionControlError.unauthorized
        }
        guard (200...299).contains(http.statusCode) else {
            let envelope = try? JSONDecoder().decode(MissionErrorEnvelopeDTO.self, from: data)
            throw MissionControlError.serverError(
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
        } catch let err as MissionControlError
            where err == .unauthorized || err == .crossOriginRedirectRefused {
            throw err
        } catch {
            return nil
        }
    }
}

// MARK: - Strictly In-Memory Store Driving `NativeMissionControlView`

@MainActor
public final class NativeMissionControlStore: ObservableObject {
    @Published public private(set) var hosts: [FleetHostItem] = []
    @Published public private(set) var allCards: [MissionControlCard] = []
    @Published public var selectedHostFilterID: String? = nil
    @Published public var searchQuery: String = ""
    @Published public var includeTerminals: Bool = true
    @Published public private(set) var isLoading: Bool = false
    @Published public private(set) var hasLoadedOnce: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var partialWarnings: [String] = []
    @Published public private(set) var requiresWebLogin: Bool = false
    @Published public private(set) var lastRefreshedAt: Date?
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var inFlightCardIDs: Set<String> = []

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeMissionControlService
    private var stateGeneration: UInt64 = 0
    private var activeRefreshToken: UInt64 = 0
    private var mutationVersion: UInt64 = 0

    public init(service: NativeMissionControlService) {
        self.service = service
    }

    public var buckets: MissionControlBuckets {
        guard !isLocked else { return MissionControlBuckets() }
        return MissionControlBucketer.bucket(
            cards: allCards,
            hostFilterID: selectedHostFilterID,
            searchQuery: searchQuery,
            includeTerminals: includeTerminals
        )
    }

    public var needsYouCards: [MissionControlCard] { buckets.needsYou }
    public var runningCards: [MissionControlCard] { buckets.running }
    public var idleRecentCards: [MissionControlCard] { buckets.idleRecent }

    public var totalNeedsYouCount: Int {
        guard !isLocked else { return 0 }
        return allCards.filter { $0.column == .needsYou }.count
    }

    public var totalRunningCount: Int {
        guard !isLocked else { return 0 }
        return allCards.filter { $0.column == .running }.count
    }

    // MARK: - Lifecycle & Privacy Wipes

    public func clearAll() {
        stateGeneration &+= 1
        activeRefreshToken &+= 1
        mutationVersion &+= 1
        hosts = []
        allCards = []
        selectedHostFilterID = nil
        searchQuery = ""
        isLoading = false
        hasLoadedOnce = false
        errorMessage = nil
        partialWarnings = []
        requiresWebLogin = false
        lastRefreshedAt = nil
        inFlightCardIDs = []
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

    // MARK: - Refresh

    public func refresh(
        for profile: ServerProfile?,
        knownHosts: [FleetHostItem] = [],
        silent: Bool = false
    ) async {
        guard AppLockPolicy.allowsMissionControlPresentation(isLocked: isLocked),
              AppLockPolicy.allowsMissionControlNetworkActivity(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            return
        }

        let capturedGen = stateGeneration
        activeRefreshToken &+= 1
        let myToken = activeRefreshToken
        let startMutationVersion = mutationVersion

        if !silent || !hasLoadedOnce {
            isLoading = true
        }
        errorMessage = nil
        requiresWebLogin = false

        do {
            let snapshot = try await service.fetchBoardSnapshot(
                profile: profile,
                knownHosts: knownHosts.isEmpty ? hosts : knownHosts
            )
            guard !isLocked, stateGeneration == capturedGen else { return }
            if activeRefreshToken == myToken {
                isLoading = false
            }
            guard activeRefreshToken == myToken, mutationVersion == startMutationVersion else {
                return
            }

            hosts = snapshot.hosts
            allCards = snapshot.cards
            partialWarnings = snapshot.partialWarnings
            hasLoadedOnce = true
            lastRefreshedAt = snapshot.refreshedAt
            if let filter = selectedHostFilterID, !hosts.contains(where: { $0.id == filter }) {
                selectedHostFilterID = nil
            }
        } catch let err as MissionControlError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen, activeRefreshToken == myToken else { return }
            clearAll()
            requiresWebLogin = true
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == capturedGen, activeRefreshToken == myToken else { return }
            isLoading = false
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Explicit Human Actions (Never Auto-Approve, Always Confirm Stop)

    /// Resolves a pending tool approval strictly on explicit human tap, bound to the
    /// exact `expectedApprovalID` that was rendered on the card.
    ///
    /// Safety invariants:
    /// - Zero timers; never auto-approves (`explicitUserAction` must be `true`).
    /// - Refuses (reloads board, sends zero network action) if the card's current
    ///   `pendingApprovalID` differs from `expectedApprovalID` (e.g. a background
    ///   poll swapped in a different request between render and tap).
    /// - Refuses inline Allow unless the full tool input was visible (`allowsInlineApproval(isInputExpanded:)`).
    /// - HTTP 409 returns `.requiresInApp(route:)`.
    @discardableResult
    public func resolveApproval(
        cardID: String,
        expectedApprovalID: String,
        allow: Bool,
        explicitUserAction: Bool,
        isInputExpanded: Bool = false,
        profile: ServerProfile?
    ) async -> AttentionApprovalActionOutcome {
        guard explicitUserAction else {
            return .requiresExplicitUserAction
        }
        guard !isLocked, AppLockPolicy.allowsMissionControlApprovalDecision(isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard let profile else {
            return .failed("No active server configured.")
        }
        let trimmedExpectedID = expectedApprovalID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedExpectedID.isEmpty else {
            return .notPending
        }
        guard !inFlightCardIDs.contains(cardID) else {
            return .failed("Decision already in progress.")
        }
        guard let card = allCards.first(where: { $0.id == cardID }), card.awaitingApproval else {
            await refresh(for: profile, silent: true)
            return .notPending
        }
        // Strict rendered-ID binding: refuse and reload if a background poll swapped approvals.
        guard card.pendingApprovalID == trimmedExpectedID else {
            let capturedGen = stateGeneration
            await refresh(for: profile, silent: true)
            if !isLocked, stateGeneration == capturedGen, errorMessage == nil {
                errorMessage = "Approval request changed before your tap — refreshed. Please review before deciding."
            }
            return .staleGeneration
        }
        if allow {
            guard card.allowsInlineApproval(isInputExpanded: isInputExpanded) else {
                return .requiresInApp(route: card.fullWebHashRoute)
            }
        } else {
            guard card.canDecideDirectly else {
                return .requiresInApp(route: card.fullWebHashRoute)
            }
        }

        let capturedGen = stateGeneration
        inFlightCardIDs.insert(cardID)
        defer { inFlightCardIDs.remove(cardID) }

        let outcome = await service.resolveApproval(
            profile: profile,
            card: card,
            expectedApprovalID: trimmedExpectedID,
            allow: allow
        )
        guard !isLocked, stateGeneration == capturedGen else {
            return .staleGeneration
        }

        switch outcome {
        case .resolved, .alreadyResolved:
            mutationVersion &+= 1
            var shouldRefreshForRemaining = false
            if let idx = allCards.firstIndex(where: { $0.id == cardID }) {
                let current = allCards[idx]
                if current.pendingApprovalID == trimmedExpectedID {
                    if current.pendingApprovalsCount > 1 {
                        shouldRefreshForRemaining = true
                    }
                    allCards[idx] = MissionControlCard(
                        kind: current.kind,
                        itemID: current.itemID,
                        hostID: current.hostID,
                        hostLabel: current.hostLabel,
                        title: current.title,
                        agentID: current.agentID,
                        agentDisplayName: current.agentDisplayName,
                        projectName: current.projectName,
                        workspaceLabel: current.workspaceLabel,
                        gitBranch: current.gitBranch,
                        cwd: current.cwd,
                        model: current.model,
                        transport: current.transport,
                        isLive: current.isLive,
                        isBusy: allow ? true : current.isBusy,
                        isResuming: current.isResuming,
                        busySinceMs: current.busySinceMs ?? Int64(Date().timeIntervalSince1970 * 1000),
                        updatedAtMs: Int64(Date().timeIntervalSince1970 * 1000),
                        awaitingApproval: false,
                        pendingApprovalsCount: 0,
                        pendingApprovalID: nil,
                        unread: current.unread,
                        pinned: current.pinned,
                        adopted: current.adopted,
                        skipPermissionsEnabled: current.skipPermissionsEnabled
                    )
                } else {
                    shouldRefreshForRemaining = true
                }
            }
            if shouldRefreshForRemaining {
                await refresh(for: profile, silent: true)
            }
        case .needsReauth:
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
        case .requiresInApp, .failed, .deniedWhileLocked, .requiresExplicitUserAction, .notPending, .staleGeneration:
            break
        }
        return outcome
    }

    /// Stops a coding/terminal session or interrupts a busy Pocket Agent chat strictly
    /// after explicit user confirmation in a confirmation dialog.
    @discardableResult
    public func stopCard(
        cardID: String,
        confirmedByUser: Bool,
        profile: ServerProfile?
    ) async -> Bool {
        guard confirmedByUser else { return false }
        guard !isLocked,
              AppLockPolicy.allowsMissionControlNetworkActivity(isLocked: isLocked),
              let profile else {
            return false
        }
        guard let card = allCards.first(where: { $0.id == cardID }), card.canStop else {
            return false
        }
        guard !inFlightCardIDs.contains(cardID) else { return false }

        let capturedGen = stateGeneration
        inFlightCardIDs.insert(cardID)
        defer { inFlightCardIDs.remove(cardID) }

        do {
            try await service.stopCard(profile: profile, card: card)
            guard !isLocked, stateGeneration == capturedGen else { return false }
            mutationVersion &+= 1
            await refresh(for: profile, silent: true)
            return true
        } catch let err as MissionControlError where err == .unauthorized {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            clearAll()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == capturedGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }
}
