import Foundation

/// High-level source displayed inside the `FreeDev` Picture-in-Picture mini-monitor (`PA-358`).
public enum PiPStatusSourceKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case idle
    case agent
    case ci
}

/// Closed lifecycle phase for the PiP status mini-monitor.
public enum PiPStatusPhase: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case idle
    case running
    case waitingApproval = "waiting_approval"
    case passed
    case failed
}

/// Visual accent tone used when rendering the in-memory PiP status canvas.
public enum PiPStatusTone: String, Equatable, Hashable, Sendable {
    case running
    case approval
    case passed
    case failed
}

/// Strictly privacy-minimal bridge payload for `syncPiPStatus`.
///
/// Carries **only** closed enums, bounded counts, and Unix epoch start timestamps —
/// never prompts, commands, session titles, repo/branch names, diffs, or terminal output.
public struct PiPStatusSyncPayload: Codable, Equatable, Hashable, Sendable {
    public let activeKind: PiPStatusSourceKind
    public let agentKind: NativeApprovalAgentKind
    public let phase: PiPStatusPhase
    public let pendingApprovals: Int
    public let runningAgents: Int
    public let ciPhase: PiPStatusPhase?
    public let startedAtEpochSec: Int?

    public static let idle = PiPStatusSyncPayload(
        activeKind: .idle,
        agentKind: .coding,
        phase: .idle,
        pendingApprovals: 0,
        runningAgents: 0,
        ciPhase: nil,
        startedAtEpochSec: nil
    )

    public init(
        activeKind: PiPStatusSourceKind = .idle,
        agentKind: NativeApprovalAgentKind = .coding,
        phase: PiPStatusPhase = .idle,
        pendingApprovals: Int = 0,
        runningAgents: Int = 0,
        ciPhase: PiPStatusPhase? = nil,
        startedAtEpochSec: Int? = nil
    ) {
        self.activeKind = activeKind
        self.agentKind = agentKind
        self.phase = phase
        self.pendingApprovals = max(0, min(PiPStatusLimits.maxCount, pendingApprovals))
        self.runningAgents = max(0, min(PiPStatusLimits.maxCount, runningAgents))
        self.ciPhase = ciPhase
        self.startedAtEpochSec = startedAtEpochSec.flatMap { $0 >= 0 ? $0 : nil }
    }

    public var hasMonitorableActivity: Bool {
        if pendingApprovals > 0 || runningAgents > 0 {
            return true
        }
        if activeKind == .ci && (phase == .running || phase == .failed || phase == .passed) {
            return true
        }
        if let ciPhase, ciPhase == .running || ciPhase == .failed || ciPhase == .passed {
            return true
        }
        return false
    }
}

/// Hard caps and strict key allowlists for PiP bridge messages.
public enum PiPStatusLimits {
    public static let maxCount = 999
    public static let allowedToggleKeys: Set<String> = [
        "type",
        "active",
    ]
    public static let allowedSyncKeys: Set<String> = [
        "type",
        "activeKind",
        "agentKind",
        "phase",
        "pendingApprovals",
        "runningAgents",
        "ciPhase",
        "startedAtEpochSec",
    ]
}

/// Strict allowlist validator rejecting any free-text or sensitive field on PiP messages.
public enum PiPStatusValidator {
    public static func decodeToggle(from rawDict: [String: Any]) throws -> Bool {
        for key in rawDict.keys.sorted() where !PiPStatusLimits.allowedToggleKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }
        return try requireBool(rawDict["active"], field: "active")
    }

    public static func decodeSync(from rawDict: [String: Any]) throws -> PiPStatusSyncPayload {
        for key in rawDict.keys.sorted() where !PiPStatusLimits.allowedSyncKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        guard let rawKind = rawDict["activeKind"] as? String,
              let activeKind = PiPStatusSourceKind(rawValue: rawKind) else {
            throw BridgeMessageError.invalidField("activeKind")
        }

        let agentKind: NativeApprovalAgentKind
        if let rawAgent = rawDict["agentKind"], !(rawAgent is NSNull) {
            guard let agentString = rawAgent as? String,
                  let parsed = NativeApprovalAgentKind(rawValue: agentString) else {
                throw BridgeMessageError.invalidField("agentKind")
            }
            agentKind = parsed
        } else {
            agentKind = .coding
        }

        guard let rawPhase = rawDict["phase"] as? String,
              let phase = PiPStatusPhase(rawValue: rawPhase) else {
            throw BridgeMessageError.invalidField("phase")
        }

        let pendingApprovals = try requireBoundedInt(
            rawDict["pendingApprovals"],
            field: "pendingApprovals",
            min: 0,
            max: PiPStatusLimits.maxCount
        )
        let runningAgents = try requireBoundedInt(
            rawDict["runningAgents"],
            field: "runningAgents",
            min: 0,
            max: PiPStatusLimits.maxCount
        )

        let ciPhase: PiPStatusPhase?
        if let rawCI = rawDict["ciPhase"], !(rawCI is NSNull) {
            guard let ciString = rawCI as? String,
                  let parsed = PiPStatusPhase(rawValue: ciString),
                  parsed == .running || parsed == .failed || parsed == .passed || parsed == .idle else {
                throw BridgeMessageError.invalidField("ciPhase")
            }
            ciPhase = parsed == .idle ? nil : parsed
        } else {
            ciPhase = nil
        }

        let startedAtEpochSec: Int?
        if let rawStarted = rawDict["startedAtEpochSec"], !(rawStarted is NSNull) {
            startedAtEpochSec = try requireBoundedInt(
                rawStarted,
                field: "startedAtEpochSec",
                min: 0,
                max: Int.max
            )
        } else {
            startedAtEpochSec = nil
        }

        return PiPStatusSyncPayload(
            activeKind: activeKind,
            agentKind: agentKind,
            phase: phase,
            pendingApprovals: pendingApprovals,
            runningAgents: runningAgents,
            ciPhase: ciPhase,
            startedAtEpochSec: startedAtEpochSec
        )
    }

    private static func requireBool(_ raw: Any?, field: String) throws -> Bool {
        guard let number = raw as? NSNumber,
              CFGetTypeID(number) == CFBooleanGetTypeID() else {
            throw BridgeMessageError.invalidField(field)
        }
        return number.boolValue
    }

    private static func requireBoundedInt(
        _ raw: Any?,
        field: String,
        min minVal: Int,
        max maxVal: Int
    ) throws -> Int {
        guard let number = raw as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID() else {
            throw BridgeMessageError.invalidField(field)
        }
        let doubleValue = number.doubleValue
        guard doubleValue.isFinite,
              doubleValue.rounded(.towardZero) == doubleValue,
              doubleValue >= Double(minVal),
              doubleValue <= Double(maxVal) else {
            throw BridgeMessageError.invalidField(field)
        }
        return Int(doubleValue)
    }
}

/// Strictly fixed-template render snapshot for the in-memory PiP canvas.
public struct PiPStatusDisplaySnapshot: Equatable, Hashable, Sendable {
    public let headline: String
    public let subtitle: String
    public let tone: PiPStatusTone
    public let badgeCount: Int

    public init(
        headline: String,
        subtitle: String,
        tone: PiPStatusTone,
        badgeCount: Int
    ) {
        self.headline = headline
        self.subtitle = subtitle
        self.tone = tone
        self.badgeCount = max(0, badgeCount)
    }
}

/// Formats strictly fixed generic labels for the PiP floating mini-monitor.
public enum PiPStatusFormatter {
    public static func formatElapsed(seconds: Int) -> String {
        let clamped = max(0, seconds)
        if clamped < 60 {
            return "\(clamped)s"
        }
        let hours = clamped / 3600
        let minutes = (clamped % 3600) / 60
        let remSeconds = clamped % 60
        if hours > 0 {
            return String(format: "%dh %02dm", hours, minutes)
        }
        return "\(minutes)m \(remSeconds)s"
    }

    public static func ciLabel(for phase: PiPStatusPhase) -> String? {
        switch phase {
        case .running:
            return "CI Build · Running"
        case .failed:
            return "CI Build · Failed"
        case .passed:
            return "CI Build · Passed"
        case .idle, .waitingApproval:
            return nil
        }
    }

    /// Produces a strictly privacy-minimal display snapshot, or `nil` when idle.
    public static func snapshot(
        for payload: PiPStatusSyncPayload,
        nowEpochSec: Int
    ) -> PiPStatusDisplaySnapshot? {
        // Priority 1: Pending approval always surfaces immediately.
        if payload.pendingApprovals > 0 || payload.phase == .waitingApproval {
            let count = max(1, payload.pendingApprovals)
            let subtitle = count == 1 ? "1 approval waiting" : "\(count) approvals waiting"
            return PiPStatusDisplaySnapshot(
                headline: "Approval Needed",
                subtitle: subtitle,
                tone: .approval,
                badgeCount: count
            )
        }

        // Priority 2: Active running agent with optional elapsed duration.
        if payload.runningAgents > 0 || (payload.activeKind == .agent && payload.phase == .running) {
            let agentPrefix = payload.agentKind.shortLabel
            let headline: String
            if let started = payload.startedAtEpochSec, nowEpochSec >= started {
                let elapsed = formatElapsed(seconds: nowEpochSec - started)
                headline = "\(agentPrefix) · Running \(elapsed)"
            } else {
                headline = "\(agentPrefix) · Running"
            }

            let subtitle: String
            if let ciPhase = payload.ciPhase, let ciText = ciLabel(for: ciPhase) {
                subtitle = ciText
            } else if payload.runningAgents > 1 {
                subtitle = "\(payload.runningAgents) agents running"
            } else {
                subtitle = "PocketAgent · Active"
            }

            return PiPStatusDisplaySnapshot(
                headline: headline,
                subtitle: subtitle,
                tone: .running,
                badgeCount: max(1, payload.runningAgents)
            )
        }

        // Priority 3: CI Build status (`Running` / `Failed` / `Passed`).
        let effectiveCI = payload.ciPhase ?? (payload.activeKind == .ci ? payload.phase : nil)
        if let effectiveCI, let ciHeadline = ciLabel(for: effectiveCI) {
            let tone: PiPStatusTone
            switch effectiveCI {
            case .failed: tone = .failed
            case .passed: tone = .passed
            default: tone = .running
            }
            return PiPStatusDisplaySnapshot(
                headline: ciHeadline,
                subtitle: "PocketAgent · CI Watch",
                tone: tone,
                badgeCount: effectiveCI == .failed ? 1 : 0
            )
        }

        return nil
    }
}

/// Pure, Foundation-only state machine enforcing opt-in activation, immediate teardown
/// on idle / App Lock / logout / server switch, and strict generic privacy bounds.
public struct PiPStatusStateMachine: Equatable, Sendable {
    public private(set) var status: PiPStatusSyncPayload
    public private(set) var isSupported: Bool
    public private(set) var isAuthenticated: Bool
    public private(set) var isLocked: Bool
    public private(set) var isOptedIn: Bool
    /// `true` only after `AVPictureInPictureController` confirms PiP actually started
    /// and cleared immediately on failure, stop, lock, logout, idle, or server switch.
    public private(set) var isPresenting: Bool

    public init(
        status: PiPStatusSyncPayload = .idle,
        isSupported: Bool = true,
        isAuthenticated: Bool = false,
        isLocked: Bool = false,
        isOptedIn: Bool = false,
        isPresenting: Bool = false
    ) {
        self.status = status
        self.isSupported = isSupported
        self.isAuthenticated = isAuthenticated
        self.isLocked = isLocked
        self.isOptedIn = isOptedIn
        self.isPresenting = isPresenting
    }

    public var canStartPiP: Bool {
        isSupported
            && isAuthenticated
            && AppLockPolicy.allowsPiPMonitor(isLocked: isLocked)
            && status.hasMonitorableActivity
    }

    public var shouldRunPiP: Bool {
        isOptedIn && canStartPiP
    }

    /// Effective active state exposed to UI after `AVPictureInPictureController` confirms start.
    public var isEffectivelyActive: Bool {
        shouldRunPiP && isPresenting
    }

    public func displaySnapshot(nowEpochSec: Int) -> PiPStatusDisplaySnapshot? {
        guard shouldRunPiP else { return nil }
        return PiPStatusFormatter.snapshot(for: status, nowEpochSec: nowEpochSec)
    }

    /// Handles an explicit user opt-in/opt-out toggle.
    /// Returns `true` if PiP should now be running, `false` if stopped or denied.
    @discardableResult
    public mutating func setOptedIn(_ active: Bool) -> Bool {
        if !active {
            isOptedIn = false
            isPresenting = false
            return false
        }
        guard canStartPiP else {
            isOptedIn = false
            isPresenting = false
            return false
        }
        isOptedIn = true
        return true
    }

    /// Records that `AVPictureInPictureController` confirmed PiP started.
    /// Returns `false` if PiP is no longer permitted (e.g. locked or became idle mid-start)
    /// so the caller tears down immediately.
    @discardableResult
    public mutating func markDidStart() -> Bool {
        guard shouldRunPiP else {
            isOptedIn = false
            isPresenting = false
            return false
        }
        isPresenting = true
        return true
    }

    /// Records a failed PiP start (controller refused, not possible, or error delegate callback).
    public mutating func markFailedToStart() {
        isOptedIn = false
        isPresenting = false
    }

    /// Records that system PiP stopped (user dismissed PiP or runtime stopped it).
    public mutating func markDidStop() {
        isOptedIn = false
        isPresenting = false
    }

    public mutating func setSupported(_ supported: Bool) {
        isSupported = supported
        if !supported {
            isOptedIn = false
            isPresenting = false
        }
    }

    /// Locking immediately tears down PiP and clears opt-in so unlocking never
    /// pops a surprise PiP window without explicit re-opt-in.
    public mutating func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            isOptedIn = false
            isPresenting = false
        }
    }

    public mutating func setAuthenticated(_ authenticated: Bool) {
        isAuthenticated = authenticated
        if !authenticated {
            status = .idle
            isOptedIn = false
            isPresenting = false
        }
    }

    public mutating func applyStatus(_ payload: PiPStatusSyncPayload) {
        status = payload
        if !payload.hasMonitorableActivity {
            isOptedIn = false
            isPresenting = false
        }
    }

    /// Merges aggregate counts from `syncNavState` so iPad Live Status Pill opt-in
    /// works even before a dedicated `syncPiPStatus` frame arrives.
    public mutating func applyNavCounts(
        runningAgents: Int,
        pendingApprovals: Int,
        nowEpochSec: Int
    ) {
        let clampedRunning = max(0, min(PiPStatusLimits.maxCount, runningAgents))
        let clampedApprovals = max(0, min(PiPStatusLimits.maxCount, pendingApprovals))
        let nextKind: PiPStatusSourceKind
        let nextPhase: PiPStatusPhase
        let nextStarted: Int?

        if clampedApprovals > 0 {
            nextKind = .agent
            nextPhase = .waitingApproval
            nextStarted = status.startedAtEpochSec
        } else if clampedRunning > 0 {
            nextKind = .agent
            nextPhase = .running
            nextStarted = status.startedAtEpochSec ?? nowEpochSec
        } else if let ci = status.ciPhase {
            nextKind = .ci
            nextPhase = ci
            nextStarted = nil
        } else {
            nextKind = .idle
            nextPhase = .idle
            nextStarted = nil
        }

        let merged = PiPStatusSyncPayload(
            activeKind: nextKind,
            agentKind: status.agentKind,
            phase: nextPhase,
            pendingApprovals: clampedApprovals,
            runningAgents: clampedRunning,
            ciPhase: status.ciPhase,
            startedAtEpochSec: nextStarted
        )
        applyStatus(merged)
    }

    public mutating func resetOnServerSwitchOrDelete() {
        status = .idle
        isAuthenticated = false
        isOptedIn = false
        isPresenting = false
    }
}
