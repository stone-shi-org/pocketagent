import Foundation

// MARK: - Strict allowlist of pinned widget shortcuts

/// Closed allowlist of safe read/open actions a user may pin to the optional
/// Pinned Shortcut slot on `PocketAgentStatusWidget`.
///
/// Privacy & approval invariant: NEVER exposes Approve, Deny, shell-command,
/// or any other state-mutating action from a widget.
public enum WidgetPinnedShortcut: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case none = "none"
    case openApprovals = "open-approvals"
    case openDailyNote = "open-daily-note"
    case openInkNotebook = "open-ink-notebook"

    public var isActionable: Bool {
        self != .none
    }

    public var displayTitle: String {
        switch self {
        case .none:
            return "None"
        case .openApprovals:
            return "Open Approvals"
        case .openDailyNote:
            return "Open Daily Note"
        case .openInkNotebook:
            return "Open Ink Notebook"
        }
    }

    public var shortTitle: String {
        switch self {
        case .none:
            return ""
        case .openApprovals:
            return "Approvals"
        case .openDailyNote:
            return "Daily Note"
        case .openInkNotebook:
            return "Ink"
        }
    }

    public var systemImage: String {
        switch self {
        case .none:
            return ""
        case .openApprovals:
            return "checkmark.shield"
        case .openDailyNote:
            return "calendar"
        case .openInkNotebook:
            return "pencil.tip.crop.circle"
        }
    }

    public var deepLinkURL: URL? {
        WidgetDeepLinks.url(for: self)
    }
}

/// Foundation-only mirror of `PocketAgentStatusWidgetConfigurationIntent` so
/// defaults and shortcut mapping are directly unit-testable in `PocketAgentCoreTests`.
public struct WidgetStatusConfiguration: Codable, Equatable, Hashable, Sendable {
    public static let defaultPinnedShortcut: WidgetPinnedShortcut = .none

    public let pinnedShortcut: WidgetPinnedShortcut

    public init(pinnedShortcut: WidgetPinnedShortcut = Self.defaultPinnedShortcut) {
        self.pinnedShortcut = pinnedShortcut
    }
}

// MARK: - Fixed allowlisted deep-link URL generator for widgets & controls

/// Foundation-only generator for all `pocketagent://` URLs launched from
/// interactive Home Screen widgets and iOS 18+ Control Center / Lock Screen controls.
public enum WidgetDeepLinks {
    public static func nativeCaptureURL(hostID: String? = nil) -> URL {
        buildURL(host: "native-capture", hostID: hostID)
    }

    public static func quickCaptureFallbackURL(hostID: String? = nil) -> URL {
        buildURL(host: "quick-capture", hostID: hostID)
    }

    public static func voiceURL(hostID: String? = nil) -> URL {
        buildURL(host: "voice", hostID: hostID)
    }

    public static func agentsURL(hostID: String? = nil) -> URL {
        buildURL(host: "agents", hostID: hostID)
    }

    public static func inboxURL(hostID: String? = nil) -> URL {
        buildURL(host: "inbox", hostID: hostID)
    }

    public static func dailyNoteURL(hostID: String? = nil) -> URL {
        buildURL(host: "daily-note", hostID: hostID)
    }

    public static func inkNotebookURL(hostID: String? = nil) -> URL {
        buildURL(host: "ink", hostID: hostID)
    }

    public static func url(for shortcut: WidgetPinnedShortcut, hostID: String? = nil) -> URL? {
        switch shortcut {
        case .none:
            return nil
        case .openApprovals:
            return agentsURL(hostID: hostID)
        case .openDailyNote:
            return dailyNoteURL(hostID: hostID)
        case .openInkNotebook:
            return inkNotebookURL(hostID: hostID)
        }
    }

    private static func buildURL(host: String, hostID: String?) -> URL {
        let base = "pocketagent://\(host)"
        if let safeHost = sanitizeHostID(hostID),
           var comps = URLComponents(string: base) {
            comps.queryItems = [URLQueryItem(name: "host", value: safeHost)]
            if let url = comps.url {
                return url
            }
        }
        return URL(string: base)!
    }

    private static func sanitizeHostID(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed != ".",
              trimmed != "..",
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("?"),
              !trimmed.contains("#"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .newlines) == nil else {
            return nil
        }
        return trimmed
    }
}

// MARK: - Interactive refresh throttling & error handling

public enum WidgetRefreshPolicy {
    /// Minimum interval between manual interactive Refresh network calls so repeated
    /// taps do not hammer the server or exhaust WidgetKit execution budgets.
    public static let defaultMinimumIntervalSeconds: TimeInterval = 15
    public static let maxErrorMessageLength = 80
}

public enum WidgetRefreshFailureReason: String, Codable, Equatable, Hashable, Sendable {
    case locked
    case unconfigured
    case unauthenticated
    case crossOriginRedirectRefused
    case networkUnavailable
    case serverError
    case invalidResponse
}

public struct WidgetRefreshThrottleState: Codable, Equatable, Hashable, Sendable {
    public var lastNetworkAttemptAt: Date?
    public var lastSuccessAt: Date?
    public var consecutiveFailures: Int

    public init(
        lastNetworkAttemptAt: Date? = nil,
        lastSuccessAt: Date? = nil,
        consecutiveFailures: Int = 0
    ) {
        self.lastNetworkAttemptAt = lastNetworkAttemptAt
        self.lastSuccessAt = lastSuccessAt
        self.consecutiveFailures = max(0, consecutiveFailures)
    }

    /// Remaining cooldown seconds before another manual refresh may hit the network.
    /// Tolerates backward clock skew (`elapsed < 0` -> `0`) so refreshes never jam.
    public func remainingCooldown(
        at now: Date,
        minimumInterval: TimeInterval = WidgetRefreshPolicy.defaultMinimumIntervalSeconds
    ) -> TimeInterval {
        guard minimumInterval > 0, let last = lastNetworkAttemptAt else {
            return 0
        }
        let elapsed = now.timeIntervalSince(last)
        guard elapsed >= 0, elapsed < minimumInterval else {
            return 0
        }
        return minimumInterval - elapsed
    }
}

public struct WidgetRefreshThrottleStore: Sendable {
    public let paths: AppGroupPaths

    public init(paths: AppGroupPaths) {
        self.paths = paths
    }

    public func load() -> WidgetRefreshThrottleState {
        guard let data = try? Data(contentsOf: paths.widgetRefreshStateURL),
              let decoded = try? SharedContainerFileIO.makeDecoder().decode(WidgetRefreshThrottleState.self, from: data) else {
            return WidgetRefreshThrottleState()
        }
        return decoded
    }

    public func save(_ state: WidgetRefreshThrottleState) throws {
        let data = try SharedContainerFileIO.makeEncoder().encode(state)
        try SharedContainerFileIO.writeAtomically(data, to: paths.widgetRefreshStateURL)
    }

    public func clear() {
        try? FileManager.default.removeItem(at: paths.widgetRefreshStateURL)
    }
}

public enum WidgetRefreshOutcome: Equatable, Sendable {
    case refreshed(WidgetSummarySnapshot)
    case throttled(snapshot: WidgetSummarySnapshot, retryAfterSeconds: Int)
    case refused(reason: WidgetRefreshFailureReason, snapshot: WidgetSummarySnapshot, message: String)
    case failed(reason: WidgetRefreshFailureReason, snapshot: WidgetSummarySnapshot, message: String)

    public var snapshot: WidgetSummarySnapshot {
        switch self {
        case .refreshed(let snap),
             .throttled(let snap, _),
             .refused(_, let snap, _),
             .failed(_, let snap, _):
            return snap
        }
    }

    public var shouldReloadTimelines: Bool {
        switch self {
        case .throttled:
            return false
        case .refreshed, .refused, .failed:
            return true
        }
    }

    public var statusMessage: String {
        switch self {
        case .refreshed:
            return "Updated"
        case .throttled(_, let seconds):
            return "Wait \(seconds)s to refresh again"
        case .refused(_, _, let message), .failed(_, _, let message):
            return message
        }
    }
}

/// Coordinates counts-only widget refreshes for both `RefreshPocketAgentSummaryIntent`
/// and `PocketAgentSummaryProvider`, enforcing App Lock gating, same-origin cookie
/// protection, manual-refresh throttling, and non-sensitive error reporting.
public struct WidgetSummaryRefreshCoordinator: Sendable {
    public let serverStore: SharedServerSnapshotStore
    public let snapshotStore: WidgetSummarySnapshotStore
    public let throttleStore: WidgetRefreshThrottleStore
    public let lockChecker: HeadlessAppLockChecker
    public let client: WidgetSummaryClient
    public let minimumRefreshInterval: TimeInterval
    public let includeCIStatus: Bool

    public init(
        paths: AppGroupPaths,
        cookieProvider: SessionCookieProvider,
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        lockChecker: HeadlessAppLockChecker? = nil,
        minimumRefreshInterval: TimeInterval = WidgetRefreshPolicy.defaultMinimumIntervalSeconds,
        includeCIStatus: Bool = false
    ) {
        self.serverStore = SharedServerSnapshotStore(paths: paths)
        self.snapshotStore = WidgetSummarySnapshotStore(paths: paths)
        self.throttleStore = WidgetRefreshThrottleStore(paths: paths)
        self.lockChecker = lockChecker ?? SharedAppLockStateChecker(paths: paths)
        self.client = WidgetSummaryClient(transport: transport, cookieProvider: cookieProvider)
        self.minimumRefreshInterval = max(0, minimumRefreshInterval)
        self.includeCIStatus = includeCIStatus
    }

    public func refreshManual(now: Date = Date()) async -> WidgetRefreshOutcome {
        let activeProfile = serverStore.load()?.activeProfile

        if lockChecker.isLockedForHeadlessExecution() {
            let locked = WidgetSummaryMapper.locked(profile: activeProfile, fetchedAt: now)
            try? snapshotStore.save(locked)
            return .refused(
                reason: .locked,
                snapshot: locked,
                message: "Unlock PocketAgent to refresh."
            )
        }

        guard let profile = activeProfile else {
            let unconfigured = WidgetSummaryMapper.unconfigured(at: now)
            try? snapshotStore.save(unconfigured)
            return .refused(
                reason: .unconfigured,
                snapshot: unconfigured,
                message: "Open PocketAgent to connect a server."
            )
        }

        let previous = snapshotStore.load()
        var throttle = throttleStore.load()
        let remaining = throttle.remainingCooldown(at: now, minimumInterval: minimumRefreshInterval)
        if remaining > 0,
           let previous,
           previous.profileID == profile.id,
           previous.reachability != .locked,
           previous.reachability != .unconfigured {
            return .throttled(
                snapshot: previous,
                retryAfterSeconds: max(1, Int(ceil(remaining)))
            )
        }

        let fetch = await client.fetchSummaryOutcome(
            for: profile,
            previous: previous,
            includeCIStatus: includeCIStatus,
            now: now
        )

        // Fail-closed re-check after the network await so locking or switching servers
        // mid-refresh never writes an unlocked or stale snapshot to the App Group.
        if lockChecker.isLockedForHeadlessExecution() {
            let locked = WidgetSummaryMapper.locked(
                profile: serverStore.load()?.activeProfile ?? profile,
                fetchedAt: now
            )
            try? snapshotStore.save(locked)
            return .refused(
                reason: .locked,
                snapshot: locked,
                message: "Unlock PocketAgent to refresh."
            )
        }
        let currentActive = serverStore.load()?.activeProfile
        guard currentActive?.id == profile.id else {
            let fallback = currentActive.map { WidgetSummaryMapper.offline(profile: $0, fetchedAt: now) }
                ?? WidgetSummaryMapper.unconfigured(at: now)
            return .refused(
                reason: currentActive == nil ? .unconfigured : .networkUnavailable,
                snapshot: snapshotStore.load() ?? fallback,
                message: "Active server changed."
            )
        }

        try? snapshotStore.save(fetch.snapshot)

        if fetch.didAttemptNetwork {
            throttle.lastNetworkAttemptAt = now
            if fetch.failureReason == nil {
                throttle.lastSuccessAt = now
                throttle.consecutiveFailures = 0
            } else {
                throttle.consecutiveFailures += 1
            }
            try? throttleStore.save(throttle)
        }

        guard let reason = fetch.failureReason else {
            return .refreshed(fetch.snapshot)
        }

        switch reason {
        case .unauthenticated:
            return .refused(
                reason: .unauthenticated,
                snapshot: fetch.snapshot,
                message: "Sign in to PocketAgent to refresh."
            )
        case .crossOriginRedirectRefused:
            return .failed(
                reason: .crossOriginRedirectRefused,
                snapshot: fetch.snapshot,
                message: "Blocked cross-origin redirect."
            )
        case .serverError:
            return .failed(
                reason: .serverError,
                snapshot: fetch.snapshot,
                message: fetch.snapshot.lastErrorMessage ?? "Server error."
            )
        case .invalidResponse:
            return .failed(
                reason: .invalidResponse,
                snapshot: fetch.snapshot,
                message: "Invalid server response."
            )
        case .networkUnavailable:
            return .failed(
                reason: .networkUnavailable,
                snapshot: fetch.snapshot,
                message: "PocketAgent server is offline."
            )
        case .locked:
            return .refused(
                reason: .locked,
                snapshot: fetch.snapshot,
                message: "Unlock PocketAgent to refresh."
            )
        case .unconfigured:
            return .refused(
                reason: .unconfigured,
                snapshot: fetch.snapshot,
                message: "Open PocketAgent to connect a server."
            )
        }
    }

    public func refreshForTimeline(now: Date = Date()) async -> WidgetSummarySnapshot {
        let activeProfile = serverStore.load()?.activeProfile

        if lockChecker.isLockedForHeadlessExecution() {
            let locked = WidgetSummaryMapper.locked(profile: activeProfile, fetchedAt: now)
            try? snapshotStore.save(locked)
            return locked
        }

        guard let profile = activeProfile else {
            let unconfigured = WidgetSummaryMapper.unconfigured(at: now)
            try? snapshotStore.save(unconfigured)
            return unconfigured
        }

        let previous = snapshotStore.load()
        let fetch = await client.fetchSummaryOutcome(
            for: profile,
            previous: previous,
            includeCIStatus: includeCIStatus,
            now: now
        )

        // Fail-closed re-check after the network await so locking or switching servers
        // mid-refresh never persists an unlocked or stale snapshot to disk.
        if lockChecker.isLockedForHeadlessExecution() {
            let locked = WidgetSummaryMapper.locked(
                profile: serverStore.load()?.activeProfile ?? profile,
                fetchedAt: now
            )
            try? snapshotStore.save(locked)
            return locked
        }
        guard serverStore.load()?.activeProfile?.id == profile.id else {
            return snapshotStore.load() ?? WidgetSummaryMapper.unconfigured(at: now)
        }

        try? snapshotStore.save(fetch.snapshot)
        return fetch.snapshot
    }
}

// MARK: - iOS 17 widget-to-app pending launch handoff (allowlisted deep links only)

/// Non-secret, short-lived pending deep link written by an iOS 17 widget intent
/// fallback and consumed once when the host app enters the foreground (always
/// routed through `RootShellView.handleDeepLink`, which enforces `AppLockPolicy`).
public struct SharedPendingLaunch: Codable, Equatable, Hashable, Sendable {
    public static let defaultMaxAgeSeconds: TimeInterval = 60

    public let urlString: String
    public let createdAt: Date

    public init(urlString: String, createdAt: Date = Date()) {
        self.urlString = urlString
        self.createdAt = createdAt
    }

    public func isFresh(at now: Date = Date(), maxAgeSeconds: TimeInterval = Self.defaultMaxAgeSeconds) -> Bool {
        let elapsed = now.timeIntervalSince(createdAt)
        return elapsed >= -5 && elapsed <= maxAgeSeconds
    }
}

public struct SharedPendingLaunchStore: Sendable {
    public let paths: AppGroupPaths

    public init(paths: AppGroupPaths) {
        self.paths = paths
    }

    /// Persists ONLY strictly allowlisted `pocketagent://` quick-action URLs.
    @discardableResult
    public func saveIfAllowed(_ url: URL, now: Date = Date()) -> Bool {
        guard case .quickAction = PocketAgentDeepLink.parse(url) else {
            return false
        }
        let payload = SharedPendingLaunch(urlString: url.absoluteString, createdAt: now)
        guard let data = try? SharedContainerFileIO.makeEncoder().encode(payload) else {
            return false
        }
        do {
            try SharedContainerFileIO.writeAtomically(data, to: paths.pendingLaunchURL)
            return true
        } catch {
            return false
        }
    }

    /// Consumes and deletes the pending launch URL if present, fresh, and still allowlisted.
    public func consumeIfFresh(
        now: Date = Date(),
        maxAgeSeconds: TimeInterval = SharedPendingLaunch.defaultMaxAgeSeconds
    ) -> URL? {
        let fileURL = paths.pendingLaunchURL
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            return nil
        }
        defer { try? FileManager.default.removeItem(at: fileURL) }
        guard let data = try? Data(contentsOf: fileURL),
              let decoded = try? SharedContainerFileIO.makeDecoder().decode(SharedPendingLaunch.self, from: data),
              decoded.isFresh(at: now, maxAgeSeconds: maxAgeSeconds),
              let url = URL(string: decoded.urlString),
              case .quickAction = PocketAgentDeepLink.parse(url) else {
            return nil
        }
        return url
    }

    public func clear() {
        try? FileManager.default.removeItem(at: paths.pendingLaunchURL)
    }
}
