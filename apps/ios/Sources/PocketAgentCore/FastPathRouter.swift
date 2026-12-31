import Combine
import Foundation

/// Active top-level presentation mode when Fast-Path mode is enabled vs disabled (PA-361).
public enum FastPathSurface: Equatable, Sendable {
    /// Zero-WebView pure SwiftUI `NavigationSplitView` Home/Fleet browser + streaming Chat.
    case native
    /// Full pre-warmed `WKWebView` surface (terminals, Notes/Ink, Excalidraw, `/code/`, or login).
    case webView(WebViewHandoffReason)

    public var isNative: Bool {
        if case .native = self { return true }
        return false
    }

    public var isWebView: Bool {
        !isNative
    }
}

/// Explains why the shell is currently presenting `WKWebView` so returning to
/// Native Home (e.g. after 401 login or leaving a terminal/Notes vault) is seamless.
public enum WebViewHandoffReason: String, Equatable, Hashable, Sendable, CaseIterable {
    case fastPathDisabled
    case authRequired
    case terminal
    case notes
    case fullWebView
    case compose
    case route
}

/// Lifecycle of silent off-screen `PocketWebViewController` pre-warming while
/// the native fast-path is active.
public enum FastPathWebWarmupState: String, Equatable, Hashable, Sendable {
    case idle
    case warming
    case ready
}

/// Detail selection inside `NativeHomeView`'s `NavigationSplitView`.
public enum FastPathTargetSelection: Identifiable, Equatable, Hashable, Sendable {
    case plannerChat(
        chatID: String,
        hostID: String?,
        title: String,
        workspaceName: String?,
        skipToolApprovalsEnabled: Bool = false
    )
    case codingSession(
        sessionID: String,
        hostID: String?,
        title: String,
        agentDisplayName: String,
        cwd: String?,
        isLive: Bool,
        skipPermissionsEnabled: Bool = false
    )
    case terminalSession(
        sessionID: String,
        hostID: String?,
        title: String,
        agentDisplayName: String,
        cwd: String?,
        isLive: Bool,
        adopted: Bool = false,
        skipPermissionsEnabled: Bool = false
    )
    case conversation(
        conversationID: String,
        hostID: String?,
        title: String,
        agentDisplayName: String,
        cwd: String?
    )
    case notesVault(
        vaultID: String,
        hostID: String?,
        name: String,
        initialNotePath: String? = nil
    )
    case docWorkspace(
        workspaceID: String,
        hostID: String?,
        name: String
    )

    public var id: String {
        switch self {
        case .plannerChat(let chatID, let hostID, _, _, _):
            return "planner:\(hostID ?? "local"):\(chatID)"
        case .codingSession(let sessionID, let hostID, _, _, _, _, _):
            return "session:\(hostID ?? "local"):\(sessionID)"
        case .terminalSession(let sessionID, let hostID, _, _, _, _, _, _):
            return "terminal:\(hostID ?? "local"):\(sessionID)"
        case .conversation(let conversationID, let hostID, _, _, _):
            return "conv:\(hostID ?? "local"):\(conversationID)"
        case .notesVault(let vaultID, let hostID, _, _):
            return "vault:\(hostID ?? "local"):\(vaultID)"
        case .docWorkspace(let workspaceID, let hostID, _):
            return "docws:\(hostID ?? "local"):\(workspaceID)"
        }
    }

    public var hostID: String? {
        switch self {
        case .plannerChat(_, let hostID, _, _, _),
             .codingSession(_, let hostID, _, _, _, _, _),
             .terminalSession(_, let hostID, _, _, _, _, _, _),
             .conversation(_, let hostID, _, _, _),
             .notesVault(_, let hostID, _, _),
             .docWorkspace(_, let hostID, _):
            return hostID
        }
    }

    public var displayTitle: String {
        switch self {
        case .plannerChat(_, _, let title, let workspaceName, _):
            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
            if let workspaceName, !workspaceName.isEmpty { return workspaceName }
            return "Pocket Agent"
        case .codingSession(_, _, let title, let agentDisplayName, _, _, _),
             .terminalSession(_, _, let title, let agentDisplayName, _, _, _, _):
            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? agentDisplayName : trimmed
        case .conversation(_, _, let title, let agentDisplayName, _):
            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? agentDisplayName : trimmed
        case .notesVault(_, _, let name, _):
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "Notes Vault" : trimmed
        case .docWorkspace(_, _, let name):
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "Document Workspace" : trimmed
        }
    }

    public var subtitle: String {
        switch self {
        case .plannerChat(_, let hostID, _, let workspaceName, _):
            let base = workspaceName?.isEmpty == false ? workspaceName! : "Pocket Agent"
            return hostID.map { "\($0) · \(base)" } ?? base
        case .codingSession(_, let hostID, _, let agentDisplayName, _, let isLive, _):
            let state = isLive ? "Live" : "Finished"
            let base = "\(agentDisplayName) · \(state)"
            return hostID.map { "\($0) · \(base)" } ?? base
        case .terminalSession(_, let hostID, _, let agentDisplayName, _, let isLive, _, _):
            let state = isLive ? "Live PTY" : "Exited"
            let base = "\(agentDisplayName) · \(state)"
            return hostID.map { "\($0) · \(base)" } ?? base
        case .conversation(_, let hostID, _, let agentDisplayName, _):
            let base = "\(agentDisplayName) · Transcript"
            return hostID.map { "\($0) · \(base)" } ?? base
        case .notesVault(_, let hostID, _, _):
            return hostID.map { "\($0) · Notes Vault" } ?? "Notes Vault"
        case .docWorkspace(_, let hostID, _):
            return hostID.map { "\($0) · Document Workspace" } ?? "Document Workspace"
        }
    }

    /// Exact hash route for the persistent 1-tap **"Full View"** jump into `WKWebView`.
    public var fullWebHashRoute: String {
        switch self {
        case .plannerChat(let chatID, let hostID, _, _, _):
            return FastPathRouteBuilder.plannerChatHash(chatID: chatID, hostID: hostID)
        case .codingSession(let sessionID, let hostID, _, _, _, _, _),
             .terminalSession(let sessionID, let hostID, _, _, _, _, _, _):
            return FastPathRouteBuilder.sessionHash(sessionID: sessionID, hostID: hostID)
        case .conversation(let conversationID, let hostID, _, _, _):
            return FastPathRouteBuilder.conversationHash(conversationID: conversationID, hostID: hostID)
        case .notesVault(let vaultID, let hostID, _, let initialNotePath):
            if let initialNotePath, !initialNotePath.isEmpty {
                return FastPathRouteBuilder.notesDocumentHash(
                    vaultID: vaultID,
                    notePath: initialNotePath,
                    hostID: hostID
                )
            }
            return FastPathRouteBuilder.notesVaultHash(vaultID: vaultID, hostID: hostID)
        case .docWorkspace(_, let hostID, _):
            return FastPathRouteBuilder.homeHash(hostID: hostID)
        }
    }

    /// PA-362 `NativeDiffViewerView` entry point for coding sessions and planner artifacts.
    public var diffViewerRequest: DiffViewerOpenRequest? {
        switch self {
        case .codingSession(let sessionID, let hostID, _, _, _, _, _):
            guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
            let safeHost = hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
            return DiffViewerOpenRequest(
                sessionId: sessionID,
                hostId: safeHost,
                kind: .session,
                initialTab: .diff,
                transport: .structured
            )
        case .terminalSession(let sessionID, let hostID, _, _, _, _, _, _):
            guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
            let safeHost = hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
            return DiffViewerOpenRequest(
                sessionId: sessionID,
                hostId: safeHost,
                kind: .session,
                initialTab: .diff,
                transport: .terminal
            )
        case .plannerChat(let chatID, let hostID, _, _, _):
            guard NativeChromeValidator.isValidOpaqueID(chatID) else { return nil }
            let safeHost = hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
            return DiffViewerOpenRequest(
                sessionId: chatID,
                hostId: safeHost,
                kind: .plannerChat,
                initialTab: .artifacts
            )
        case .conversation, .notesVault, .docWorkspace:
            return nil
        }
    }

    public var isCodingSession: Bool {
        if case .codingSession = self { return true }
        return false
    }

    public var isPlannerChat: Bool {
        if case .plannerChat = self { return true }
        return false
    }

    public var isNotesVault: Bool {
        if case .notesVault = self { return true }
        return false
    }

    public var isDocWorkspace: Bool {
        if case .docWorkspace = self { return true }
        return false
    }

    public var isTerminalSession: Bool {
        if case .terminalSession = self { return true }
        return false
    }

    public var isConversation: Bool {
        if case .conversation = self { return true }
        return false
    }
}

/// Pure hash-route builders matching `apps/web/src/hooks/useHashRoute.ts`.
public enum FastPathRouteBuilder {
    public static func homeHash(hostID: String? = nil) -> String {
        guard let safeHost = sanitizeSegment(hostID) else { return "#/" }
        return "#/h/\(encodeSegment(safeHost))"
    }

    public static func sessionHash(sessionID: String, hostID: String? = nil) -> String {
        let leaf = "s/\(encodeSegment(sessionID))"
        guard let safeHost = sanitizeSegment(hostID) else { return "#/\(leaf)" }
        return "#/h/\(encodeSegment(safeHost))/\(leaf)"
    }

    public static func conversationHash(conversationID: String, hostID: String? = nil) -> String {
        let leaf = "c/\(encodeSegment(conversationID))"
        guard let safeHost = sanitizeSegment(hostID) else { return "#/\(leaf)" }
        return "#/h/\(encodeSegment(safeHost))/\(leaf)"
    }

    public static func plannerChatHash(chatID: String, hostID: String? = nil) -> String {
        let leaf = "planner/\(encodeSegment(chatID))"
        guard let safeHost = sanitizeSegment(hostID) else { return "#/\(leaf)" }
        return "#/h/\(encodeSegment(safeHost))/\(leaf)"
    }

    public static func notesVaultHash(vaultID: String, hostID: String? = nil) -> String {
        let leaf = "notes/\(encodeSegment(vaultID))"
        guard let safeHost = sanitizeSegment(hostID) else { return "#/\(leaf)" }
        return "#/h/\(encodeSegment(safeHost))/\(leaf)"
    }

    public static func notesDocumentHash(
        vaultID: String,
        notePath: String,
        hostID: String? = nil
    ) -> String {
        AttentionInboxRequestBuilder.buildNoteHashRoute(
            vaultID: vaultID,
            notePath: notePath,
            hostID: hostID
        )
    }

    public static func composeHash(cwd: String? = nil, hostID: String? = nil) -> String {
        let leaf: String
        if let cwd, !cwd.isEmpty {
            leaf = "new/\(encodeSegment(cwd))"
        } else {
            leaf = "new"
        }
        guard let safeHost = sanitizeSegment(hostID) else { return "#/\(leaf)" }
        return "#/h/\(encodeSegment(safeHost))/\(leaf)"
    }

    public static func agentsHash(serverKind: ServerKind, hostID: String? = nil) -> String {
        if let safeHost = sanitizeSegment(hostID) {
            return "#/h/\(encodeSegment(safeHost))/agents"
        }
        return serverKind == .hub ? "#/hub/agents" : "#/agents"
    }

    public static func browserHash(browserID: String, hostID: String? = nil) -> String {
        let leaf = "browser/\(encodeSegment(browserID))"
        guard let safeHost = sanitizeSegment(hostID) else { return "#/\(leaf)" }
        return "#/h/\(encodeSegment(safeHost))/\(leaf)"
    }

    /// Appends `?turn=<n>&event=<id>` jump parameters to a chat/session hash route
    /// matching `apps/web/src/components/TranscriptSearch.tsx` (`PA-399`).
    public static func withJumpParams(
        baseHash: String,
        turnIndex: Int?,
        eventID: String?
    ) -> String {
        var params: [String] = []
        if let turnIndex, turnIndex >= 0 {
            params.append("turn=\(turnIndex)")
        }
        if let eventID {
            let trimmed = eventID.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty,
               trimmed.rangeOfCharacter(from: .controlCharacters) == nil {
                params.append("event=\(AttentionInboxRequestBuilder.encodeQueryValue(trimmed))")
            }
        }
        guard !params.isEmpty else { return baseHash }
        let separator = baseHash.contains("?") ? "&" : "?"
        return "\(baseHash)\(separator)\(params.joined(separator: "&"))"
    }

    public static func classifyWebHandoffReason(for hashRoute: String) -> WebViewHandoffReason {
        let normalized = DeepLinkRouter.normalizeHashRoute(hashRoute) ?? hashRoute
        let withoutHost: String
        if normalized.hasPrefix("#/h/") {
            let after = normalized.dropFirst(4)
            if let slash = after.firstIndex(of: "/") {
                withoutHost = "#\(after[slash...])"
            } else {
                withoutHost = "#/"
            }
        } else {
            withoutHost = normalized
        }
        if withoutHost.hasPrefix("#/notes/")
            || withoutHost.hasPrefix("#/breakout/notes/")
            || withoutHost.hasPrefix("#/breakout/ink/")
            || withoutHost.hasPrefix("#/hub/notes") {
            return .notes
        }
        if withoutHost.hasPrefix("#/new") {
            return .compose
        }
        if withoutHost.hasPrefix("#/s/") || withoutHost.hasPrefix("#/browser/") {
            return .fullWebView
        }
        return .route
    }

    private static func sanitizeSegment(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed != ".",
              trimmed != "..",
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("?"),
              !trimmed.contains("#"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil else {
            return nil
        }
        return trimmed
    }

    private static func encodeSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#%")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}

/// Router coordinating zero-WebView cold-start native SwiftUI Home & Chat
/// alongside silent off-screen `PocketWebViewController` pre-warming (PA-361, PA-446).
///
/// Platform defaults (PA-446):
/// - **iPad**: ON by default when no explicit user choice is stored in `UserDefaults`
///   (`object(forKey:) == nil`). If the user explicitly toggled it off, that stored
///   `false` is preserved across relaunches.
/// - **iPhone** (and macOS when using the default parameter): OFF by default (`false`).
/// - **Native PTY Terminal** (`isNativeTerminalEnabled`): defaults to `true` when unset
///   and activates whenever `isFastPathEnabled && isNativeTerminalEnabled && !isLocked`,
///   so its effective default follows the Fast-Path switch cleanly.
///
/// Privacy & App Lock invariants:
/// - Persists **only** the boolean opt-in/opt-out preferences in `UserDefaults`. Never
///   persists home lists, transcripts, session titles, or chat selections to disk.
/// - Strictly obeys `AppLockPolicy`: clears in-memory selection while locked,
///   on logout, or on server switch, and refuses interactive native routing while locked.
@MainActor
public final class FastPathRouter: ObservableObject {
    public static let enabledPreferenceKey = "com.shifamily.pocketagent.fastPathEnabled.v1"
    public static let nativeTerminalEnabledPreferenceKey = "com.shifamily.pocketagent.nativeTerminalEnabled.v1"

    /// Default value for **Native Fast-Path Home & Chat** when no explicit user
    /// preference has been written to `UserDefaults` (`true` on iPad, `false` on iPhone).
    public static func defaultFastPathEnabled(isPad: Bool) -> Bool {
        isPad
    }

    @Published public private(set) var isFastPathEnabled: Bool
    /// Native PTY Terminal preference (PA-394): defaults to `true` when unset and
    /// activates whenever Fast-Path is enabled; can be toggled anytime in `ServerSwitcherView`.
    /// Persists ONLY the boolean.
    @Published public private(set) var isNativeTerminalEnabled: Bool
    @Published public private(set) var activeSurface: FastPathSurface
    @Published public var selectedTarget: FastPathTargetSelection?
    /// True when the full-width 120 Hz Native Agent Mission Control Kanban board
    /// is active inside the Native Fast-Path surface (PA-393).
    @Published public private(set) var isShowingMissionControl: Bool = false
    @Published public private(set) var warmupState: FastPathWebWarmupState = .idle
    @Published public private(set) var isLocked: Bool = false

    private let defaults: UserDefaults

    public init(
        defaults: UserDefaults = .standard,
        startInWebView: Bool = false,
        defaultEnabled: Bool = false
    ) {
        self.defaults = defaults
        let enabled: Bool
        if defaults.object(forKey: Self.enabledPreferenceKey) == nil {
            enabled = defaultEnabled
        } else {
            enabled = defaults.bool(forKey: Self.enabledPreferenceKey)
        }
        let nativeTerminalPref: Bool
        if defaults.object(forKey: Self.nativeTerminalEnabledPreferenceKey) == nil {
            nativeTerminalPref = true
        } else {
            nativeTerminalPref = defaults.bool(forKey: Self.nativeTerminalEnabledPreferenceKey)
        }
        self.isFastPathEnabled = enabled
        self.isNativeTerminalEnabled = nativeTerminalPref
        if startInWebView {
            self.activeSurface = .webView(enabled ? .route : .fastPathDisabled)
        } else {
            self.activeSurface = enabled ? .native : .webView(.fastPathDisabled)
        }
    }

    /// True when PTY terminal sessions should open in the 120 Hz native CoreText renderer
    /// instead of handing off to WebView `xterm.js` (PA-394).
    public var shouldUseNativeTerminal: Bool {
        isFastPathEnabled
            && isNativeTerminalEnabled
            && AppLockPolicy.allowsNativeTerminalPresentation(isLocked: isLocked)
    }

    /// Toggles the opt-in Native PTY Terminal renderer on or off at any time.
    public func setNativeTerminalEnabled(_ enabled: Bool) {
        guard isNativeTerminalEnabled != enabled else { return }
        isNativeTerminalEnabled = enabled
        defaults.set(enabled, forKey: Self.nativeTerminalEnabledPreferenceKey)
        if !enabled, selectedTarget?.isTerminalSession == true {
            selectedTarget = nil
        }
    }

    /// True when the pure SwiftUI Home/Chat surface should be presented on top.
    public var shouldShowNativeSurface: Bool {
        isFastPathEnabled
            && activeSurface.isNative
            && AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked)
    }

    /// True once `WKWebView` should be mounted in the view hierarchy (immediately when
    /// fast-path is off or handing off to WebView; deferred until after the first SwiftUI
    /// frame renders when cold-starting in fast-path mode).
    public var shouldMountWebView: Bool {
        if !isFastPathEnabled || activeSurface.isWebView {
            return true
        }
        return warmupState != .idle
    }

    /// True when `WKWebView` is mounted off-screen solely for silent pre-warming.
    public var isPrewarmingOffscreen: Bool {
        shouldShowNativeSurface && warmupState != .idle
    }

    /// True when a compact "Native Home" return pill should be available while viewing
    /// a terminal, Notes vault, or full web view launched from fast-path mode.
    public var canReturnToNativeHome: Bool {
        guard isFastPathEnabled, !isLocked else { return false }
        switch activeSurface {
        case .native:
            return false
        case .webView(let reason):
            return reason != .fastPathDisabled && reason != .authRequired
        }
    }

    /// Toggles opt-in Native Fast-Path mode on or off at any time (from `ServerSwitcherView`).
    public func setFastPathEnabled(_ enabled: Bool) {
        guard isFastPathEnabled != enabled else { return }
        isFastPathEnabled = enabled
        defaults.set(enabled, forKey: Self.enabledPreferenceKey)
        if enabled {
            if !isLocked {
                activeSurface = .native
            }
        } else {
            selectedTarget = nil
            isShowingMissionControl = false
            activeSurface = .webView(.fastPathDisabled)
        }
    }

    /// Opens the full-width native 120 Hz Agent Mission Control Kanban board (PA-393).
    public func openMissionControl() {
        guard isFastPathEnabled,
              AppLockPolicy.allowsMissionControlPresentation(isLocked: isLocked) else {
            return
        }
        activeSurface = .native
        isShowingMissionControl = true
    }

    /// Closes Mission Control and returns to the Native Home sidebar/detail view.
    public func closeMissionControl() {
        isShowingMissionControl = false
    }

    /// Invoked after the first SwiftUI fast-path frame has rendered so `PocketWebViewController`
    /// begins pre-warming silently off-screen without blocking cold-start frame 0.
    public func beginDeferredWebViewPrewarm(hasActiveProfile: Bool) {
        guard hasActiveProfile, !isLocked else { return }
        if warmupState == .idle {
            warmupState = .warming
        }
    }

    /// Called by `WebShellView` once the initial document has finished loading & painting.
    public func markWebViewReady() {
        warmupState = .ready
    }

    /// Selects a Pocket Agent chat or structured coding session in `NavigationSplitView`.
    public func selectNativeTarget(_ target: FastPathTargetSelection?) {
        guard AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked) else {
            selectedTarget = nil
            isShowingMissionControl = false
            return
        }
        selectedTarget = target
        if target != nil {
            isShowingMissionControl = false
        }
        if isFastPathEnabled {
            activeSurface = .native
        }
    }

    /// Transitions immediately into the pre-warmed `WKWebView` surface.
    public func handoffToWebView(reason: WebViewHandoffReason) {
        if reason != .authRequired && reason != .fastPathDisabled {
            guard AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked) else { return }
        }
        if warmupState == .idle {
            warmupState = .warming
        }
        isShowingMissionControl = false
        activeSurface = .webView(reason)
    }

    /// Returns from a WebView handoff (terminal, Notes, Full View) back to Native Home/Chat.
    public func returnToNativeHome() {
        guard isFastPathEnabled,
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked) else {
            return
        }
        activeSurface = .native
    }

    /// Invoked when any native API call receives HTTP `401` (or lacks a session cookie)
    /// so the user signs in via the real `WKWebView` login / passkey flow.
    public func handleUnauthorizedHandoff() {
        selectedTarget = nil
        isShowingMissionControl = false
        if warmupState == .idle {
            warmupState = .warming
        }
        activeSurface = .webView(.authRequired)
    }

    /// Syncs authentication changes reported by `WKWebView`.
    public func handleAuthenticatedChanged(_ authenticated: Bool) {
        if !authenticated {
            selectedTarget = nil
            isShowingMissionControl = false
            if isFastPathEnabled {
                activeSurface = .webView(.authRequired)
            }
        } else if isFastPathEnabled,
                  !isLocked,
                  case .webView(.authRequired) = activeSurface {
            activeSurface = .native
        }
    }

    /// Enforces `AppLockPolicy` on lock/unlock transitions.
    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            selectedTarget = nil
            isShowingMissionControl = false
        }
    }

    /// Clears transient in-memory routing state when switching or deleting servers.
    public func handleServerSwitched() {
        selectedTarget = nil
        isShowingMissionControl = false
        warmupState = .idle
        activeSurface = isFastPathEnabled ? .native : .webView(.fastPathDisabled)
    }

    public func handleServerDeleted(remainingEmpty: Bool) {
        selectedTarget = nil
        isShowingMissionControl = false
        warmupState = .idle
        if remainingEmpty || !isFastPathEnabled {
            activeSurface = .webView(.fastPathDisabled)
        } else {
            activeSurface = .native
        }
    }
}
