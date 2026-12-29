import Foundation

// MARK: - 1. Opaque SHA-256 Spotlight IDs & Native Item Builder (PA-426)

/// Pure Foundation FIPS 180-4 SHA-256 helper producing opaque 128-bit lowercase hex
/// identifiers matching `apps/web/src/agent/spotlight.ts` (`<kind>:<32-hex>`).
///
/// Privacy invariant: ensures Spotlight item identifiers never expose raw file paths,
/// vault paths, session IDs, or server metadata while remaining deterministic across syncs.
public enum SpotlightOpaqueIDBuilder {
    private static let k: [UInt32] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ]

    /// Computes full 64-character lowercase SHA-256 hex digest of UTF-8 `input`.
    public static func sha256Hex(_ input: String) -> String {
        var bytes = Array(input.utf8)
        let bitLen = UInt64(bytes.count) &* 8
        bytes.append(0x80)
        while (bytes.count % 64) != 56 {
            bytes.append(0x00)
        }
        for shift in stride(from: 56, through: 0, by: -8) {
            bytes.append(UInt8((bitLen >> shift) & 0xFF))
        }

        var h0: UInt32 = 0x6a09e667
        var h1: UInt32 = 0xbb67ae85
        var h2: UInt32 = 0x3c6ef372
        var h3: UInt32 = 0xa54ff53a
        var h4: UInt32 = 0x510e527f
        var h5: UInt32 = 0x9b05688c
        var h6: UInt32 = 0x1f83d9ab
        var h7: UInt32 = 0x5be0cd19

        @inline(__always)
        func rotr(_ x: UInt32, _ n: UInt32) -> UInt32 {
            (x >> n) | (x << (32 - n))
        }

        var w = [UInt32](repeating: 0, count: 64)
        var offset = 0
        while offset < bytes.count {
            for i in 0..<16 {
                let j = offset + i * 4
                w[i] = (UInt32(bytes[j]) << 24)
                    | (UInt32(bytes[j + 1]) << 16)
                    | (UInt32(bytes[j + 2]) << 8)
                    | UInt32(bytes[j + 3])
            }
            for i in 16..<64 {
                let s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >> 3)
                let s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >> 10)
                w[i] = w[i - 16] &+ s0 &+ w[i - 7] &+ s1
            }

            var a = h0, b = h1, c = h2, d = h3
            var e = h4, f = h5, g = h6, h = h7

            for i in 0..<64 {
                let s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
                let ch = (e & f) ^ ((~e) & g)
                let temp1 = h &+ s1 &+ ch &+ k[i] &+ w[i]
                let s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
                let maj = (a & b) ^ (a & c) ^ (b & c)
                let temp2 = s0 &+ maj

                h = g
                g = f
                f = e
                e = d &+ temp1
                d = c
                c = b
                b = a
                a = temp1 &+ temp2
            }

            h0 = h0 &+ a
            h1 = h1 &+ b
            h2 = h2 &+ c
            h3 = h3 &+ d
            h4 = h4 &+ e
            h5 = h5 &+ f
            h6 = h6 &+ g
            h7 = h7 &+ h

            offset += 64
        }

        let words = [h0, h1, h2, h3, h4, h5, h6, h7]
        let hexChars: [UInt8] = Array("0123456789abcdef".utf8)
        var out = [UInt8]()
        out.reserveCapacity(64)
        for word in words {
            for shift in stride(from: 28, through: 0, by: -4) {
                let nibble = Int((word >> shift) & 0xF)
                out.append(hexChars[nibble])
            }
        }
        return String(decoding: out, as: UTF8.self)
    }

    /// Computes truncated 128-bit (32 lowercase hex chars) SHA-256 digest matching `apps/web/src/agent/spotlight.ts`.
    public static func sha256Hex128(_ input: String) -> String {
        String(sha256Hex(input).prefix(32))
    }

    /// Returns a deterministic opaque Spotlight item ID (`<kind>:<32-hex>`).
    public static func opaqueItemID(kind: SpotlightItemKind, canonicalKey: String) -> String {
        "\(kind.rawValue):\(sha256Hex128(canonicalKey))"
    }

    /// True iff `id` already conforms to `<kind>:<32 lowercase hex chars>`.
    public static func isOpaqueHashedID(_ id: String, kind: SpotlightItemKind) -> Bool {
        let prefix = "\(kind.rawValue):"
        guard id.hasPrefix(prefix) else { return false }
        let suffix = id.dropFirst(prefix.count)
        guard suffix.count == 32 else { return false }
        return suffix.unicodeScalars.allSatisfy { scalar in
            (scalar >= "0" && scalar <= "9") || (scalar >= "a" && scalar <= "f")
        }
    }

    /// Guarantees every indexed Spotlight item uses an opaque SHA-256 item ID
    /// without altering already-hashed IDs from `apps/web/src/agent/spotlight.ts`.
    public static func ensureOpaqueItem(_ item: SpotlightItem, serverID: String) -> SpotlightItem {
        if isOpaqueHashedID(item.id, kind: item.kind) {
            return item
        }
        let hashed = opaqueItemID(
            kind: item.kind,
            canonicalKey: "\(serverID.lowercased()):\(item.kind.rawValue):\(item.id):\(item.route)"
        )
        return SpotlightItem(
            id: hashed,
            kind: item.kind,
            title: item.title,
            route: item.route
        )
    }

    /// Builds a validated `.server` Spotlight entry with an opaque SHA-256 ID.
    public static func serverItem(for profile: ServerProfile) -> SpotlightItem? {
        let serverID = profile.id.uuidString.lowercased()
        guard let safeTitle = try? SpotlightRequestValidator.normalizeTitle(profile.name) else {
            return nil
        }
        return SpotlightItem(
            id: opaqueItemID(kind: .server, canonicalKey: "server:\(serverID)"),
            kind: .server,
            title: safeTitle,
            route: "#/"
        )
    }

    /// Builds bounded, strictly non-sensitive `SpotlightItem` entries from Native Fast-Path
    /// metadata (saved server name, projects, and Notes vaults) with opaque SHA-256 IDs
    /// and validated hash routes — zero bodies, transcripts, secrets, or local file paths.
    public static func buildNativeItems(
        profile: ServerProfile,
        projects: [FleetProjectItem],
        vaults: [FleetVaultItem],
        maxItems: Int = SpotlightLimits.maxItemsPerSync
    ) -> [SpotlightItem] {
        let serverID = profile.id.uuidString.lowercased()
        let cap = max(0, min(SpotlightLimits.maxItemsPerSync, maxItems))
        guard cap > 0 else { return [] }

        var items: [SpotlightItem] = []
        var seenIDs = Set<String>()

        func appendIfValid(kind: SpotlightItemKind, canonicalKey: String, rawTitle: String, rawRoute: String) {
            guard items.count < cap else { return }
            guard let title = try? SpotlightRequestValidator.normalizeTitle(rawTitle),
                  let route = DeepLinkRouter.normalizeHashRoute(rawRoute),
                  route.count <= SpotlightLimits.maxRouteLength,
                  route.utf8.count <= SpotlightLimits.maxRouteLength,
                  !SpotlightRequestValidator.containsSensitiveQueryParameter(route) else {
                return
            }
            let id = opaqueItemID(kind: kind, canonicalKey: canonicalKey)
            guard seenIDs.insert(id).inserted else { return }
            items.append(SpotlightItem(id: id, kind: kind, title: title, route: route))
        }

        if let serverEntry = serverItem(for: profile), seenIDs.insert(serverEntry.id).inserted {
            items.append(serverEntry)
        }

        for vault in vaults {
            let route = FastPathRouteBuilder.notesVaultHash(vaultID: vault.vaultID, hostID: vault.hostID)
            appendIfValid(
                kind: .workspace,
                canonicalKey: "\(serverID):vault:\(vault.hostID ?? ""):\(vault.vaultID)",
                rawTitle: vault.name,
                rawRoute: route
            )
        }

        for project in projects {
            let route = FastPathRouteBuilder.homeHash(hostID: project.hostID)
            appendIfValid(
                kind: .project,
                canonicalKey: "\(serverID):project:\(project.hostID ?? ""):\(project.name)",
                rawTitle: project.name,
                rawRoute: route
            )
        }

        return items
    }
}

// MARK: - 2. Floating Mini-Monitor / PiP Policy (PA-426)

public enum MacFloatingMiniMonitorConfig {
    /// Persists ONLY the single opt-in boolean (strictly OFF by default).
    public static let enabledDefaultsKey = "com.shifamily.pocketagent.macos.floatingMonitor.enabled.v1"
}

/// Persists ONLY the opt-in boolean for the macOS floating mini-monitor pill (default OFF).
public final class MacFloatingMiniMonitorPreferenceStore: @unchecked Sendable {
    private let lock = NSLock()
    private let defaults: UserDefaults
    private let key: String

    public init(
        defaults: UserDefaults = .standard,
        key: String = MacFloatingMiniMonitorConfig.enabledDefaultsKey
    ) {
        self.defaults = defaults
        self.key = key
    }

    public var isEnabled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return defaults.bool(forKey: key)
    }

    public func setEnabled(_ enabled: Bool) {
        lock.lock()
        defaults.set(enabled, forKey: key)
        lock.unlock()
    }
}

/// Converts aggregate server/Hub counts into a strictly generic counts-only
/// `PiPStatusSyncPayload` (never exposing titles, commands, diffs, prompts, or repo names).
public enum MacFloatingMiniMonitorPolicy {
    public static func payloadFromSummary(
        snapshot: WidgetSummarySnapshot?,
        livePendingApprovals: Int? = nil,
        liveFailedCI: Int? = nil,
        runningStartedAtEpochSec: Int? = nil,
        nowEpochSec: Int
    ) -> PiPStatusSyncPayload {
        guard let snapshot else { return .idle }
        switch snapshot.reachability {
        case .locked, .unauthenticated, .unconfigured, .offline:
            return .idle
        case .online, .degraded:
            break
        }

        let approvals = max(0, livePendingApprovals ?? snapshot.pendingApprovals)
        let running = max(0, snapshot.activeAgents)
        let ciFailed = max(0, liveFailedCI ?? snapshot.ciFailedCount)
        let ciRunning = max(0, snapshot.ciRunningCount)
        let ciPhase: PiPStatusPhase?
        if ciFailed > 0 {
            ciPhase = .failed
        } else if ciRunning > 0 {
            ciPhase = .running
        } else {
            ciPhase = nil
        }

        if approvals > 0 {
            return PiPStatusSyncPayload(
                activeKind: .agent,
                agentKind: .coding,
                phase: .waitingApproval,
                pendingApprovals: approvals,
                runningAgents: running,
                ciPhase: ciPhase,
                startedAtEpochSec: running > 0 ? (runningStartedAtEpochSec ?? nowEpochSec) : nil
            )
        }
        if running > 0 {
            return PiPStatusSyncPayload(
                activeKind: .agent,
                agentKind: .coding,
                phase: .running,
                pendingApprovals: 0,
                runningAgents: running,
                ciPhase: ciPhase,
                startedAtEpochSec: runningStartedAtEpochSec ?? nowEpochSec
            )
        }
        if let ciPhase {
            return PiPStatusSyncPayload(
                activeKind: .ci,
                agentKind: .coding,
                phase: ciPhase,
                pendingApprovals: 0,
                runningAgents: 0,
                ciPhase: ciPhase,
                startedAtEpochSec: nil
            )
        }
        return .idle
    }
}

/// Outcome of an explicit user toggle from the WebView's "PiP Monitor" button.
public enum MacFloatingMiniMonitorRequestResult: Equatable, Sendable {
    case shown
    case hidden
    case deniedLocked
    case deniedUnauthenticated
    case deniedIdle
}

/// Foundation-only state machine for the macOS always-on-top compact `NSPanel` status pill.
///
/// Enforces:
/// - Opt-in default **OFF** (`isFeatureEnabled == false`).
/// - Strictly generic counts via `PiPStatusDisplaySnapshot`.
/// - Immediate teardown when idle, locked, logged out, server switched/deleted, or disabled.
public struct MacFloatingMiniMonitorStateMachine: Equatable, Sendable {
    public private(set) var isFeatureEnabled: Bool
    public private(set) var inner: PiPStatusStateMachine
    /// Tracks when continuous running-agent activity began for elapsed duration display.
    public private(set) var runningStartedAtEpochSec: Int?

    public init(
        isFeatureEnabled: Bool = false,
        isAuthenticated: Bool = false,
        isLocked: Bool = false
    ) {
        self.isFeatureEnabled = isFeatureEnabled
        self.inner = PiPStatusStateMachine(
            status: .idle,
            isSupported: true,
            isAuthenticated: isAuthenticated,
            isLocked: isLocked,
            isOptedIn: false,
            isPresenting: false
        )
        self.runningStartedAtEpochSec = nil
    }

    public var canShowPanel: Bool {
        isFeatureEnabled && inner.canStartPiP
    }

    public var shouldShowPanel: Bool {
        isFeatureEnabled && inner.shouldRunPiP
    }

    public var isPanelVisible: Bool {
        isFeatureEnabled && inner.isEffectivelyActive
    }

    public var status: PiPStatusSyncPayload {
        inner.status
    }

    public func displaySnapshot(nowEpochSec: Int) -> PiPStatusDisplaySnapshot? {
        guard shouldShowPanel else { return nil }
        return inner.displaySnapshot(nowEpochSec: nowEpochSec)
    }

    /// Toggles the opt-in Settings preference. Disabling immediately tears down any visible pill.
    @discardableResult
    public mutating func setFeatureEnabled(_ enabled: Bool, activateIfPossible: Bool = true) -> Bool {
        isFeatureEnabled = enabled
        if !enabled {
            _ = inner.setOptedIn(false)
            return false
        }
        if activateIfPossible && inner.canStartPiP {
            let started = inner.setOptedIn(true)
            if started {
                _ = inner.markDidStart()
            }
            return shouldShowPanel
        }
        return false
    }

    /// Explicit user toggle from Menu Bar, Navigation menu, or `WKWebView` `setPiPMonitor`.
    /// Refused unless the opt-in feature is enabled, unlocked, authenticated, and active.
    @discardableResult
    public mutating func setPanelPinned(_ active: Bool) -> Bool {
        guard isFeatureEnabled else {
            _ = inner.setOptedIn(false)
            return false
        }
        let allowed = inner.setOptedIn(active)
        if allowed {
            _ = inner.markDidStart()
        }
        return shouldShowPanel
    }

    /// Handles an explicit user click on the WebView "PiP Monitor" button.
    ///
    /// Unlike passive background updates (which stay silent while `isFeatureEnabled` is OFF),
    /// clicking the visible "PiP Monitor" button is an explicit user opt-in matching iOS: when
    /// unlocked, authenticated, and active, it enables the feature and pins the panel (reporting
    /// `didEnableFeature = true` so the caller persists the preference). When locked, signed out,
    /// or idle, it refuses cleanly without flipping the persisted preference.
    @discardableResult
    public mutating func handleExplicitWebRequest(
        _ active: Bool
    ) -> (result: MacFloatingMiniMonitorRequestResult, didEnableFeature: Bool) {
        if !active {
            _ = inner.setOptedIn(false)
            return (.hidden, false)
        }
        guard AppLockPolicy.allowsPiPMonitor(isLocked: inner.isLocked) else {
            _ = inner.setOptedIn(false)
            return (.deniedLocked, false)
        }
        guard inner.isAuthenticated else {
            _ = inner.setOptedIn(false)
            return (.deniedUnauthenticated, false)
        }
        guard inner.status.hasMonitorableActivity else {
            _ = inner.setOptedIn(false)
            return (.deniedIdle, false)
        }
        let wasEnabled = isFeatureEnabled
        isFeatureEnabled = true
        let allowed = inner.setOptedIn(true)
        if allowed {
            _ = inner.markDidStart()
        }
        let didShow = shouldShowPanel
        if !didShow && !wasEnabled {
            isFeatureEnabled = false
        }
        return (didShow ? .shown : .deniedIdle, !wasEnabled && didShow)
    }

    public mutating func setLocked(_ locked: Bool) {
        inner.setLocked(locked)
        if locked {
            runningStartedAtEpochSec = nil
        }
    }

    public mutating func setAuthenticated(_ authenticated: Bool) {
        inner.setAuthenticated(authenticated)
        if !authenticated {
            runningStartedAtEpochSec = nil
        }
    }

    public mutating func applyStatus(_ payload: PiPStatusSyncPayload, nowEpochSec: Int = 0) {
        if payload.runningAgents > 0 {
            runningStartedAtEpochSec = payload.startedAtEpochSec
                ?? runningStartedAtEpochSec
                ?? (nowEpochSec > 0 ? nowEpochSec : nil)
        } else {
            runningStartedAtEpochSec = nil
        }
        inner.applyStatus(payload)
    }

    public mutating func applyNavCounts(runningAgents: Int, pendingApprovals: Int, nowEpochSec: Int) {
        if runningAgents > 0 {
            if runningStartedAtEpochSec == nil {
                runningStartedAtEpochSec = nowEpochSec
            }
        } else {
            runningStartedAtEpochSec = nil
        }
        inner.applyNavCounts(
            runningAgents: runningAgents,
            pendingApprovals: pendingApprovals,
            nowEpochSec: nowEpochSec
        )
    }

    public mutating func applySummary(
        snapshot: WidgetSummarySnapshot?,
        livePendingApprovals: Int? = nil,
        liveFailedCI: Int? = nil,
        nowEpochSec: Int
    ) {
        let payload = MacFloatingMiniMonitorPolicy.payloadFromSummary(
            snapshot: snapshot,
            livePendingApprovals: livePendingApprovals,
            liveFailedCI: liveFailedCI,
            runningStartedAtEpochSec: runningStartedAtEpochSec,
            nowEpochSec: nowEpochSec
        )
        applyStatus(payload, nowEpochSec: nowEpochSec)
    }

    public mutating func resetOnServerSwitchOrDelete() {
        runningStartedAtEpochSec = nil
        inner.resetOnServerSwitchOrDelete()
    }
}

// MARK: - 3. macOS Services Menu Capture Policy (PA-426)

/// Sanitized selection received from the macOS Services menu ("Send to PocketAgent (Quick Capture)").
/// Always opens Quick Capture pre-filled — NEVER auto-sends to any server.
public struct MacServicesCapturePayload: Equatable, Sendable {
    public let text: String
    public let urlString: String?
    public let suggestedDestination: CaptureDestination

    public init(text: String, urlString: String?, suggestedDestination: CaptureDestination) {
        self.text = text
        self.urlString = urlString
        self.suggestedDestination = suggestedDestination
    }
}

public enum MacServicesCaptureOutcome: Equatable, Sendable {
    case ready(MacServicesCapturePayload)
    case deniedLocked(message: String)
    case emptySelection(message: String)
}

public enum MacServicesCapturePolicy {
    public static let maxTextScalars = 32_768
    public static let lockedErrorMessage = "Unlock PocketAgent to capture text via Services."
    public static let emptySelectionErrorMessage = "No text or HTTP(S) URL was selected to send to PocketAgent."

    /// Evaluates an incoming macOS Services selection against App Lock and sanitization limits.
    ///
    /// Security invariant: when `isLocked == true`, fails closed immediately without
    /// buffering or retaining the selected external text.
    public static func evaluate(
        isLocked: Bool,
        urls: [String],
        texts: [String]
    ) -> MacServicesCaptureOutcome {
        guard AppLockPolicy.evaluate(
            deepLink: .quickAction(.nativeCapture, hostID: nil),
            isLocked: isLocked
        ) == .allow else {
            return .deniedLocked(message: lockedErrorMessage)
        }

        let cleanedTexts = texts.map { raw in
            String(
                raw
                    .replacingOccurrences(of: "\0", with: "")
                    .unicodeScalars
                    .prefix(maxTextScalars)
            )
        }
        let extracted = SharePayloadExtractor.extract(urls: urls, texts: cleanedTexts)
        guard !extracted.isEmpty else {
            return .emptySelection(message: emptySelectionErrorMessage)
        }

        let destination: CaptureDestination = (extracted.hasValidURL && extracted.text.isEmpty)
            ? .notesClip
            : .dailyNote

        return .ready(MacServicesCapturePayload(
            text: extracted.text,
            urlString: extracted.urlString,
            suggestedDestination: destination
        ))
    }
}

// MARK: - 4. macOS Dock Icon Menu Policy (PA-426)

/// Actions exposed in the macOS Dock icon right-click menu (macOS equivalent of
/// iOS Home Screen Quick Actions).
public enum MacDockMenuAction: String, Equatable, Hashable, Sendable, CaseIterable {
    case quickCapture
    case attentionInbox
    case newWindow
    case voiceMode
    case unlock

    public var title: String {
        switch self {
        case .quickCapture: return "Quick Capture…"
        case .attentionInbox: return "Attention Inbox…"
        case .newWindow: return "New Window"
        case .voiceMode: return "Voice Mode…"
        case .unlock: return "Unlock PocketAgent…"
        }
    }
}

public struct MacDockMenuItemDescriptor: Equatable, Hashable, Sendable {
    public let action: MacDockMenuAction
    public let title: String
    public let isEnabled: Bool

    public init(action: MacDockMenuAction, title: String, isEnabled: Bool) {
        self.action = action
        self.title = title
        self.isEnabled = isEnabled
    }
}

/// Fail-closed Dock menu builder and execution guard.
public enum MacDockMenuPolicy {
    /// Returns the Dock menu items appropriate for the current App Lock & server state.
    ///
    /// While App Lock is active, hides/omits Quick Capture, Attention Inbox, New Window,
    /// and Voice Mode and exposes only `"Unlock PocketAgent…"`.
    public static func items(isLocked: Bool, hasActiveServer: Bool) -> [MacDockMenuItemDescriptor] {
        guard !isLocked else {
            return [
                MacDockMenuItemDescriptor(
                    action: .unlock,
                    title: MacDockMenuAction.unlock.title,
                    isEnabled: true
                ),
            ]
        }
        return [
            MacDockMenuItemDescriptor(
                action: .quickCapture,
                title: MacDockMenuAction.quickCapture.title,
                isEnabled: true
            ),
            MacDockMenuItemDescriptor(
                action: .attentionInbox,
                title: MacDockMenuAction.attentionInbox.title,
                isEnabled: hasActiveServer
            ),
            MacDockMenuItemDescriptor(
                action: .newWindow,
                title: MacDockMenuAction.newWindow.title,
                isEnabled: true
            ),
            MacDockMenuItemDescriptor(
                action: .voiceMode,
                title: MacDockMenuAction.voiceMode.title,
                isEnabled: hasActiveServer
            ),
        ]
    }

    /// Re-validates a Dock menu click at execution time (protects against lock engaging
    /// while the Dock context menu was open).
    public static func allowsExecution(
        action: MacDockMenuAction,
        isLocked: Bool,
        hasActiveServer: Bool
    ) -> Bool {
        if action == .unlock {
            return true
        }
        guard !isLocked else { return false }
        switch action {
        case .quickCapture:
            return AppLockPolicy.evaluate(
                deepLink: .quickAction(.nativeCapture, hostID: nil),
                isLocked: isLocked
            ) == .allow
        case .attentionInbox:
            return hasActiveServer && AppLockPolicy.allowsAttentionInboxPresentation(isLocked: isLocked)
        case .newWindow:
            return AppLockPolicy.allows(.windowCreation, isLocked: isLocked)
        case .voiceMode:
            return hasActiveServer && AppLockPolicy.allowsVoiceModePresentation(isLocked: isLocked)
        case .unlock:
            return true
        }
    }
}

// MARK: - 5. Opt-In Defaults Verification Snapshot (PA-426)

/// Snapshot of all PA-426 opt-in integration preference flags in `UserDefaults`.
/// Every opt-in integration MUST default to `false` on a clean install.
public struct MacSystemIntegrationsDefaultsSnapshot: Equatable, Sendable {
    public let spotlightEnabled: Bool
    public let handoffEnabled: Bool
    public let floatingMonitorEnabled: Bool
    public let onDeviceSummaryEnabled: Bool

    public init(defaults: UserDefaults = .standard) {
        self.spotlightEnabled = defaults.bool(forKey: SpotlightConstants.enabledDefaultsKey)
        self.handoffEnabled = defaults.bool(forKey: HandoffConstants.enabledDefaultsKey)
        self.floatingMonitorEnabled = defaults.bool(forKey: MacFloatingMiniMonitorConfig.enabledDefaultsKey)
        self.onDeviceSummaryEnabled = defaults.bool(forKey: OnDeviceSummaryConfig.enabledDefaultsKey)
    }

    public var allDisabled: Bool {
        !spotlightEnabled && !handoffEnabled && !floatingMonitorEnabled && !onDeviceSummaryEnabled
    }
}
