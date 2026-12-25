import Foundation

/// Closed enum of high-level route categories signaled by `syncNavState`.
///
/// Only fixed route categories cross the bridge — never note paths, shell
/// commands, prompts, or file paths.
public enum NativeNavRouteKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case home
    case agents
    case notes
    case hub
    case chat
    case terminal
    case notesBreakout = "notes-breakout"
    case inkBreakout = "ink-breakout"
    case other

    /// Top-level views that permit the floating glass bottom dock.
    ///
    /// Chat, Terminal, Notes/Ink Breakout, and nested detail routes strictly
    /// collapse the dock even if the web client requests `showDock: true`.
    public var allowsBottomDock: Bool {
        switch self {
        case .home, .agents, .notes, .hub:
            return true
        case .chat, .terminal, .notesBreakout, .inkBreakout, .other:
            return false
        }
    }

    /// True on distraction-free Notes or Ink Breakout windows where the iPad
    /// live status pill surfaces background agent / approval counts.
    public var isBreakout: Bool {
        self == .notesBreakout || self == .inkBreakout
    }
}

/// Closed enum of selectable tabs inside `NativeBottomDockView`.
public enum NativeDockTab: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case home
    case agents
    case notes
    case hub

    public var title: String {
        switch self {
        case .home: return "Home"
        case .agents: return "Agents"
        case .notes: return "Notes"
        case .hub: return "Hub"
        }
    }

    public var systemImage: String {
        switch self {
        case .home: return "house"
        case .agents: return "cpu"
        case .notes: return "doc.text"
        case .hub: return "server.rack"
        }
    }

    public var activeSystemImage: String {
        switch self {
        case .home: return "house.fill"
        case .agents: return "cpu.fill"
        case .notes: return "doc.text.fill"
        case .hub: return "server.rack"
        }
    }
}

/// Closed enum of agent types displayed in `ApprovalBannerView`.
///
/// Banner copy is strictly derived from this enum so no command, diff, tool
/// argument, prompt, or file path can ever be rendered in native chrome.
public enum NativeApprovalAgentKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case coding
    case pocket

    /// Fixed generic banner headline (never dynamic user or tool text).
    public var bannerTitle: String {
        switch self {
        case .coding:
            return "Coding Agent — Approval needed"
        case .pocket:
            return "Pocket Agent — Approval needed"
        }
    }

    public var shortLabel: String {
        switch self {
        case .coding:
            return "Coding Agent"
        case .pocket:
            return "Pocket Agent"
        }
    }
}

/// Closed enum of voice capture modes signaled by `syncVoiceState`.
public enum NativeVoiceMode: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case geminiLive = "gemini-live"
    case liveListen = "live-listen"
    case dictation = "dictation"
    case ptt = "ptt"

    /// Fixed generic title for `VoiceHUDView` and Lock Screen Now Playing.
    public var displayTitle: String {
        switch self {
        case .geminiLive: return "Gemini Live"
        case .liveListen: return "Live Listen"
        case .dictation: return "Note Dictation"
        case .ptt: return "Voice Input"
        }
    }

    /// Compact title for the floating `VoiceHUDView` pill.
    public var compactTitle: String {
        switch self {
        case .geminiLive: return "Gemini Live"
        case .liveListen: return "Live Listen"
        case .dictation: return "Dictation"
        case .ptt: return "Voice"
        }
    }

    /// Continuous voice modes support Mute/Unmute; push-to-talk only stops.
    public var supportsMute: Bool {
        self != .ptt
    }
}

/// Closed enum of Native -> Web chrome actions dispatched over
/// `CustomEvent('pocketagent:native-chrome-action')`.
public enum NativeChromeActionKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case dockTab = "dock-tab"
    case quickCapture = "quick-capture"
    case approvalOpen = "approval-open"
    case approvalAllow = "approval-allow"
    case approvalDeny = "approval-deny"
    case voiceToggleMute = "voice-toggle-mute"
    case voiceMute = "voice-mute"
    case voiceUnmute = "voice-unmute"
    case voiceStop = "voice-stop"
    case voiceInterrupt = "voice-interrupt"
    case voicePttToggle = "voice-ptt-toggle"
    case voiceStart = "voice-start"
    case voiceModeClose = "voice-mode-close"
    case statusPillOpenAgents = "status-pill-open-agents"
}

/// Provenance tag describing which native chrome surface triggered an action.
public enum NativeChromeActionSource: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case dock
    case approvalBanner = "approval-banner"
    case voiceHud = "voice-hud"
    case voiceMode = "voice-mode"
    case remoteCommand = "remote-command"
    case statusPill = "status-pill"
}

/// Hardware/Lock Screen media commands received from `MPRemoteCommandCenter`.
public enum NativeRemoteMediaCommand: String, Equatable, Hashable, Sendable, CaseIterable {
    case togglePlayPause
    case pause
    case play
    case stop
}

/// Validated `syncNavState` bridge payload.
public struct NavStateSyncPayload: Codable, Equatable, Hashable, Sendable {
    public let routeKind: NativeNavRouteKind
    public let isHub: Bool
    public let activeTab: NativeDockTab?
    public let pendingApprovals: Int
    public let runningAgents: Int
    public let showDock: Bool

    public static let empty = NavStateSyncPayload(
        routeKind: .other,
        isHub: false,
        activeTab: nil,
        pendingApprovals: 0,
        runningAgents: 0,
        showDock: false
    )

    public init(
        routeKind: NativeNavRouteKind,
        isHub: Bool,
        activeTab: NativeDockTab?,
        pendingApprovals: Int,
        runningAgents: Int,
        showDock: Bool
    ) {
        self.routeKind = routeKind
        self.isHub = isHub
        self.activeTab = activeTab
        self.pendingApprovals = pendingApprovals
        self.runningAgents = runningAgents
        self.showDock = showDock
    }
}

/// Validated `showApprovalBanner` bridge payload (privacy-minimal: opaque IDs,
/// closed agent kind, and safe relative route only).
public struct ApprovalBannerPayload: Codable, Equatable, Hashable, Sendable, Identifiable {
    public var id: String { approvalId }

    public let approvalId: String
    public let sessionId: String
    public let hostId: String?
    public let agentKind: NativeApprovalAgentKind
    public let url: String

    public init(
        approvalId: String,
        sessionId: String,
        hostId: String? = nil,
        agentKind: NativeApprovalAgentKind,
        url: String
    ) {
        self.approvalId = approvalId
        self.sessionId = sessionId
        self.hostId = hostId
        self.agentKind = agentKind
        self.url = url
    }
}

/// Validated `dismissApprovalBanner` bridge payload.
public struct DismissApprovalBannerPayload: Codable, Equatable, Hashable, Sendable {
    public let approvalId: String

    public init(approvalId: String) {
        self.approvalId = approvalId
    }
}

/// Validated `syncVoiceState` bridge payload.
public struct VoiceStateSyncPayload: Codable, Equatable, Hashable, Sendable {
    public let active: Bool
    public let mode: NativeVoiceMode?
    public let muted: Bool
    public let level: Double
    public let playbackLevel: Double
    public let phase: NativeVoicePhase?
    public let caption: VoiceCaptionUpdate?
    public let turnEvent: NativeVoiceTurnEvent?

    public static let inactive = VoiceStateSyncPayload(
        active: false,
        mode: nil,
        muted: false,
        level: 0,
        playbackLevel: 0,
        phase: nil,
        caption: nil,
        turnEvent: nil
    )

    public init(
        active: Bool,
        mode: NativeVoiceMode?,
        muted: Bool,
        level: Double,
        playbackLevel: Double = 0,
        phase: NativeVoicePhase? = nil,
        caption: VoiceCaptionUpdate? = nil,
        turnEvent: NativeVoiceTurnEvent? = nil
    ) {
        self.active = active
        self.mode = mode
        self.muted = muted
        self.level = level
        self.playbackLevel = playbackLevel
        self.phase = phase
        self.caption = caption
        self.turnEvent = turnEvent
    }
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-chrome-action')`.
public struct NativeChromeActionPayload: Codable, Equatable, Hashable, Sendable {
    public let action: NativeChromeActionKind
    public let tab: NativeDockTab?
    public let approvalId: String?
    public let sessionId: String?
    public let hostId: String?
    public let agentKind: NativeApprovalAgentKind?
    public let url: String?
    public let source: NativeChromeActionSource

    public init(
        action: NativeChromeActionKind,
        tab: NativeDockTab? = nil,
        approvalId: String? = nil,
        sessionId: String? = nil,
        hostId: String? = nil,
        agentKind: NativeApprovalAgentKind? = nil,
        url: String? = nil,
        source: NativeChromeActionSource
    ) {
        self.action = action
        self.tab = tab
        self.approvalId = approvalId
        self.sessionId = sessionId
        self.hostId = hostId
        self.agentKind = agentKind
        self.url = url
        self.source = source
    }
}

/// Hard caps and strict key allowlists for PA-348 privacy-safe native chrome messages.
public enum NativeChromeLimits {
    public static let maxCount = 999
    public static let maxIDLength = 128
    public static let maxURLLength = 512
    public static let maxApprovalQueueDepth = 20

    public static let syncNavStateKeys: Set<String> = [
        "type",
        "routeKind",
        "isHub",
        "activeTab",
        "pendingApprovals",
        "runningAgents",
        "showDock",
    ]

    public static let showApprovalBannerKeys: Set<String> = [
        "type",
        "approvalId",
        "sessionId",
        "hostId",
        "agentKind",
        "url",
    ]

    public static let dismissApprovalBannerKeys: Set<String> = [
        "type",
        "approvalId",
    ]

    public static let syncVoiceStateKeys: Set<String> = [
        "type",
        "active",
        "mode",
        "muted",
        "level",
        "playbackLevel",
        "phase",
        "caption",
        "turnEvent",
    ]
}

/// Strict allowlist, closed-enum, and privacy-bound validator for PA-348 bridge payloads.
public enum NativeChromeValidator {
    private static let sensitiveQueryParamNames: Set<String> = [
        "token",
        "secret",
        "auth",
        "password",
        "passwd",
        "key",
        "apikey",
        "api_key",
        "cookie",
        "session",
        "prompt",
        "command",
        "cmd",
        "diff",
        "body",
    ]

    public static func isValidOpaqueID(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.count <= NativeChromeLimits.maxIDLength else {
            return false
        }
        return raw.unicodeScalars.allSatisfy { scalar in
            let v = scalar.value
            return (v >= 0x30 && v <= 0x39) // 0-9
                || (v >= 0x41 && v <= 0x5A) // A-Z
                || (v >= 0x61 && v <= 0x7A) // a-z
                || v == 0x2D // -
                || v == 0x2E // .
                || v == 0x3A // :
                || v == 0x5F // _
        }
    }

    public static func decodeSyncNavState(from rawDict: [String: Any]) throws -> NavStateSyncPayload {
        try validateAllowedKeys(rawDict, allowed: NativeChromeLimits.syncNavStateKeys)

        guard let rawRouteKind = rawDict["routeKind"] as? String,
              let routeKind = NativeNavRouteKind(rawValue: rawRouteKind) else {
            throw BridgeMessageError.invalidField("routeKind")
        }

        let isHub = try requireBool(rawDict["isHub"], field: "isHub")
        let showDock = try requireBool(rawDict["showDock"], field: "showDock")
        let pendingApprovals = try requireBoundedInt(
            rawDict["pendingApprovals"],
            field: "pendingApprovals",
            min: 0,
            max: NativeChromeLimits.maxCount
        )
        let runningAgents = try requireBoundedInt(
            rawDict["runningAgents"],
            field: "runningAgents",
            min: 0,
            max: NativeChromeLimits.maxCount
        )

        let activeTab: NativeDockTab?
        if let rawTab = rawDict["activeTab"], !(rawTab is NSNull) {
            guard let tabString = rawTab as? String,
                  let parsed = NativeDockTab(rawValue: tabString) else {
                throw BridgeMessageError.invalidField("activeTab")
            }
            activeTab = parsed
        } else {
            activeTab = nil
        }

        return NavStateSyncPayload(
            routeKind: routeKind,
            isHub: isHub,
            activeTab: activeTab,
            pendingApprovals: pendingApprovals,
            runningAgents: runningAgents,
            showDock: showDock
        )
    }

    public static func decodeShowApprovalBanner(
        from rawDict: [String: Any],
        originGuard: OriginGuard?
    ) throws -> ApprovalBannerPayload {
        try validateAllowedKeys(rawDict, allowed: NativeChromeLimits.showApprovalBannerKeys)

        guard let rawApprovalID = rawDict["approvalId"] as? String else {
            throw BridgeMessageError.invalidField("approvalId")
        }
        let approvalID = rawApprovalID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidOpaqueID(approvalID) else {
            throw BridgeMessageError.invalidField("approvalId")
        }

        guard let rawSessionID = rawDict["sessionId"] as? String else {
            throw BridgeMessageError.invalidField("sessionId")
        }
        let sessionID = rawSessionID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidOpaqueID(sessionID) else {
            throw BridgeMessageError.invalidField("sessionId")
        }

        let hostID: String?
        if let rawHost = rawDict["hostId"], !(rawHost is NSNull) {
            guard let hostString = rawHost as? String else {
                throw BridgeMessageError.invalidField("hostId")
            }
            let trimmedHost = hostString.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmedHost.isEmpty {
                hostID = nil
            } else {
                guard isValidOpaqueID(trimmedHost) else {
                    throw BridgeMessageError.invalidField("hostId")
                }
                hostID = trimmedHost
            }
        } else {
            hostID = nil
        }

        guard let rawAgentKind = rawDict["agentKind"] as? String,
              let agentKind = NativeApprovalAgentKind(rawValue: rawAgentKind) else {
            throw BridgeMessageError.invalidField("agentKind")
        }

        guard let rawURL = rawDict["url"] as? String else {
            throw BridgeMessageError.invalidField("url")
        }
        let trimmedURL = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedURL.isEmpty, trimmedURL.count <= NativeChromeLimits.maxURLLength else {
            throw BridgeMessageError.invalidField("url")
        }
        try BridgeMessageDecoder.validateSameOriginOrRelativeURL(trimmedURL, originGuard: originGuard)

        let normalizedHashRoute: String
        if let hashCandidate = extractHashRoute(from: trimmedURL) {
            normalizedHashRoute = hashCandidate
        } else {
            throw BridgeMessageError.unsafeURL(trimmedURL)
        }
        guard !containsSensitiveQueryParameter(normalizedHashRoute) else {
            throw BridgeMessageError.unsafeURL(trimmedURL)
        }

        return ApprovalBannerPayload(
            approvalId: approvalID,
            sessionId: sessionID,
            hostId: hostID,
            agentKind: agentKind,
            url: normalizedHashRoute
        )
    }

    public static func decodeDismissApprovalBanner(
        from rawDict: [String: Any]
    ) throws -> DismissApprovalBannerPayload {
        try validateAllowedKeys(rawDict, allowed: NativeChromeLimits.dismissApprovalBannerKeys)

        guard let rawApprovalID = rawDict["approvalId"] as? String else {
            throw BridgeMessageError.invalidField("approvalId")
        }
        let approvalID = rawApprovalID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidOpaqueID(approvalID) else {
            throw BridgeMessageError.invalidField("approvalId")
        }
        return DismissApprovalBannerPayload(approvalId: approvalID)
    }

    public static func decodeSyncVoiceState(from rawDict: [String: Any]) throws -> VoiceStateSyncPayload {
        try validateAllowedKeys(rawDict, allowed: NativeChromeLimits.syncVoiceStateKeys)

        let active = try requireBool(rawDict["active"], field: "active")
        let muted = try requireBool(rawDict["muted"], field: "muted")
        let level = try requireBoundedDouble(rawDict["level"], field: "level", min: 0.0, max: 1.0)

        let playbackLevel: Double
        if let rawPlayback = rawDict["playbackLevel"], !(rawPlayback is NSNull) {
            playbackLevel = try requireBoundedDouble(rawPlayback, field: "playbackLevel", min: 0.0, max: 1.0)
        } else {
            playbackLevel = 0.0
        }

        let phase: NativeVoicePhase?
        if let rawPhase = rawDict["phase"], !(rawPhase is NSNull) {
            guard let phaseString = rawPhase as? String,
                  let parsed = NativeVoicePhase(rawValue: phaseString) else {
                throw BridgeMessageError.invalidField("phase")
            }
            phase = parsed
        } else {
            phase = nil
        }

        let caption: VoiceCaptionUpdate?
        if let rawCaption = rawDict["caption"], !(rawCaption is NSNull) {
            caption = try VoiceModeValidator.decodeCaptionUpdate(from: rawCaption)
        } else {
            caption = nil
        }

        let turnEvent: NativeVoiceTurnEvent?
        if let rawTurnEvent = rawDict["turnEvent"], !(rawTurnEvent is NSNull) {
            guard let eventString = rawTurnEvent as? String,
                  let parsed = NativeVoiceTurnEvent(rawValue: eventString) else {
                throw BridgeMessageError.invalidField("turnEvent")
            }
            turnEvent = parsed
        } else {
            turnEvent = nil
        }

        let mode: NativeVoiceMode?
        if let rawMode = rawDict["mode"], !(rawMode is NSNull) {
            guard let modeString = rawMode as? String,
                  let parsed = NativeVoiceMode(rawValue: modeString) else {
                throw BridgeMessageError.invalidField("mode")
            }
            mode = parsed
        } else {
            if active {
                throw BridgeMessageError.invalidField("mode")
            }
            mode = nil
        }

        return VoiceStateSyncPayload(
            active: active,
            mode: mode,
            muted: muted,
            level: level,
            playbackLevel: playbackLevel,
            phase: phase,
            caption: caption,
            turnEvent: turnEvent
        )
    }

    private static func validateAllowedKeys(
        _ rawDict: [String: Any],
        allowed: Set<String>
    ) throws {
        for key in rawDict.keys.sorted() where !allowed.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }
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

    private static func requireBoundedDouble(
        _ raw: Any?,
        field: String,
        min minVal: Double,
        max maxVal: Double
    ) throws -> Double {
        guard let number = raw as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID() else {
            throw BridgeMessageError.invalidField(field)
        }
        let doubleValue = number.doubleValue
        guard doubleValue.isFinite,
              doubleValue >= minVal,
              doubleValue <= maxVal else {
            throw BridgeMessageError.invalidField(field)
        }
        return doubleValue
    }

    private static func extractHashRoute(from raw: String) -> String? {
        if raw.hasPrefix("#") || raw.hasPrefix("/#") {
            return DeepLinkRouter.normalizeHashRoute(raw)
        }
        let lower = raw.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://"),
           let parsed = URL(string: raw),
           let fragment = parsed.fragment, !fragment.isEmpty {
            return DeepLinkRouter.normalizeHashRoute("#\(fragment)")
        }
        return nil
    }

    private static func containsSensitiveQueryParameter(_ route: String) -> Bool {
        guard let qIndex = route.firstIndex(of: "?") else { return false }
        let query = String(route[route.index(after: qIndex)...])
        for part in query.split(separator: "&") {
            let name = part.split(separator: "=", maxSplits: 1).first.map(String.init) ?? ""
            if sensitiveQueryParamNames.contains(name.lowercased()) {
                return true
            }
        }
        return false
    }
}

// MARK: - Foundation-only State Machines (unit-testable in PocketAgentCoreTests)

/// Pure state machine governing `NativeBottomDockView` visibility, tabs, badge
/// formatting, Server Switcher fallback, and bottom safe-area inset reservation.
public struct NativeDockStateMachine: Equatable, Sendable {
    public var nav: NavStateSyncPayload
    public var isAuthenticated: Bool
    public var isLocked: Bool
    public var isKeyboardVisible: Bool
    public var isPresentedAsSheet: Bool
    public var hasLoadError: Bool

    public init(
        nav: NavStateSyncPayload = .empty,
        isAuthenticated: Bool = false,
        isLocked: Bool = false,
        isKeyboardVisible: Bool = false,
        isPresentedAsSheet: Bool = false,
        hasLoadError: Bool = false
    ) {
        self.nav = nav
        self.isAuthenticated = isAuthenticated
        self.isLocked = isLocked
        self.isKeyboardVisible = isKeyboardVisible
        self.isPresentedAsSheet = isPresentedAsSheet
        self.hasLoadError = hasLoadError
    }

    /// Dock is visible ONLY on authenticated top-level views while unlocked,
    /// without an open soft keyboard, modal sheet presentation, or load error.
    public var isVisible: Bool {
        isAuthenticated
            && !isLocked
            && !isKeyboardVisible
            && !isPresentedAsSheet
            && !hasLoadError
            && nav.showDock
            && nav.routeKind.allowsBottomDock
    }

    /// Web view reserves matching bottom safe-area inset strictly while visible.
    public var shouldReserveBottomInset: Bool {
        isVisible
    }

    /// Shows the standalone edge `...` switcher only when the dock is collapsed
    /// so fewer floating buttons clutter top-level views.
    public var shouldShowFloatingEdgeSwitcher: Bool {
        !isLocked && !hasLoadError && !isPresentedAsSheet && !isVisible
    }

    public var visibleTabs: [NativeDockTab] {
        nav.isHub ? [.home, .agents, .notes, .hub] : [.home, .agents, .notes]
    }

    public var pendingApprovalsBadgeText: String? {
        guard nav.pendingApprovals > 0 else { return nil }
        return nav.pendingApprovals > 99 ? "99+" : "\(nav.pendingApprovals)"
    }

    public func actionForTabTap(_ tab: NativeDockTab) -> NativeChromeActionPayload? {
        guard AppLockPolicy.allows(chromeAction: .dockTab, isLocked: isLocked) else {
            return nil
        }
        if tab == .hub && !nav.isHub {
            return nil
        }
        return NativeChromeActionPayload(
            action: .dockTab,
            tab: tab,
            source: .dock
        )
    }

    public func actionForQuickCapture() -> NativeChromeActionPayload? {
        guard AppLockPolicy.allows(chromeAction: .quickCapture, isLocked: isLocked) else {
            return nil
        }
        return NativeChromeActionPayload(
            action: .quickCapture,
            source: .dock
        )
    }

    public mutating func clearOnLogoutOrServerSwitch() {
        nav = .empty
        isAuthenticated = false
        isKeyboardVisible = false
    }
}

/// Explicit user decision buttons on `ApprovalBannerView`.
public enum NativeApprovalBannerDecision: Equatable, Hashable, Sendable {
    case open
    case allow
    case deny

    public var chromeActionKind: NativeChromeActionKind {
        switch self {
        case .open: return .approvalOpen
        case .allow: return .approvalAllow
        case .deny: return .approvalDeny
        }
    }
}

/// Result of enqueueing a `showApprovalBanner` message into `NativeApprovalBannerQueue`.
public enum ApprovalBannerEnqueueResult: Equatable, Sendable {
    /// Banner became the frontmost visible banner immediately (trigger `warning` haptic).
    case presented
    /// Banner was queued behind an already-visible banner.
    case queued
    /// Banner `approvalId` was already tracked (refreshed in place without re-alerting).
    case duplicate
    /// App Lock was active; banner is deferred without displaying or firing haptics until unlock.
    case deferredWhileLocked
}

/// Pure FIFO approval banner queue enforcing:
/// - Never auto-approve (zero timers, explicit user tap required).
/// - Strict App Lock gating (hidden while locked; incoming banners defer until
///   unlock; Open/Allow/Deny actions denied while locked; dismiss works while locked).
/// - Bounded queue capacity (`NativeChromeLimits.maxApprovalQueueDepth`).
public struct NativeApprovalBannerQueue: Equatable, Sendable {
    public private(set) var visibleQueue: [ApprovalBannerPayload]
    public private(set) var deferredQueue: [ApprovalBannerPayload]

    public init(
        visibleQueue: [ApprovalBannerPayload] = [],
        deferredQueue: [ApprovalBannerPayload] = []
    ) {
        self.visibleQueue = visibleQueue
        self.deferredQueue = deferredQueue
    }

    public func currentBanner(isLocked: Bool) -> ApprovalBannerPayload? {
        guard !isLocked else { return nil }
        return visibleQueue.first
    }

    public func additionalQueuedCount(isLocked: Bool) -> Int {
        guard !isLocked else { return 0 }
        return max(0, visibleQueue.count - 1)
    }

    @discardableResult
    public mutating func enqueue(
        _ banner: ApprovalBannerPayload,
        isLocked: Bool
    ) -> ApprovalBannerEnqueueResult {
        if let idx = visibleQueue.firstIndex(where: { $0.approvalId == banner.approvalId }) {
            visibleQueue[idx] = banner
            return .duplicate
        }
        if let idx = deferredQueue.firstIndex(where: { $0.approvalId == banner.approvalId }) {
            deferredQueue[idx] = banner
            return .duplicate
        }

        if isLocked {
            if deferredQueue.count >= NativeChromeLimits.maxApprovalQueueDepth {
                deferredQueue.removeFirst()
            }
            deferredQueue.append(banner)
            return .deferredWhileLocked
        }

        let wasEmpty = visibleQueue.isEmpty
        if visibleQueue.count >= NativeChromeLimits.maxApprovalQueueDepth {
            visibleQueue.removeFirst()
        }
        visibleQueue.append(banner)
        return wasEmpty ? .presented : .queued
    }

    /// Promotes deferred banners into the visible queue upon unlock.
    /// Returns `true` if a newly visible head banner should alert with a `warning` haptic.
    @discardableResult
    public mutating func promoteDeferredOnUnlock(isLocked: Bool) -> Bool {
        guard !isLocked, !deferredQueue.isEmpty else { return false }
        let previousHeadID = visibleQueue.first?.approvalId
        let toPromote = deferredQueue
        deferredQueue.removeAll()
        for banner in toPromote {
            if let idx = visibleQueue.firstIndex(where: { $0.approvalId == banner.approvalId }) {
                visibleQueue[idx] = banner
                continue
            }
            if visibleQueue.count >= NativeChromeLimits.maxApprovalQueueDepth {
                visibleQueue.removeFirst()
            }
            visibleQueue.append(banner)
        }
        let newHeadID = visibleQueue.first?.approvalId
        return newHeadID != nil && newHeadID != previousHeadID
    }

    /// Dismisses an approval banner by ID from both visible and deferred queues
    /// (allowed even while locked so resolved approvals never flash on unlock).
    @discardableResult
    public mutating func dismiss(approvalID: String) -> Bool {
        let beforeVisible = visibleQueue.count
        let beforeDeferred = deferredQueue.count
        visibleQueue.removeAll { $0.approvalId == approvalID }
        deferredQueue.removeAll { $0.approvalId == approvalID }
        return visibleQueue.count != beforeVisible || deferredQueue.count != beforeDeferred
    }

    /// Hides the visible head banner locally without deciding (never approves or denies).
    @discardableResult
    public mutating func dismissCurrentLocallyWithoutDecision(isLocked: Bool) -> Bool {
        guard !isLocked, !visibleQueue.isEmpty else { return false }
        visibleQueue.removeFirst()
        return true
    }

    /// Processes an explicit human tap on Open / Allow / Deny.
    /// Strictly returns `nil` when `isLocked` is true (never defers Allow/Deny).
    public mutating func triggerDecision(
        _ decision: NativeApprovalBannerDecision,
        isLocked: Bool
    ) -> NativeChromeActionPayload? {
        guard AppLockPolicy.allows(chromeAction: decision.chromeActionKind, isLocked: isLocked),
              !visibleQueue.isEmpty else {
            return nil
        }
        let banner = visibleQueue.removeFirst()
        return NativeChromeActionPayload(
            action: decision.chromeActionKind,
            approvalId: banner.approvalId,
            sessionId: banner.sessionId,
            hostId: banner.hostId,
            agentKind: banner.agentKind,
            url: banner.url,
            source: .approvalBanner
        )
    }

    public mutating func clearAll() {
        visibleQueue.removeAll()
        deferredQueue.removeAll()
    }
}

/// Pure Lock Screen / Now Playing metadata snapshot derived from active voice state.
/// Carries strictly fixed generic strings — never transcripts, prompts, or secrets.
public struct VoiceNowPlayingSnapshot: Equatable, Hashable, Sendable {
    public let title: String
    public let subtitle: String
    public let playbackRate: Double
    public let isLiveStream: Bool

    public init(
        title: String,
        subtitle: String,
        playbackRate: Double,
        isLiveStream: Bool = true
    ) {
        self.title = title
        self.subtitle = subtitle
        self.playbackRate = playbackRate
        self.isLiveStream = isLiveStream
    }
}

/// Pure state machine governing `VoiceHUDView`, `MPNowPlayingInfoCenter` metadata,
/// and `MPRemoteCommandCenter` (AirPods stem / Lock Screen) command routing.
public struct NativeVoiceHUDStateMachine: Equatable, Sendable {
    public var voice: VoiceStateSyncPayload
    public var hasAudioLease: Bool

    public init(
        voice: VoiceStateSyncPayload = .inactive,
        hasAudioLease: Bool = false
    ) {
        self.voice = voice
        self.hasAudioLease = hasAudioLease
    }

    /// Compact floating Voice HUD pill is visible only while active and unlocked.
    public func isHUDVisible(isLocked: Bool) -> Bool {
        !isLocked && voice.active && voice.mode != nil
    }

    /// `MPRemoteCommandCenter` targets are active strictly while a voice lease is held.
    public var shouldRegisterRemoteCommands: Bool {
        hasAudioLease
    }

    /// Now Playing metadata is published strictly while a voice lease is held and
    /// cleared immediately (`nil`) when the lease releases.
    public var nowPlayingSnapshot: VoiceNowPlayingSnapshot? {
        guard hasAudioLease else { return nil }
        let title = voice.mode?.displayTitle ?? "PocketAgent Voice"
        let subtitle = voice.muted ? "PocketAgent · Muted" : "PocketAgent · Live"
        return VoiceNowPlayingSnapshot(
            title: title,
            subtitle: subtitle,
            playbackRate: voice.muted ? 0.0 : 1.0,
            isLiveStream: true
        )
    }

    /// Computes normalized reactive level bar heights (`0.16...1.0`) for `VoiceHUDView`.
    public static func barLevels(
        level: Double,
        muted: Bool,
        barCount: Int = 5
    ) -> [Double] {
        let count = max(1, barCount)
        let baseline = 0.18
        guard !muted, level.isFinite, level > 0.001 else {
            return Array(repeating: baseline, count: count)
        }
        let clamped = min(1.0, max(0.0, level))
        // Emphasize quiet conversational RMS (~0.02..0.25) smoothly without clipping.
        let shaped = min(1.0, pow(clamped, 0.55))
        let mid = Double(count - 1) / 2.0
        return (0..<count).map { index in
            let distance = mid > 0 ? abs(Double(index) - mid) / mid : 0.0
            let weight = 1.0 - (distance * 0.42)
            return min(1.0, max(baseline, baseline + (1.0 - baseline) * shaped * weight))
        }
    }

    public mutating func applyVoiceSync(_ payload: VoiceStateSyncPayload) {
        voice = payload
    }

    public mutating func setAudioLease(_ active: Bool) {
        hasAudioLease = active
        if !active {
            voice = .inactive
        }
    }

    public mutating func clearAll() {
        hasAudioLease = false
        voice = .inactive
    }

    public func actionForHUDToggleMute(isLocked: Bool) -> NativeChromeActionPayload? {
        guard AppLockPolicy.allows(chromeAction: .voiceToggleMute, isLocked: isLocked),
              voice.active,
              voice.mode?.supportsMute == true else {
            return nil
        }
        return NativeChromeActionPayload(
            action: .voiceToggleMute,
            source: .voiceHud
        )
    }

    public func actionForHUDStop(isLocked: Bool) -> NativeChromeActionPayload? {
        guard AppLockPolicy.allows(chromeAction: .voiceStop, isLocked: isLocked),
              voice.active else {
            return nil
        }
        return NativeChromeActionPayload(
            action: .voiceStop,
            source: .voiceHud
        )
    }

    /// Resolves an AirPods stem squeeze / Lock Screen media control command while
    /// a voice lease is held.
    ///
    /// - Without an active lease, every command is ignored (`nil`).
    /// - When App Lock is OFF (`isLocked == false`, including normal iOS screen lock
    ///   in a pocket), `togglePlayPause`, `pause`, `play`, and `stop` all work.
    /// - When App Lock is active (`isLocked == true`), `stop` and `pause` (or
    ///   `togglePlayPause` when currently unmuted) safely silence/end the active turn,
    ///   while `play`/unmute is strictly denied.
    public func actionForRemoteCommand(
        _ command: NativeRemoteMediaCommand,
        isLocked: Bool
    ) -> NativeChromeActionPayload? {
        guard let kind = AppLockPolicy.resolveRemoteVoiceCommand(
            command,
            isLocked: isLocked,
            isMuted: voice.muted,
            hasActiveAudioLease: hasAudioLease
        ) else {
            return nil
        }
        return NativeChromeActionPayload(
            action: kind,
            source: .remoteCommand
        )
    }
}

/// Pure state machine governing `LiveStatusPillView` on iPad Notes / Ink Breakout windows.
public struct NativeLiveStatusPillStateMachine: Equatable, Sendable {
    public var nav: NavStateSyncPayload
    public var isIPad: Bool
    public var isAuthenticated: Bool
    public var isLocked: Bool
    public var hasLoadError: Bool
    public var isCollapsed: Bool

    public init(
        nav: NavStateSyncPayload = .empty,
        isIPad: Bool = false,
        isAuthenticated: Bool = false,
        isLocked: Bool = false,
        hasLoadError: Bool = false,
        isCollapsed: Bool = false
    ) {
        self.nav = nav
        self.isIPad = isIPad
        self.isAuthenticated = isAuthenticated
        self.isLocked = isLocked
        self.hasLoadError = hasLoadError
        self.isCollapsed = isCollapsed
    }

    public var isVisible: Bool {
        isIPad
            && isAuthenticated
            && !isLocked
            && !hasLoadError
            && nav.routeKind.isBreakout
            && (nav.runningAgents > 0 || nav.pendingApprovals > 0)
    }

    public var hasPendingApprovals: Bool {
        nav.pendingApprovals > 0
    }

    public var collapsedBadgeCount: Int {
        nav.pendingApprovals > 0 ? nav.pendingApprovals : nav.runningAgents
    }

    public var statusLabel: String? {
        let approvals = nav.pendingApprovals
        let running = nav.runningAgents
        guard approvals > 0 || running > 0 else { return nil }
        let approvalText = approvals == 1 ? "1 approval waiting" : "\(approvals) approvals waiting"
        let runningText = running == 1 ? "1 agent running" : "\(running) agents running"
        if approvals > 0 && running > 0 {
            return "\(approvalText) · \(running) running"
        }
        return approvals > 0 ? approvalText : runningText
    }

    public var agentsTargetHashRoute: String {
        nav.isHub ? "#/hub/agents" : "#/agents"
    }

    public func actionForTapOpenAgents() -> NativeChromeActionPayload? {
        guard AppLockPolicy.allows(chromeAction: .statusPillOpenAgents, isLocked: isLocked),
              isVisible else {
            return nil
        }
        return NativeChromeActionPayload(
            action: .statusPillOpenAgents,
            url: agentsTargetHashRoute,
            source: .statusPill
        )
    }

    public mutating func clearOnLogoutOrServerSwitch() {
        nav = .empty
        isAuthenticated = false
        isCollapsed = false
    }
}
