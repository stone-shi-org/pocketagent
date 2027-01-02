import Foundation

// MARK: - Unified 4-State Status Dot Model (PA-463 / PA-165)

/// Semantic color tone for a chat or session status indicator dot.
///
/// Matches the Web UI (`packages/protocol/src/chat-status.ts`, `ChatStatusDot.tsx`, `styles.css`):
/// - `.orange`: awaiting approval (`--warn`)
/// - `.blue`: running / busy (`--accent`)
/// - `.green`: unread reply (`--ok`)
/// - `.yellow`: live & idle (`--idle`, `#D9A300`)
public enum NativeChatStatusDotTone: String, Codable, Equatable, Hashable, Sendable {
    case orange
    case blue
    case green
    case yellow
}

/// Unified 4-state status dot model matching `packages/protocol/src/chat-status.ts`
/// (`chatDotState` / `plannerChatDotState`) across iPhone, iPad, and macOS.
///
/// Precedence order (highest wins):
/// 1. `.approval` — orange (`warn`), pulsing (`0.9s` cycle)
/// 2. `.running` — blue (`accent`), pulsing (`1.2s` cycle)
/// 3. `.unread` — green (`ok`), pulsing (`1.6s` cycle)
/// 4. `.idle` — yellow (`idle`, `#D9A300`), steady (live coding session / shell only)
/// 5. `.none` — no dot (finished / offline / read non-busy Pocket Agent chat)
public enum NativeChatStatusDotState: String, Codable, Equatable, Hashable, Sendable, Comparable {
    case none
    case idle
    case unread
    case running
    case approval

    /// Numeric priority (`approval > running > unread > idle > none`) for deterministic rollups.
    public var priority: Int {
        switch self {
        case .none: return 0
        case .idle: return 1
        case .unread: return 2
        case .running: return 3
        case .approval: return 4
        }
    }

    public static func < (lhs: NativeChatStatusDotState, rhs: NativeChatStatusDotState) -> Bool {
        lhs.priority < rhs.priority
    }

    public var isVisible: Bool {
        self != .none
    }

    public var tone: NativeChatStatusDotTone? {
        switch self {
        case .none: return nil
        case .idle: return .yellow
        case .unread: return .green
        case .running: return .blue
        case .approval: return .orange
        }
    }

    /// True for the three attention/active states (`approval`, `running`, `unread`);
    /// `.idle` and `.none` stay steady so idle live sessions never flash.
    public var isPulsing: Bool {
        pulseDurationSeconds != nil
    }

    /// Full pulse cycle duration in seconds matching Web `styles.css`:
    /// `0.9s` for `.approval`, `1.2s` for `.running`, `1.6s` for `.unread`, `nil` for `.idle`/`.none`.
    public var pulseDurationSeconds: Double? {
        switch self {
        case .approval: return 0.9
        case .running: return 1.2
        case .unread: return 1.6
        case .idle, .none: return nil
        }
    }

    /// VoiceOver accessibility label so color is never the sole indicator.
    public var accessibilityLabel: String? {
        switch self {
        case .approval: return "Waiting for approval"
        case .running: return "Running"
        case .unread: return "Unread reply"
        case .idle: return "Live, idle"
        case .none: return nil
        }
    }

    /// Returns the highest-priority state across a sequence (`.none` if empty).
    public static func highestPriority<S: Sequence>(
        _ states: S
    ) -> NativeChatStatusDotState where S.Element == NativeChatStatusDotState {
        states.reduce(.none) { max($0, $1) }
    }

    /// Mirrors `chatDotState` in `packages/protocol/src/chat-status.ts` for coding sessions & shells.
    public static func chatDotState(
        live: Bool,
        isBusy: Bool,
        awaitingApproval: Bool = false,
        unread: Bool = false
    ) -> NativeChatStatusDotState {
        guard live else { return .none }
        if awaitingApproval { return .approval }
        if isBusy { return .running }
        if unread { return .unread }
        return .idle
    }

    /// Mirrors `plannerChatDotState` in `packages/protocol/src/chat-status.ts` for Pocket Agent chats.
    /// A Pocket Agent chat has no process, so it never enters `.idle`.
    public static func plannerChatDotState(
        isBusy: Bool,
        awaitingApproval: Bool = false,
        unread: Bool = false,
        hasPendingWakeTimer: Bool = false,
        pendingSubagentsCount: Int = 0
    ) -> NativeChatStatusDotState {
        if awaitingApproval { return .approval }
        if isBusy || hasPendingWakeTimer || pendingSubagentsCount > 0 { return .running }
        if unread { return .unread }
        return .none
    }

    /// Resolves a dot state directly from explicit attention booleans.
    public static func resolve(
        needsYou: Bool,
        isRunning: Bool,
        isUnread: Bool,
        isLiveIdle: Bool = false
    ) -> NativeChatStatusDotState {
        if needsYou { return .approval }
        if isRunning { return .running }
        if isUnread { return .unread }
        if isLiveIdle { return .idle }
        return .none
    }

    /// Resolves the 4-state dot for a coding session or shell row.
    public static func forSession(
        _ session: FleetSessionItem,
        hasPendingApprovalOverride: Bool = false
    ) -> NativeChatStatusDotState {
        chatDotState(
            live: session.isLive,
            isBusy: session.isBusy,
            awaitingApproval: session.awaitingApproval || hasPendingApprovalOverride,
            unread: session.unread
        )
    }

    /// Resolves the 4-state dot for a project chat reference row.
    public static func forProjectChat(_ ref: FleetProjectChatRef) -> NativeChatStatusDotState {
        chatDotState(
            live: ref.isLive,
            isBusy: ref.isBusy,
            awaitingApproval: ref.awaitingApproval,
            unread: ref.unread
        )
    }

    /// Resolves the 4-state dot for a Pocket Agent chat row.
    public static func forPlannerChat(
        _ chat: FleetPlannerChatItem,
        hasPendingApprovalOverride: Bool = false
    ) -> NativeChatStatusDotState {
        plannerChatDotState(
            isBusy: chat.isBusy,
            awaitingApproval: chat.awaitingApproval || hasPendingApprovalOverride,
            unread: chat.unread,
            hasPendingWakeTimer: chat.hasPendingWakeTimer,
            pendingSubagentsCount: chat.pendingSubagentsCount
        )
    }

    /// Rolls up the highest-priority dot across a collapsed project folder and its
    /// nested worktrees (`approval > running > unread > idle`). Expanded folders return `.none`.
    public static func forCollapsedProject(
        _ project: FleetProjectItem,
        sessions: [FleetSessionItem],
        isExpanded: Bool,
        awaitingApproval: Bool = false
    ) -> NativeChatStatusDotState {
        guard !isExpanded else { return .none }
        let subtree = MacSidebarModel.collapsedFolderDotState(project: project, sessions: sessions)
        return awaitingApproval ? max(.approval, subtree) : subtree
    }

    /// Rolls up the highest-priority dot across a collapsed Scheduled Pocket Agents folder
    /// (`approval > running > unread`). Expanded folders return `.none`.
    public static func forCollapsedScheduledFolder(
        _ partition: FleetPlannerChatPartition,
        isExpanded: Bool,
        pendingApprovalChatIDs: Set<String> = []
    ) -> NativeChatStatusDotState {
        guard !isExpanded else { return .none }
        return highestPriority(
            partition.scheduled.map { chat in
                forPlannerChat(
                    chat,
                    hasPendingApprovalOverride: pendingApprovalChatIDs.contains(chat.chatID)
                )
            }
        )
    }
}
