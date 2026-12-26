import Foundation

// MARK: - StandBy Desk Monitor Widget Model (PA-359, Foundation-only)

/// Primary operational alert state rendered by `PocketAgentStandByWidget`.
///
/// Priority order when unlocked & reachable:
/// 1. `.approvalNeeded` (`pendingApprovals > 0`) — highest-urgency human gate
/// 2. `.ciFailed` (`ciFailedCount > 0`) — failed CI build needs triage
/// 3. `.running` (`activeAgents > 0 || ciRunningCount > 0`) — fleet actively working
/// 4. `.idle` — online and quiet
public enum StandByMonitorState: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case approvalNeeded = "approval-needed"
    case ciFailed = "ci-failed"
    case running = "running"
    case idle = "idle"
    case offline = "offline"
    case locked = "locked"
    case unauthenticated = "unauthenticated"
    case unconfigured = "unconfigured"

    public var isRestricted: Bool {
        switch self {
        case .locked, .unauthenticated, .unconfigured:
            return true
        case .approvalNeeded, .ciFailed, .running, .idle, .offline:
            return false
        }
    }

    /// Distinct SF Symbol icon per state so StandBy Night Mode (monochrome red tint)
    /// never relies on color alone to distinguish urgency.
    public var systemImage: String {
        switch self {
        case .approvalNeeded:
            return "exclamationmark.triangle.fill"
        case .ciFailed:
            return "xmark.octagon.fill"
        case .running:
            return "bolt.fill"
        case .idle:
            return "checkmark.circle.fill"
        case .offline:
            return "wifi.slash"
        case .locked:
            return "lock.fill"
        case .unauthenticated:
            return "person.crop.circle.badge.exclamationmark"
        case .unconfigured:
            return "server.rack"
        }
    }

    /// Fixed uppercase generic badge string (zero private strings).
    public var badgeTitle: String {
        switch self {
        case .approvalNeeded:
            return "APPROVAL"
        case .ciFailed:
            return "CI FAILED"
        case .running:
            return "RUNNING"
        case .idle:
            return "IDLE"
        case .offline:
            return "OFFLINE"
        case .locked:
            return "LOCKED"
        case .unauthenticated:
            return "SIGN IN"
        case .unconfigured:
            return "SETUP"
        }
    }

    public var semanticTone: StandByColorTone {
        switch self {
        case .approvalNeeded:
            return .amber
        case .ciFailed, .offline:
            return .red
        case .running:
            return .blue
        case .idle:
            return .green
        case .locked, .unauthenticated, .unconfigured:
            return .neutral
        }
    }
}

/// High-contrast color tone used in daytime `.fullColor` StandBy rendering.
public enum StandByColorTone: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case amber
    case red
    case blue
    case green
    case neutral
}

/// CI build pass/fail/running badge derived strictly from counts-only `WidgetSummarySnapshot`.
public enum StandByCIBadgeState: Equatable, Hashable, Sendable {
    case hidden
    case failed(Int)
    case running(Int)
    case passed(Int)
    case idle

    public var isVisible: Bool {
        self != .hidden
    }

    public var isFailure: Bool {
        if case .failed = self { return true }
        return false
    }

    public var isPass: Bool {
        if case .passed = self { return true }
        return false
    }

    public var systemImage: String {
        switch self {
        case .hidden:
            return ""
        case .failed:
            return "xmark.octagon.fill"
        case .running:
            return "gearshape.fill"
        case .passed:
            return "checkmark.seal.fill"
        case .idle:
            return "minus.circle"
        }
    }

    public var shortLabel: String {
        switch self {
        case .hidden:
            return ""
        case .failed(let count):
            return count == 1 ? "CI FAIL" : "CI \(count) FAIL"
        case .running(let count):
            return count == 1 ? "CI RUN" : "CI \(count) RUN"
        case .passed(let count):
            return count == 1 ? "CI PASS" : "CI \(count) PASS"
        case .idle:
            return "CI OK"
        }
    }

    public var tone: StandByColorTone {
        switch self {
        case .failed:
            return .red
        case .running:
            return .blue
        case .passed:
            return .green
        case .idle, .hidden:
            return .neutral
        }
    }
}

/// Platform-neutral mirror of WidgetKit's `@Environment(\.widgetRenderingMode)`.
public enum StandByWidgetRenderingMode: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case fullColor
    case accented
    case vibrant
}

/// Rendering invariants governing StandBy full-bleed typography and StandBy Night Mode
/// red-tint legibility (evaluated against `showsWidgetContainerBackground` and
/// `widgetRenderingMode`).
public struct StandByRenderPolicy: Equatable, Hashable, Sendable {
    public let showsContainerBackground: Bool
    public let renderingMode: StandByWidgetRenderingMode
    /// True when docked in iOS StandBy mode (or Lock Screen) where iOS removes container chrome.
    public let isStandByFullBleed: Bool
    /// True in StandBy Night Mode (monochrome red tint) or tinted Home/Lock Screen.
    public let isNightModeTinted: Bool
    /// True whenever solid card fills must be suppressed so Night Mode does not turn cards into glowing slabs.
    public let usesTransparentCardFill: Bool
    public let cardFillOpacity: Double
    public let borderStrokeOpacity: Double
    /// Hero urgency indicators (alert icon, count, CI fail badge) use `.widgetAccentable(true)` for Night Mode clarity.
    public let accentsHeroContent: Bool
    /// StandBy Night Mode collapses color hue; every state MUST pair an icon with an explicit text label.
    public let requiresIconAndTextDistinction: Bool
    public let heroNumberFontSizeSmall: Double
    public let heroNumberFontSizeMedium: Double

    public static func resolve(
        showsContainerBackground: Bool,
        renderingMode: StandByWidgetRenderingMode
    ) -> StandByRenderPolicy {
        let fullBleed = !showsContainerBackground
        let nightTinted = renderingMode != .fullColor
        let transparentCard = fullBleed || nightTinted
        return StandByRenderPolicy(
            showsContainerBackground: showsContainerBackground,
            renderingMode: renderingMode,
            isStandByFullBleed: fullBleed,
            isNightModeTinted: nightTinted,
            usesTransparentCardFill: transparentCard,
            cardFillOpacity: transparentCard ? 0.0 : 0.14,
            borderStrokeOpacity: nightTinted ? 0.42 : (fullBleed ? 0.28 : 0.18),
            accentsHeroContent: true,
            requiresIconAndTextDistinction: true,
            heroNumberFontSizeSmall: fullBleed ? 54.0 : 46.0,
            heroNumberFontSizeMedium: fullBleed ? 50.0 : 42.0
        )
    }
}

/// Pure, Foundation-only view model for `PocketAgentStandByWidget` (PA-359).
///
/// Privacy & safety invariants:
/// - Derived strictly from counts-only `WidgetSummarySnapshot`.
/// - Emits ZERO private strings: never server URLs, host labels, repo names,
///   branch names, build keys, prompts, commands, transcripts, or note titles.
/// - While App Lock is active (`.locked`), zeroes all visible counts and hides
///   CI status and timestamps.
/// - Deep-links strictly to `pocketagent://inbox` (when approvals or CI failures
///   need triage) or `pocketagent://agents` (never approves/denies from a widget).
public struct StandByWidgetModel: Equatable, Sendable {
    public let state: StandByMonitorState
    public let tone: StandByColorTone
    public let statusIcon: String
    public let statusBadgeText: String
    /// Primary oversized figure rendered in StandBy hero typography (`nil` when restricted).
    public let heroCount: Int?
    public let heroCaption: String
    public let activeAgentsCount: Int
    public let pendingApprovalsCount: Int
    public let hasBlockingApprovalAlert: Bool
    public let ciBadge: StandByCIBadgeState
    /// Timestamp of the last successful CI build-watch fetch, or `nil` when CI status is unknown/restricted.
    public let ciUpdatedDate: Date?
    /// Counts-only Hub host availability badge (e.g. `"2/2 HOSTS"`), or `nil`.
    public let hostsCountBadge: String?
    /// Last-updated timestamp displayed relatively, or `nil` when restricted.
    public let lastUpdatedDate: Date?
    public let primaryDeepLinkURL: URL
    public let inboxDeepLinkURL: URL
    public let agentsDeepLinkURL: URL
    public let renderPolicy: StandByRenderPolicy

    public var isRestricted: Bool {
        state.isRestricted
    }

    /// Fixed fallback guidance shown when restricted (`locked` / `unauthenticated` / `unconfigured`).
    public var restrictedHeadline: String? {
        switch state {
        case .locked:
            return "UNLOCK APP"
        case .unauthenticated:
            return "SIGN IN"
        case .unconfigured:
            return "SET UP"
        case .approvalNeeded, .ciFailed, .running, .idle, .offline:
            return nil
        }
    }

    /// Every string that `PocketAgentStandByWidget` renders on screen (used by unit
    /// tests to prove zero private strings and zero leaked counts while locked).
    public var allRenderedStrings: [String] {
        var out: [String] = [statusBadgeText, heroCaption]
        if let heroCount {
            out.append("\(heroCount)")
        }
        if let restrictedHeadline {
            out.append(restrictedHeadline)
        }
        if ciBadge.isVisible {
            out.append(ciBadge.shortLabel)
        }
        if let hostsCountBadge {
            out.append(hostsCountBadge)
        }
        if !isRestricted {
            out.append("\(activeAgentsCount)")
            out.append("\(pendingApprovalsCount)")
        }
        return out
    }

    public static func from(
        snapshot: WidgetSummarySnapshot,
        showsContainerBackground: Bool = false,
        renderingMode: StandByWidgetRenderingMode = .fullColor
    ) -> StandByWidgetModel {
        let policy = StandByRenderPolicy.resolve(
            showsContainerBackground: showsContainerBackground,
            renderingMode: renderingMode
        )
        let inboxURL = WidgetDeepLinks.inboxURL()
        let agentsURL = WidgetDeepLinks.agentsURL()

        let state = mapState(for: snapshot)
        if state.isRestricted {
            return StandByWidgetModel(
                state: state,
                tone: state.semanticTone,
                statusIcon: state.systemImage,
                statusBadgeText: state.badgeTitle,
                heroCount: nil,
                heroCaption: "POCKETAGENT",
                activeAgentsCount: 0,
                pendingApprovalsCount: 0,
                hasBlockingApprovalAlert: false,
                ciBadge: .hidden,
                ciUpdatedDate: nil,
                hostsCountBadge: nil,
                lastUpdatedDate: nil,
                primaryDeepLinkURL: agentsURL,
                inboxDeepLinkURL: inboxURL,
                agentsDeepLinkURL: agentsURL,
                renderPolicy: policy
            )
        }

        let ciBadge = mapCIBadge(for: snapshot)
        let hasBlockingApproval = snapshot.pendingApprovals > 0
        let hostsBadge: String? = (snapshot.serverKind == .hub && snapshot.totalHosts > 0)
            ? "\(snapshot.onlineHosts)/\(snapshot.totalHosts) HOSTS"
            : nil

        let heroCount: Int
        let heroCaption: String
        switch state {
        case .approvalNeeded:
            heroCount = snapshot.pendingApprovals
            heroCaption = snapshot.pendingApprovals == 1 ? "APPROVAL" : "APPROVALS"
        case .ciFailed:
            heroCount = snapshot.ciFailedCount
            heroCaption = snapshot.ciFailedCount == 1 ? "CI FAILED" : "CI FAILURES"
        case .running:
            heroCount = snapshot.activeAgents
            heroCaption = snapshot.activeAgents == 1 ? "ACTIVE AGENT" : "ACTIVE AGENTS"
        case .idle:
            heroCount = snapshot.activeAgents
            heroCaption = "FLEET IDLE"
        case .offline:
            heroCount = snapshot.activeAgents
            heroCaption = "LAST ACTIVE"
        case .locked, .unauthenticated, .unconfigured:
            heroCount = 0
            heroCaption = "POCKETAGENT"
        }

        let primaryURL: URL = (state == .approvalNeeded || state == .ciFailed)
            ? inboxURL
            : agentsURL

        return StandByWidgetModel(
            state: state,
            tone: state.semanticTone,
            statusIcon: state.systemImage,
            statusBadgeText: state.badgeTitle,
            heroCount: heroCount,
            heroCaption: heroCaption,
            activeAgentsCount: snapshot.activeAgents,
            pendingApprovalsCount: snapshot.pendingApprovals,
            hasBlockingApprovalAlert: hasBlockingApproval,
            ciBadge: ciBadge,
            ciUpdatedDate: snapshot.ciStatusKnown ? (snapshot.ciFetchedAt ?? snapshot.fetchedAt) : nil,
            hostsCountBadge: hostsBadge,
            lastUpdatedDate: snapshot.fetchedAt,
            primaryDeepLinkURL: primaryURL,
            inboxDeepLinkURL: inboxURL,
            agentsDeepLinkURL: agentsURL,
            renderPolicy: policy
        )
    }

    public static func mapState(for snapshot: WidgetSummarySnapshot) -> StandByMonitorState {
        switch snapshot.reachability {
        case .locked:
            return .locked
        case .unconfigured:
            return .unconfigured
        case .unauthenticated:
            return .unauthenticated
        case .offline:
            return .offline
        case .online, .degraded:
            if snapshot.pendingApprovals > 0 {
                return .approvalNeeded
            }
            if snapshot.ciStatusKnown && snapshot.ciFailedCount > 0 {
                return .ciFailed
            }
            if snapshot.activeAgents > 0 || (snapshot.ciStatusKnown && snapshot.ciRunningCount > 0) {
                return .running
            }
            return .idle
        }
    }

    public static func mapCIBadge(for snapshot: WidgetSummarySnapshot) -> StandByCIBadgeState {
        switch snapshot.reachability {
        case .locked, .unconfigured, .unauthenticated:
            return .hidden
        case .online, .degraded, .offline:
            // Never claim "CI OK" when CI build status has not been fetched or failed to load.
            guard snapshot.ciStatusKnown else {
                return .hidden
            }
            if snapshot.ciFailedCount > 0 {
                return .failed(snapshot.ciFailedCount)
            }
            if snapshot.ciRunningCount > 0 {
                return .running(snapshot.ciRunningCount)
            }
            if snapshot.ciPassedCount > 0 {
                return .passed(snapshot.ciPassedCount)
            }
            return .idle
        }
    }
}
