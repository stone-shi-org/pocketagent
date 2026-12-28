import Foundation

// MARK: - macOS Menu-Bar Status Model & Formatter (PA-364)

/// Visual and urgency tone for the macOS `MenuBarExtra` status item.
public enum MacMenuBarTone: String, Codable, Equatable, Hashable, Sendable {
    case approvalNeeded = "approval_needed"
    case ciFailed = "ci_failed"
    case running
    case idle
    case degraded
    case offline
    case unauthenticated
    case unconfigured
    case locked
}

/// Per-host active-agent summary row displayed inside the macOS menu-bar popover.
/// Contains only non-sensitive host metadata and numeric counts.
public struct MacMenuBarHostRow: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let online: Bool
    public let status: String
    public let runningAgents: Int
    public let pendingApprovals: Int
    public let unreadCount: Int
    public let route: String

    public init(
        hostID: String,
        label: String,
        online: Bool,
        status: String,
        runningAgents: Int = 0,
        pendingApprovals: Int = 0,
        unreadCount: Int = 0
    ) {
        self.id = hostID
        let trimmedLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        self.label = trimmedLabel.isEmpty ? hostID : trimmedLabel
        self.online = online
        self.status = status
        self.runningAgents = max(0, runningAgents)
        self.pendingApprovals = max(0, pendingApprovals)
        self.unreadCount = max(0, unreadCount)
        self.route = "#/h/\(AttentionInboxRequestBuilder.encodeSegment(hostID))/agents"
    }

    public var isHealthy: Bool {
        online && status.lowercased() == "ok"
    }
}

/// Decodes per-host active-agent rows directly from `GET /api/hub/agents/summary`
/// without requiring any new server endpoint.
public enum MacHubHostSummaryDecoder {
    private struct EnvelopeDTO: Decodable {
        struct HostEntry: Decodable {
            let hostId: String
            let label: String
            let online: Bool
            let status: String
            let summary: AgentStatusSummaryDTO?
        }
        let hosts: [HostEntry]
    }

    public static func decodeHosts(from data: Data) -> [MacMenuBarHostRow] {
        guard let decoded = try? JSONDecoder().decode(EnvelopeDTO.self, from: data) else {
            return []
        }
        return decoded.hosts.map { entry in
            MacMenuBarHostRow(
                hostID: entry.hostId,
                label: entry.label,
                online: entry.online,
                status: entry.status,
                runningAgents: entry.summary?.running ?? 0,
                pendingApprovals: entry.summary?.needYou ?? 0,
                unreadCount: entry.summary?.unread ?? 0
            )
        }
    }
}

/// Formatted presentation model for the macOS `MenuBarExtra` label and summary header.
public struct MacMenuBarStatusModel: Equatable, Hashable, Sendable {
    public let tone: MacMenuBarTone
    public let symbolName: String
    public let badgeText: String
    public let statusHeadline: String
    public let statusDetail: String
    public let accessibilityLabel: String
    public let runningAgents: Int
    public let pendingApprovals: Int
    public let ciRunningCount: Int
    public let ciPassedCount: Int
    public let ciFailedCount: Int
    public let ciStatusKnown: Bool
    public let ciSummaryText: String?
    public let hostsSummaryText: String?

    public init(
        tone: MacMenuBarTone,
        symbolName: String,
        badgeText: String,
        statusHeadline: String,
        statusDetail: String,
        accessibilityLabel: String,
        runningAgents: Int,
        pendingApprovals: Int,
        ciRunningCount: Int,
        ciPassedCount: Int,
        ciFailedCount: Int,
        ciStatusKnown: Bool,
        ciSummaryText: String?,
        hostsSummaryText: String?
    ) {
        self.tone = tone
        self.symbolName = symbolName
        self.badgeText = badgeText
        self.statusHeadline = statusHeadline
        self.statusDetail = statusDetail
        self.accessibilityLabel = accessibilityLabel
        self.runningAgents = max(0, runningAgents)
        self.pendingApprovals = max(0, pendingApprovals)
        self.ciRunningCount = max(0, ciRunningCount)
        self.ciPassedCount = max(0, ciPassedCount)
        self.ciFailedCount = max(0, ciFailedCount)
        self.ciStatusKnown = ciStatusKnown
        self.ciSummaryText = ciSummaryText
        self.hostsSummaryText = hostsSummaryText
    }
}

/// Pure Foundation formatter turning `WidgetSummarySnapshot` and optional live
/// `AttentionInboxStore` counts into compact, accessible macOS menu-bar chrome.
///
/// Priority order for the menu-bar badge:
/// 1. Pending approvals (highest urgency — explicit human decision required)
/// 2. Failing CI builds (when `ciStatusKnown` or live CI failures > 0)
/// 3. Active running agents
/// 4. Reachability states (`degraded`, `offline`, `unauthenticated`, `unconfigured`, `locked`)
/// 5. Idle (`""` badge so the menu bar stays calm when nothing needs attention)
public enum MacMenuBarStatusFormatter {
    public static let maxDisplayCount = 99

    public static func cappedCount(_ count: Int) -> String {
        let safe = max(0, count)
        if safe > maxDisplayCount {
            return "\(maxDisplayCount)+"
        }
        return "\(safe)"
    }

    public static func format(
        snapshot: WidgetSummarySnapshot?,
        livePendingApprovals: Int? = nil,
        liveFailedCICount: Int? = nil
    ) -> MacMenuBarStatusModel {
        guard let snapshot else {
            return MacMenuBarStatusModel(
                tone: .unconfigured,
                symbolName: "terminal",
                badgeText: "",
                statusHeadline: "No server connected",
                statusDetail: "Add a PocketAgent server or Hub to begin.",
                accessibilityLabel: "PocketAgent: no server connected",
                runningAgents: 0,
                pendingApprovals: 0,
                ciRunningCount: 0,
                ciPassedCount: 0,
                ciFailedCount: 0,
                ciStatusKnown: false,
                ciSummaryText: nil,
                hostsSummaryText: nil
            )
        }

        // Fail closed for restricted or unconfigured states: never expose counts.
        switch snapshot.reachability {
        case .locked:
            return MacMenuBarStatusModel(
                tone: .locked,
                symbolName: "lock.fill",
                badgeText: "",
                statusHeadline: "Locked",
                statusDetail: "Unlock PocketAgent to view status.",
                accessibilityLabel: "PocketAgent: locked",
                runningAgents: 0,
                pendingApprovals: 0,
                ciRunningCount: 0,
                ciPassedCount: 0,
                ciFailedCount: 0,
                ciStatusKnown: false,
                ciSummaryText: nil,
                hostsSummaryText: nil
            )
        case .unauthenticated:
            return MacMenuBarStatusModel(
                tone: .unauthenticated,
                symbolName: "person.crop.circle.badge.exclamationmark",
                badgeText: "",
                statusHeadline: "Sign in required",
                statusDetail: "Open main window to sign into \(snapshot.serverName).",
                accessibilityLabel: "PocketAgent: sign in required",
                runningAgents: 0,
                pendingApprovals: 0,
                ciRunningCount: 0,
                ciPassedCount: 0,
                ciFailedCount: 0,
                ciStatusKnown: false,
                ciSummaryText: nil,
                hostsSummaryText: nil
            )
        case .unconfigured:
            return MacMenuBarStatusModel(
                tone: .unconfigured,
                symbolName: "terminal",
                badgeText: "",
                statusHeadline: "No server connected",
                statusDetail: "Add a PocketAgent server or Hub to begin.",
                accessibilityLabel: "PocketAgent: no server connected",
                runningAgents: 0,
                pendingApprovals: 0,
                ciRunningCount: 0,
                ciPassedCount: 0,
                ciFailedCount: 0,
                ciStatusKnown: false,
                ciSummaryText: nil,
                hostsSummaryText: nil
            )
        case .offline:
            return MacMenuBarStatusModel(
                tone: .offline,
                symbolName: "wifi.slash",
                badgeText: "",
                statusHeadline: "Offline",
                statusDetail: snapshot.lastErrorMessage ?? "Cannot reach \(snapshot.serverName).",
                accessibilityLabel: "PocketAgent: offline",
                runningAgents: snapshot.activeAgents,
                pendingApprovals: snapshot.pendingApprovals,
                ciRunningCount: snapshot.ciRunningCount,
                ciPassedCount: snapshot.ciPassedCount,
                ciFailedCount: snapshot.ciFailedCount,
                ciStatusKnown: snapshot.ciStatusKnown,
                ciSummaryText: formatCISummary(
                    known: snapshot.ciStatusKnown,
                    running: snapshot.ciRunningCount,
                    passed: snapshot.ciPassedCount,
                    failed: snapshot.ciFailedCount
                ),
                hostsSummaryText: formatHostsSummary(
                    kind: snapshot.serverKind,
                    online: snapshot.onlineHosts,
                    total: snapshot.totalHosts
                )
            )
        case .online, .degraded:
            break
        }

        let approvals = max(0, livePendingApprovals ?? snapshot.pendingApprovals)
        let running = max(0, snapshot.activeAgents)
        let ciRunning = max(0, snapshot.ciRunningCount)
        let ciPassed = max(0, snapshot.ciPassedCount)
        let effectiveCIFailed: Int
        let effectiveCIKnown: Bool
        if let liveFailedCICount {
            effectiveCIFailed = max(0, liveFailedCICount)
            effectiveCIKnown = snapshot.ciStatusKnown || liveFailedCICount > 0
        } else {
            effectiveCIFailed = max(0, snapshot.ciFailedCount)
            effectiveCIKnown = snapshot.ciStatusKnown
        }

        let ciSummary = formatCISummary(
            known: effectiveCIKnown,
            running: ciRunning,
            passed: ciPassed,
            failed: effectiveCIFailed
        )
        let hostsSummary = formatHostsSummary(
            kind: snapshot.serverKind,
            online: snapshot.onlineHosts,
            total: snapshot.totalHosts
        )

        if approvals > 0 {
            let noun = approvals == 1 ? "approval waiting" : "approvals waiting"
            let detail = running > 0
                ? "\(running) active \(running == 1 ? "agent" : "agents")"
                : "Explicit review required"
            return MacMenuBarStatusModel(
                tone: .approvalNeeded,
                symbolName: "exclamationmark.shield.fill",
                badgeText: cappedCount(approvals),
                statusHeadline: "\(approvals) \(noun)",
                statusDetail: detail,
                accessibilityLabel: "PocketAgent: \(approvals) \(noun)",
                runningAgents: running,
                pendingApprovals: approvals,
                ciRunningCount: ciRunning,
                ciPassedCount: ciPassed,
                ciFailedCount: effectiveCIFailed,
                ciStatusKnown: effectiveCIKnown,
                ciSummaryText: ciSummary,
                hostsSummaryText: hostsSummary
            )
        }

        if effectiveCIKnown && effectiveCIFailed > 0 {
            let noun = effectiveCIFailed == 1 ? "CI build failed" : "CI builds failed"
            let detail = running > 0
                ? "\(running) active \(running == 1 ? "agent" : "agents")"
                : "Inspect failed build in menu"
            return MacMenuBarStatusModel(
                tone: .ciFailed,
                symbolName: "xmark.octagon.fill",
                badgeText: "CI \(cappedCount(effectiveCIFailed))",
                statusHeadline: "\(effectiveCIFailed) \(noun)",
                statusDetail: detail,
                accessibilityLabel: "PocketAgent: \(effectiveCIFailed) \(noun)",
                runningAgents: running,
                pendingApprovals: 0,
                ciRunningCount: ciRunning,
                ciPassedCount: ciPassed,
                ciFailedCount: effectiveCIFailed,
                ciStatusKnown: true,
                ciSummaryText: ciSummary,
                hostsSummaryText: hostsSummary
            )
        }

        if running > 0 {
            let noun = running == 1 ? "agent running" : "agents running"
            let detail = snapshot.reachability == .degraded
                ? (hostsSummary ?? "Some hosts offline")
                : (ciSummary ?? "All clear")
            return MacMenuBarStatusModel(
                tone: .running,
                symbolName: "bolt.circle.fill",
                badgeText: cappedCount(running),
                statusHeadline: "\(running) \(noun)",
                statusDetail: detail,
                accessibilityLabel: "PocketAgent: \(running) \(noun)",
                runningAgents: running,
                pendingApprovals: 0,
                ciRunningCount: ciRunning,
                ciPassedCount: ciPassed,
                ciFailedCount: effectiveCIFailed,
                ciStatusKnown: effectiveCIKnown,
                ciSummaryText: ciSummary,
                hostsSummaryText: hostsSummary
            )
        }

        if snapshot.reachability == .degraded {
            let detail = hostsSummary ?? "One or more hosts offline"
            return MacMenuBarStatusModel(
                tone: .degraded,
                symbolName: "exclamationmark.triangle",
                badgeText: "",
                statusHeadline: "Partial connectivity",
                statusDetail: detail,
                accessibilityLabel: "PocketAgent: partial connectivity, \(detail)",
                runningAgents: 0,
                pendingApprovals: 0,
                ciRunningCount: ciRunning,
                ciPassedCount: ciPassed,
                ciFailedCount: effectiveCIFailed,
                ciStatusKnown: effectiveCIKnown,
                ciSummaryText: ciSummary,
                hostsSummaryText: hostsSummary
            )
        }

        return MacMenuBarStatusModel(
            tone: .idle,
            symbolName: "terminal.fill",
            badgeText: "",
            statusHeadline: "All clear",
            statusDetail: ciSummary ?? "No agents running",
            accessibilityLabel: "PocketAgent: idle, all clear",
            runningAgents: 0,
            pendingApprovals: 0,
            ciRunningCount: ciRunning,
            ciPassedCount: ciPassed,
            ciFailedCount: effectiveCIFailed,
            ciStatusKnown: effectiveCIKnown,
            ciSummaryText: ciSummary,
            hostsSummaryText: hostsSummary
        )
    }

    public static func formatCISummary(
        known: Bool,
        running: Int,
        passed: Int,
        failed: Int
    ) -> String? {
        guard known else { return nil }
        if failed > 0 {
            return "\(failed) CI failed"
        }
        if running > 0 {
            return "\(running) CI running"
        }
        if passed > 0 {
            return "CI OK (\(passed))"
        }
        return "No CI builds"
    }

    public static func formatHostsSummary(
        kind: ServerKind,
        online: Int,
        total: Int
    ) -> String? {
        guard kind == .hub, total > 0 else { return nil }
        return "\(online)/\(total) hosts online"
    }
}

// MARK: - macOS Global Hotkeys (Carbon RegisterEventHotKey, Foundation-Only Validation)

/// Actions bound to opt-in macOS global shortcuts (registered via Carbon
/// `RegisterEventHotKey`, requiring zero Accessibility permissions).
public enum MacHotkeyAction: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case quickCapture = "quick_capture"
    case commandPalette = "command_palette"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .quickCapture:
            return "Quick Capture"
        case .commandPalette:
            return "Command Palette"
        }
    }

    /// Stable numeric Carbon `EventHotKeyID.id` for each action.
    public var carbonHotKeyID: UInt32 {
        switch self {
        case .quickCapture:
            return 1
        case .commandPalette:
            return 2
        }
    }
}

/// Platform-neutral modifier flags whose `carbonMask` matches `<HIToolbox/Events.h>`.
public struct MacHotkeyModifiers: OptionSet, Codable, Equatable, Hashable, Sendable {
    private static let supportedMask: UInt32 = 0x0100 | 0x0200 | 0x0800 | 0x1000

    public let rawValue: UInt32

    public init(rawValue: UInt32) {
        self.rawValue = rawValue & Self.supportedMask
    }

    /// `cmdKey` (`1 << 8` = `0x0100`)
    public static let command = MacHotkeyModifiers(rawValue: 0x0100)
    /// `shiftKey` (`1 << 9` = `0x0200`)
    public static let shift = MacHotkeyModifiers(rawValue: 0x0200)
    /// `optionKey` (`1 << 11` = `0x0800`)
    public static let option = MacHotkeyModifiers(rawValue: 0x0800)
    /// `controlKey` (`1 << 12` = `0x1000`)
    public static let control = MacHotkeyModifiers(rawValue: 0x1000)

    public static let allSupported: MacHotkeyModifiers = [.command, .shift, .option, .control]

    /// True when at least one non-Shift primary modifier (`⌘`, `⌥`, or `⌃`) is held.
    public var hasPrimaryModifier: Bool {
        contains(.command) || contains(.option) || contains(.control)
    }

    /// Carbon `RegisterEventHotKey` modifier mask.
    public var carbonMask: UInt32 {
        rawValue
    }

    /// Standard macOS glyph ordering: `⌃⌥⇧⌘`.
    public var glyphString: String {
        var out = ""
        if contains(.control) { out.append("⌃") }
        if contains(.option) { out.append("⌥") }
        if contains(.shift) { out.append("⇧") }
        if contains(.command) { out.append("⌘") }
        return out
    }

    /// Canonical lowercase storage tokens (`control`, `option`, `shift`, `command`).
    public var storageTokens: [String] {
        var tokens: [String] = []
        if contains(.control) { tokens.append("control") }
        if contains(.option) { tokens.append("option") }
        if contains(.shift) { tokens.append("shift") }
        if contains(.command) { tokens.append("command") }
        return tokens
    }
}

/// Supported ANSI virtual key codes matching `<HIToolbox/Events.h>` for Carbon hotkeys.
public enum MacHotkeyKey: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case space
    case returnKey = "return"
    case tab
    case escape
    case a, b, c, d, e, f, g, h, i, j, k, l, m
    case n, o, p, q, r, s, t, u, v, w, x, y, z
    case zero = "0", one = "1", two = "2", three = "3", four = "4"
    case five = "5", six = "6", seven = "7", eight = "8", nine = "9"
    case f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11, f12

    /// Standard ANSI macOS virtual key code (`kVK_*`).
    public var carbonKeyCode: UInt32 {
        switch self {
        case .a: return 0x00
        case .s: return 0x01
        case .d: return 0x02
        case .f: return 0x03
        case .h: return 0x04
        case .g: return 0x05
        case .z: return 0x06
        case .x: return 0x07
        case .c: return 0x08
        case .v: return 0x09
        case .b: return 0x0B
        case .q: return 0x0C
        case .w: return 0x0D
        case .e: return 0x0E
        case .r: return 0x0F
        case .y: return 0x10
        case .t: return 0x11
        case .one: return 0x12
        case .two: return 0x13
        case .three: return 0x14
        case .four: return 0x15
        case .six: return 0x16
        case .five: return 0x17
        case .nine: return 0x19
        case .seven: return 0x1A
        case .eight: return 0x1C
        case .zero: return 0x1D
        case .o: return 0x1F
        case .u: return 0x20
        case .i: return 0x22
        case .p: return 0x23
        case .returnKey: return 0x24
        case .l: return 0x25
        case .j: return 0x26
        case .k: return 0x28
        case .n: return 0x2D
        case .m: return 0x2E
        case .tab: return 0x30
        case .space: return 0x31
        case .escape: return 0x35
        case .f5: return 0x60
        case .f6: return 0x61
        case .f7: return 0x62
        case .f3: return 0x63
        case .f8: return 0x64
        case .f9: return 0x65
        case .f11: return 0x67
        case .f10: return 0x6D
        case .f12: return 0x6F
        case .f4: return 0x76
        case .f2: return 0x78
        case .f1: return 0x7A
        }
    }

    public var displayName: String {
        switch self {
        case .space: return "Space"
        case .returnKey: return "Return"
        case .tab: return "Tab"
        case .escape: return "Esc"
        default: return rawValue.uppercased()
        }
    }

    public static func from(carbonKeyCode: UInt32) -> MacHotkeyKey? {
        allCases.first { $0.carbonKeyCode == carbonKeyCode }
    }

    public static func parseToken(_ raw: String) -> MacHotkeyKey? {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch lower {
        case "space", "spacebar", "␣":
            return .space
        case "return", "enter", "↩", "⏎":
            return .returnKey
        case "tab", "⇥":
            return .tab
        case "esc", "escape", "⎋":
            return .escape
        default:
            return MacHotkeyKey(rawValue: lower)
        }
    }
}

/// Validation and conflict errors for global macOS hotkey parsing and registration.
public enum MacHotkeyValidationError: Error, Equatable, LocalizedError, Sendable {
    case emptyInput
    case missingKey
    case unknownToken(String)
    case missingModifier
    case shiftOnlyNotAllowed
    case reservedSystemShortcut(String)
    case duplicateAssignment(existing: MacHotkeyAction, incoming: MacHotkeyAction)

    public var errorDescription: String? {
        switch self {
        case .emptyInput:
            return "Enter a shortcut such as ⌥Space or ⌥⌘K."
        case .missingKey:
            return "Include a key alongside modifier keys (e.g. ⌥Space or ⌥⌘K)."
        case .unknownToken(let token):
            return "Unrecognized key or modifier \"\(token)\"."
        case .missingModifier:
            return "Global shortcuts require at least one modifier key (⌘, ⌥, or ⌃)."
        case .shiftOnlyNotAllowed:
            return "Shift alone cannot be used for a global shortcut — add ⌘, ⌥, or ⌃."
        case .reservedSystemShortcut(let reason):
            return "Conflicts with reserved macOS system shortcut (\(reason))."
        case .duplicateAssignment(let existing, let incoming):
            return "Conflicts with \(existing.displayName) — choose a different shortcut for \(incoming.displayName)."
        }
    }
}

/// A validated or candidate macOS global keyboard shortcut.
public struct MacHotkeyShortcut: Codable, Equatable, Hashable, Sendable {
    public let key: MacHotkeyKey
    public let modifiers: MacHotkeyModifiers

    public init(key: MacHotkeyKey, modifiers: MacHotkeyModifiers) {
        self.key = key
        self.modifiers = modifiers
    }

    /// Default global Quick Capture shortcut: `⌥Space`.
    public static let defaultQuickCapture = MacHotkeyShortcut(key: .space, modifiers: [.option])

    /// Default global Command Palette shortcut: `⌥⌘K`.
    public static let defaultCommandPalette = MacHotkeyShortcut(key: .k, modifiers: [.option, .command])

    /// Canonical macOS display string (e.g. `"⌥Space"`, `"⌥⌘K"`).
    public var displayString: String {
        "\(modifiers.glyphString)\(key.displayName)"
    }

    /// Canonical portable string for persistence and CLI/test serialization (e.g. `"option+space"`).
    public var storageString: String {
        (modifiers.storageTokens + [key.rawValue]).joined(separator: "+")
    }

    /// Parses either macOS glyph notation (`"⌥Space"`, `"⌥⌘K"`, `"⌃⇧P"`) or
    /// delimited word notation (`"Option+Space"`, `"Alt+Cmd+K"`, `"Ctrl-Shift-P"`).
    public static func parse(_ raw: String) -> Result<MacHotkeyShortcut, MacHotkeyValidationError> {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return .failure(.emptyInput)
        }

        var modifiers: MacHotkeyModifiers = []
        var remaining = trimmed

        // Extract leading macOS modifier glyphs (`⌃`, `⌥`, `⇧`, `⌘`) with optional spaces.
        while let first = remaining.first {
            switch first {
            case "⌘":
                modifiers.insert(.command)
                remaining.removeFirst()
            case "⌥":
                modifiers.insert(.option)
                remaining.removeFirst()
            case "⌃":
                modifiers.insert(.control)
                remaining.removeFirst()
            case "⇧":
                modifiers.insert(.shift)
                remaining.removeFirst()
            case " ", "+":
                if !modifiers.isEmpty {
                    remaining.removeFirst()
                } else {
                    break
                }
            default:
                break
            }
            if !["⌘", "⌥", "⌃", "⇧", " ", "+"].contains(first) {
                break
            }
        }

        let cleanedRemainder = remaining.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanedRemainder.isEmpty else {
            return .failure(.missingKey)
        }

        // Split remaining text on `+`, `-`, or whitespace when using word notation.
        let parts = cleanedRemainder
            .split(whereSeparator: { $0 == "+" || $0 == "-" || $0.isWhitespace })
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        guard !parts.isEmpty else {
            return .failure(.missingKey)
        }

        var resolvedKey: MacHotkeyKey?
        for token in parts {
            switch token.lowercased() {
            case "cmd", "command", "meta", "super", "⌘":
                modifiers.insert(.command)
            case "opt", "option", "alt", "⌥":
                modifiers.insert(.option)
            case "ctrl", "control", "ctl", "⌃":
                modifiers.insert(.control)
            case "shift", "shft", "⇧":
                modifiers.insert(.shift)
            default:
                guard resolvedKey == nil, let parsedKey = MacHotkeyKey.parseToken(token) else {
                    return .failure(.unknownToken(token))
                }
                resolvedKey = parsedKey
            }
        }

        guard let key = resolvedKey else {
            return .failure(.missingKey)
        }

        let shortcut = MacHotkeyShortcut(key: key, modifiers: modifiers)
        if let error = MacHotkeyValidator.validate(shortcut) {
            return .failure(error)
        }
        return .success(shortcut)
    }
}

/// Validates global macOS hotkeys against unsafe modifier combinations,
/// reserved macOS system shortcuts, and inter-action conflicts.
public enum MacHotkeyValidator {
    private static let reservedShortcuts: [MacHotkeyShortcut: String] = [
        MacHotkeyShortcut(key: .space, modifiers: [.command]): "Spotlight Search",
        MacHotkeyShortcut(key: .space, modifiers: [.control]): "Input Source Switch",
        MacHotkeyShortcut(key: .space, modifiers: [.control, .option]): "Next Input Source",
        MacHotkeyShortcut(key: .tab, modifiers: [.command]): "App Switcher",
        MacHotkeyShortcut(key: .tab, modifiers: [.command, .shift]): "Reverse App Switcher",
        MacHotkeyShortcut(key: .q, modifiers: [.command]): "Quit Application",
        MacHotkeyShortcut(key: .w, modifiers: [.command]): "Close Window",
        MacHotkeyShortcut(key: .h, modifiers: [.command]): "Hide Application",
        MacHotkeyShortcut(key: .h, modifiers: [.option, .command]): "Hide Others",
        MacHotkeyShortcut(key: .m, modifiers: [.command]): "Minimize Window",
        MacHotkeyShortcut(key: .c, modifiers: [.command]): "Copy",
        MacHotkeyShortcut(key: .v, modifiers: [.command]): "Paste",
        MacHotkeyShortcut(key: .x, modifiers: [.command]): "Cut",
        MacHotkeyShortcut(key: .a, modifiers: [.command]): "Select All",
        MacHotkeyShortcut(key: .z, modifiers: [.command]): "Undo",
        MacHotkeyShortcut(key: .z, modifiers: [.command, .shift]): "Redo",
        MacHotkeyShortcut(key: .s, modifiers: [.command]): "Save",
        MacHotkeyShortcut(key: .three, modifiers: [.command, .shift]): "Screenshot",
        MacHotkeyShortcut(key: .four, modifiers: [.command, .shift]): "Selection Screenshot",
        MacHotkeyShortcut(key: .five, modifiers: [.command, .shift]): "Screenshot Options",
        MacHotkeyShortcut(key: .q, modifiers: [.control, .command]): "Lock Screen",
        MacHotkeyShortcut(key: .escape, modifiers: [.option, .command]): "Force Quit",
    ]

    public static func validate(_ shortcut: MacHotkeyShortcut) -> MacHotkeyValidationError? {
        if shortcut.modifiers.isEmpty {
            return .missingModifier
        }
        if !shortcut.modifiers.hasPrimaryModifier {
            return .shiftOnlyNotAllowed
        }
        if let reserved = reservedShortcuts[shortcut] {
            return .reservedSystemShortcut(reserved)
        }
        return nil
    }

    /// Validates a full action -> shortcut map for both individual validity and duplicate bindings.
    public static func validateAssignments(
        _ assignments: [MacHotkeyAction: MacHotkeyShortcut]
    ) -> MacHotkeyValidationError? {
        var seen: [MacHotkeyShortcut: MacHotkeyAction] = [:]
        for action in MacHotkeyAction.allCases {
            guard let shortcut = assignments[action] else { continue }
            if let error = validate(shortcut) {
                return error
            }
            if let existing = seen[shortcut] {
                return .duplicateAssignment(existing: existing, incoming: action)
            }
            seen[shortcut] = action
        }
        return nil
    }
}

/// Opt-in configuration for macOS global shortcuts.
/// Disabled by default (`isEnabled == false`) until explicitly turned on in Preferences.
public struct MacHotkeyConfiguration: Codable, Equatable, Hashable, Sendable {
    public var isEnabled: Bool
    public var quickCapture: MacHotkeyShortcut
    public var commandPalette: MacHotkeyShortcut

    public init(
        isEnabled: Bool = false,
        quickCapture: MacHotkeyShortcut = .defaultQuickCapture,
        commandPalette: MacHotkeyShortcut = .defaultCommandPalette
    ) {
        self.isEnabled = isEnabled
        self.quickCapture = quickCapture
        self.commandPalette = commandPalette
    }

    public static let `default` = MacHotkeyConfiguration()

    public var assignments: [MacHotkeyAction: MacHotkeyShortcut] {
        [
            .quickCapture: quickCapture,
            .commandPalette: commandPalette,
        ]
    }

    public func shortcut(for action: MacHotkeyAction) -> MacHotkeyShortcut {
        switch action {
        case .quickCapture: return quickCapture
        case .commandPalette: return commandPalette
        }
    }

    public mutating func setShortcut(
        _ shortcut: MacHotkeyShortcut,
        for action: MacHotkeyAction
    ) -> MacHotkeyValidationError? {
        var candidate = assignments
        candidate[action] = shortcut
        if let error = MacHotkeyValidator.validateAssignments(candidate) {
            return error
        }
        switch action {
        case .quickCapture: quickCapture = shortcut
        case .commandPalette: commandPalette = shortcut
        }
        return nil
    }
}

/// UserDefaults persistence for `MacHotkeyConfiguration` (non-sensitive preferences only).
/// Automatically falls back to safe defaults if persisted data is corrupt or invalid.
public final class MacHotkeyConfigurationStore: @unchecked Sendable {
    public static let defaultKey = "com.shifamily.pocketagent.macos.hotkeys.v1"

    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults = .standard, key: String = MacHotkeyConfigurationStore.defaultKey) {
        self.defaults = defaults
        self.key = key
    }

    public func load() -> MacHotkeyConfiguration {
        guard let data = defaults.data(forKey: key),
              let decoded = try? JSONDecoder().decode(MacHotkeyConfiguration.self, from: data),
              MacHotkeyValidator.validateAssignments(decoded.assignments) == nil else {
            return .default
        }
        return decoded
    }

    public func save(_ config: MacHotkeyConfiguration) {
        guard MacHotkeyValidator.validateAssignments(config.assignments) == nil,
              let data = try? JSONEncoder().encode(config) else {
            return
        }
        defaults.set(data, forKey: key)
    }

    public func reset() {
        defaults.removeObject(forKey: key)
    }
}

// MARK: - macOS App Lock Idle Timeout Policy (PA-417)

/// Closed set of inactivity timeouts for optional macOS Touch ID / account password App Lock.
public enum MacAppLockIdleTimeout: Int, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case never = 0
    case oneMinute = 60
    case fiveMinutes = 300
    case fifteenMinutes = 900
    case thirtyMinutes = 1800

    public static let defaultTimeout: MacAppLockIdleTimeout = .fiveMinutes

    public var id: Int { rawValue }

    public var seconds: TimeInterval { TimeInterval(rawValue) }

    public var displayName: String {
        switch self {
        case .never: return "Never"
        case .oneMinute: return "1 minute"
        case .fiveMinutes: return "5 minutes"
        case .fifteenMinutes: return "15 minutes"
        case .thirtyMinutes: return "30 minutes"
        }
    }
}

/// Pure Foundation evaluator determining whether macOS App Lock should engage
/// based on reported HID idle duration.
public enum MacAppLockIdleEvaluator {
    public static func shouldLock(
        isEnabled: Bool,
        isLocked: Bool,
        timeout: MacAppLockIdleTimeout,
        idleSeconds: TimeInterval
    ) -> Bool {
        guard isEnabled, !isLocked, timeout != .never else { return false }
        guard idleSeconds.isFinite, idleSeconds >= 0 else { return false }
        return idleSeconds >= timeout.seconds
    }
}

/// Persists `MacAppLockIdleTimeout` and `lockOnDisplaySleep` in `UserDefaults`.
public struct MacAppLockPreferencesStore: Sendable {
    public static let idleTimeoutDefaultsKey = "com.shifamily.pocketagent.macos.appLock.idleTimeoutSeconds"
    public static let lockOnDisplaySleepDefaultsKey = "com.shifamily.pocketagent.macos.appLock.lockOnDisplaySleep"

    public init() {}

    public func loadIdleTimeout(from defaults: UserDefaults = .standard) -> MacAppLockIdleTimeout {
        guard defaults.object(forKey: Self.idleTimeoutDefaultsKey) != nil else {
            return .defaultTimeout
        }
        let raw = defaults.integer(forKey: Self.idleTimeoutDefaultsKey)
        return MacAppLockIdleTimeout(rawValue: raw) ?? .defaultTimeout
    }

    public func saveIdleTimeout(_ timeout: MacAppLockIdleTimeout, to defaults: UserDefaults = .standard) {
        defaults.set(timeout.rawValue, forKey: Self.idleTimeoutDefaultsKey)
    }

    public func loadLockOnDisplaySleep(from defaults: UserDefaults = .standard) -> Bool {
        guard defaults.object(forKey: Self.lockOnDisplaySleepDefaultsKey) != nil else {
            return true
        }
        return defaults.bool(forKey: Self.lockOnDisplaySleepDefaultsKey)
    }

    public func saveLockOnDisplaySleep(_ enabled: Bool, to defaults: UserDefaults = .standard) {
        defaults.set(enabled, forKey: Self.lockOnDisplaySleepDefaultsKey)
    }
}

// MARK: - macOS Bridge Capabilities & Window Routing Policy

public extension BridgeCapabilities {
    /// Capabilities advertised by the native macOS 14+ `PocketAgentMac` shell.
    static func macOSDefault() -> BridgeCapabilities {
        BridgeCapabilities(
            localNotify: true,
            apns: false,
            multiWindow: true,
            audioSession: true,
            pencilKit: false,
            pdfInk: false,
            liveActivities: false,
            documentScanner: false,
            spotlight: true,
            haptics: false,
            nativeChrome: true,
            quickLook: true,
            commandPalette: true,
            nativeDrop: true,
            offlineNotes: true,
            voiceMode: true,
            spokenCues: true,
            attentionInbox: true,
            liveTextScanner: false,
            pipStatusMonitor: true,
            diffViewer: true,
            terminalControls: false
        )
    }
}

public extension BridgeBootstrapConfig {
    /// Builds an origin-scoped `BridgeBootstrapConfig` advertising `platform: 'macos'`.
    static func makeMacOS(
        appVersion: String,
        allowedOrigin: Origin,
        serverId: String? = nil,
        capabilities: BridgeCapabilities = .macOSDefault()
    ) -> BridgeBootstrapConfig {
        BridgeBootstrapConfig(
            platform: .macos,
            appVersion: appVersion,
            allowedOrigin: allowedOrigin.serialized,
            serverId: serverId,
            capabilities: capabilities
        )
    }
}

/// Classification of `window.open`, `target="_blank"`, and bridge `openWindow` URLs
/// inside `PocketAgentMac` (`MacShellWindowView`).
public enum MacWindowRoutingDecision: Equatable, Sendable {
    /// Open an independent native macOS `WindowGroup` sharing `WKWebsiteDataStore.default()`.
    case openNewWindow(URL)
    /// Open external `http(s)` links in the user's default macOS web browser (`NSWorkspace`).
    case openInDefaultBrowser(URL)
    /// Hand off `mailto:` / `tel:` to `NSWorkspace.shared.open`.
    case openSystemURL(URL)
    /// Reject unsafe schemes (`javascript:`, `data:`, `file:`, etc.).
    case ignore
}

/// Snapshot of a candidate macOS window evaluated by `MacWindowRoutingPolicy`
/// when deciding whether to focus/navigate an existing PocketAgent shell window
/// or open a new window.
///
/// Foundation-only so window-selection invariants (excluding `MenuBarExtra`
/// status windows, `NSPanel`s, Settings, breakouts, and windows pinned to other
/// server profiles) are directly unit-tested in `PocketAgentCoreTests`.
public struct MacShellWindowCandidate: Equatable, Hashable, Sendable {
    public let windowID: UUID
    public let profileID: UUID?
    public let isBreakout: Bool
    public let isVisible: Bool
    public let canBecomeMain: Bool
    public let isPanel: Bool
    public let isSystemOrMenuBarWindow: Bool
    public let isKeyOrMain: Bool
    public let focusSequence: UInt64

    public init(
        windowID: UUID,
        profileID: UUID?,
        isBreakout: Bool = false,
        isVisible: Bool = true,
        canBecomeMain: Bool = true,
        isPanel: Bool = false,
        isSystemOrMenuBarWindow: Bool = false,
        isKeyOrMain: Bool = false,
        focusSequence: UInt64 = 0
    ) {
        self.windowID = windowID
        self.profileID = profileID
        self.isBreakout = isBreakout
        self.isVisible = isVisible
        self.canBecomeMain = canBecomeMain
        self.isPanel = isPanel
        self.isSystemOrMenuBarWindow = isSystemOrMenuBarWindow
        self.isKeyOrMain = isKeyOrMain
        self.focusSequence = focusSequence
    }

    /// True only for visible, main-capable PocketAgent shell windows — never
    /// `MenuBarExtra` status windows, floating `NSPanel`s, or Settings windows.
    public var isEligibleShellWindow: Bool {
        isVisible && canBecomeMain && !isPanel && !isSystemOrMenuBarWindow
    }
}

/// Result of selecting a target window for focusing or routing a server URL/hash.
public enum MacWindowSelectionDecision: Equatable, Hashable, Sendable {
    case reuseWindow(UUID)
    case openNewWindow
}

/// Pure origin-scoped URL routing and profile-aware window selection policy for
/// the native macOS multi-window shell.
public enum MacWindowRoutingPolicy {
    public static func classifyNewWindow(
        url: URL,
        originGuard: OriginGuard?
    ) -> MacWindowRoutingDecision {
        guard let scheme = url.scheme?.lowercased() else {
            return .ignore
        }
        if scheme == "mailto" || scheme == "tel" {
            return .openSystemURL(url)
        }
        guard scheme == "http" || scheme == "https" else {
            return .ignore
        }
        if let originGuard, originGuard.isSameOriginNavigation(url: url) {
            return .openNewWindow(url)
        }
        return .openInDefaultBrowser(url)
    }

    public static func resolveBridgeWindowURL(
        hashOrUrl: String,
        profile: ServerProfile,
        originGuard: OriginGuard?
    ) -> URL? {
        URLRoutingPolicy.resolveBridgeWindowURL(
            hashOrUrl: hashOrUrl,
            profile: profile,
            originGuard: originGuard
        )
    }

    /// Selects an existing registered non-breakout shell window showing `targetProfileID`
    /// to receive an in-app route (e.g. approval or CI build link), or `.openNewWindow`
    /// if `preferNewWindow` is true or no eligible window matches `targetProfileID`.
    ///
    /// Invariants:
    /// - Never selects a `MenuBarExtra` status window, `NSPanel`, Settings window, or
    ///   hidden/non-main window (`isEligibleShellWindow == false`).
    /// - Never routes a server's URL/IDs into a window pinned to a different server profile.
    /// - Never hijacks a breakout window (`#/breakout/notes`, `#/breakout/ink`, `/code/`).
    public static func selectWindowForRoute(
        candidates: [MacShellWindowCandidate],
        targetProfileID: UUID,
        preferNewWindow: Bool = false
    ) -> MacWindowSelectionDecision {
        guard !preferNewWindow else {
            return .openNewWindow
        }
        return selectBestMatchingWindow(
            in: candidates,
            requiredProfileID: targetProfileID
        )
    }

    /// Selects an existing registered non-breakout shell window for "Open Main Window"
    /// or server-switcher focus, scoped to `activeProfileID` (or an onboarding window
    /// when `activeProfileID == nil`).
    public static func selectWindowForMainFocus(
        candidates: [MacShellWindowCandidate],
        activeProfileID: UUID?
    ) -> MacWindowSelectionDecision {
        selectBestMatchingWindow(
            in: candidates,
            requiredProfileID: activeProfileID
        )
    }

    private static func selectBestMatchingWindow(
        in candidates: [MacShellWindowCandidate],
        requiredProfileID: UUID?
    ) -> MacWindowSelectionDecision {
        let matching = candidates.enumerated().filter { _, candidate in
            candidate.isEligibleShellWindow
                && !candidate.isBreakout
                && candidate.profileID == requiredProfileID
        }
        guard let best = matching.max(by: { lhs, rhs in
            let a = lhs.element
            let b = rhs.element
            if a.isKeyOrMain != b.isKeyOrMain {
                return !a.isKeyOrMain && b.isKeyOrMain
            }
            if a.focusSequence != b.focusSequence {
                return a.focusSequence < b.focusSequence
            }
            // Prefer earlier index when focusSequence ties (front-to-back order).
            return lhs.offset > rhs.offset
        }) else {
            return .openNewWindow
        }
        return .reuseWindow(best.element.windowID)
    }
}

// MARK: - macOS Native Fast-Path Routing & Inspector Coordination Policy (PA-418)

/// Result of routing a line-level **Ask Agent** request from the docked macOS
/// `MacWorkspaceInspectorView` while Native Fast-Path is active.
/// Strictly pre-fills the composer — never auto-sends.
public enum MacFastPathAskAgentResolution: Equatable, Sendable {
    /// The currently open native chat matches the payload; append directly to its draft.
    case appendToActive
    /// Another structured session or Pocket Agent chat matches; pre-fill its in-memory
    /// draft and select it in `FastPathRouter` without sending.
    case prefillAndSelect(FastPathTargetSelection)
    /// Target is a terminal session, not currently loaded as a native chat, or locked;
    /// caller should fall back to copying the reference (never auto-sending).
    case fallbackCopyOrWeb
}

/// Pure Foundation-only policy helpers for `PocketAgentMac` Native Fast-Path (PA-418).
public enum MacFastPathPolicy {
    /// Determines whether a newly opened macOS `WindowGroup` should start in `WKWebView`
    /// even when Native Fast-Path is enabled.
    ///
    /// - `nil` or a bare server root URL (e.g. `⌘N` New Window `https://hub.example.com`,
    ///   `https://hub.example.com/`, or `https://hub.example.com/#/`) stays on Native Home.
    /// - Breakout windows (`isBreakout == true`) or deep routes (non-root fragment such as
    ///   `#/s/<id>`, `#/planner/<id>`, `#/notes/<id>`, or non-root path such as `/code/...`)
    ///   open directly in `WKWebView`.
    public static func shouldStartInWebView(
        launchRequest: WindowLaunchRequest?,
        profile: ServerProfile?
    ) -> Bool {
        guard let launchRequest else { return false }
        if launchRequest.isBreakout { return true }
        guard let reqURL = launchRequest.url else { return false }

        if URLRoutingPolicy.isBreakoutOrMultiWindowURL(reqURL) {
            return true
        }

        if let fragment = reqURL.fragment {
            let trimmed = fragment.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty && trimmed != "/" {
                return true
            }
        }

        if let query = reqURL.query, !query.isEmpty {
            return true
        }

        let reqPath = reqURL.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let basePath = profile?.url?.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")) ?? ""
        if reqPath != basePath && !reqPath.isEmpty {
            return true
        }

        return false
    }

    /// Suppresses `WKWebView` load error banners while the WebView is silently pre-warming
    /// off-screen behind `MacNativeHomeView` or while App Lock is active.
    public static func shouldShowWebLoadError(
        isHiddenForFastPath: Bool,
        isLocked: Bool,
        error: String?
    ) -> Bool {
        guard !isHiddenForFastPath, !isLocked, let error else { return false }
        return !error.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Computes the macOS window title when Native Fast-Path is visible, always redacting
    /// to `"PocketAgent"` while locked via `AppLockPolicy`.
    public static func effectiveNativeWindowTitle(
        profileName: String?,
        selectedTarget: FastPathTargetSelection?,
        isLocked: Bool,
        isShowingMissionControl: Bool = false
    ) -> WindowTitlePayload {
        guard !isLocked else { return .defaultTitle }
        let raw: WindowTitlePayload
        if isShowingMissionControl {
            let subtitle = (profileName?.isEmpty == false) ? profileName : nil
            raw = WindowTitlePayload(title: "Mission Control", subtitle: subtitle)
        } else if let selectedTarget {
            let subtitle: String?
            if let profileName, !profileName.isEmpty {
                subtitle = "\(profileName) · \(selectedTarget.subtitle)"
            } else {
                subtitle = selectedTarget.subtitle
            }
            raw = WindowTitlePayload(title: selectedTarget.displayTitle, subtitle: subtitle)
        } else if let profileName, !profileName.isEmpty {
            raw = WindowTitlePayload(title: WindowTitleConstants.defaultTitle, subtitle: profileName)
        } else {
            raw = .defaultTitle
        }
        return AppLockPolicy.effectiveWindowTitle(raw, isLocked: isLocked)
    }

    /// True when handing off from Native Fast-Path to `WKWebView` on HTTP 401 should
    /// reload an already-ready WebView (so a stale authenticated SPA transitions to login)
    /// without triggering reload loops when already unauthenticated or freshly mounted.
    public static func shouldReloadWebViewOnUnauthorized(
        wasAuthenticated: Bool,
        warmupState: FastPathWebWarmupState,
        isLocked: Bool
    ) -> Bool {
        !isLocked && wasAuthenticated && warmupState == .ready
    }

    /// Resolves where an **Ask Agent** diff/code line pre-fill should land while Native
    /// Fast-Path is visible. Strictly pre-fill only — never auto-sends.
    public static func resolveAskAgentTarget(
        payload: DiffViewerAskAgentPayload,
        activeTarget: FastPathTargetSelection?,
        sessions: [FleetSessionItem],
        plannerChats: [FleetPlannerChatItem],
        isLocked: Bool
    ) -> MacFastPathAskAgentResolution {
        guard !isLocked else { return .fallbackCopyOrWeb }

        if let activeTarget {
            switch activeTarget {
            case .codingSession(let sid, let hid, _, _, _, _, _):
                if payload.kind == .session && sid == payload.sessionId && hid == payload.hostId {
                    return .appendToActive
                }
            case .plannerChat(let cid, let hid, _, _, _):
                if payload.kind == .plannerChat && cid == payload.sessionId && hid == payload.hostId {
                    return .appendToActive
                }
            case .conversation, .terminalSession, .notesVault, .docWorkspace:
                break
            }
        }

        switch payload.kind {
        case .session:
            if let matched = sessions.first(where: {
                $0.sessionID == payload.sessionId && $0.hostID == payload.hostId && !$0.isTerminal
            }), let target = matched.nativeChatTarget {
                return .prefillAndSelect(target)
            }
        case .plannerChat:
            if let matched = plannerChats.first(where: {
                $0.chatID == payload.sessionId && $0.hostID == payload.hostId
            }) {
                return .prefillAndSelect(matched.nativeChatTarget)
            }
        }

        return .fallbackCopyOrWeb
    }

    /// Concise human-readable label for the persistent `< Native Home` return bar.
    public static func handoffReasonLabel(_ reason: WebViewHandoffReason) -> String {
        switch reason {
        case .fullWebView: return "Full Web"
        case .terminal: return "Terminal (Web)"
        case .notes: return "Notes (Web)"
        case .compose: return "New Session (Web)"
        case .route: return "Web View"
        case .authRequired: return "Sign In"
        case .fastPathDisabled: return "Web View"
        }
    }

    // MARK: - M1C Mission Control, Launcher & Usage Policy (PA-419)

    /// Merges partial-fetch warnings from `NativeMissionControlStore` with deterministic
    /// notices for any enabled Hub hosts that are currently offline (unless all enabled
    /// hosts are already offline and covered by the store's summary warning).
    public static func effectiveMissionControlWarnings(
        storeWarnings: [String],
        hosts: [FleetHostItem],
        isHub: Bool
    ) -> [String] {
        var result: [String] = []
        var seen: Set<String> = []
        func appendUnique(_ raw: String) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { return }
            result.append(trimmed)
        }
        for warning in storeWarnings {
            appendUnique(warning)
        }
        guard isHub else { return result }
        let enabledHosts = hosts.filter(\.enabled)
        let offlineHosts = enabledHosts.filter { !$0.online }
        // If every enabled host is offline, `NativeMissionControlClient` already emits
        // an aggregate warning; only emit per-host offline notices for partial outages.
        if !offlineHosts.isEmpty && offlineHosts.count == enabledHosts.count && result.isEmpty {
            appendUnique("All Hub hosts are currently offline.")
        } else if !offlineHosts.isEmpty && offlineHosts.count < enabledHosts.count {
            let sortedLabels = offlineHosts
                .map { host -> String in
                    let trimmed = host.label.trimmingCharacters(in: .whitespacesAndNewlines)
                    return trimmed.isEmpty ? host.id : trimmed
                }
                .sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
            for label in sortedLabels {
                let alreadyMentioned = result.contains {
                    $0.localizedCaseInsensitiveContains(label)
                }
                if !alreadyMentioned {
                    appendUnique("\(label): host is offline (not included in board).")
                }
            }
        }
        return result
    }

    /// Resolves where `MacShellWindowView` should route immediately after creating a
    /// coding session or Pocket Agent chat in `MacNewSessionSheet`.
    ///
    /// When Native Fast-Path is disabled, routes directly to the pre-warmed `WKWebView`
    /// so the newly created session is visible immediately rather than hidden behind WebView.
    /// When Fast-Path is enabled, delegates to `NativeSessionLaunchResult.destination(useNativeTerminal:)`.
    public static func resolveNewSessionDestination(
        result: NativeSessionLaunchResult,
        isFastPathEnabled: Bool,
        useNativeTerminal: Bool
    ) -> NativeSessionLaunchDestination {
        guard isFastPathEnabled else {
            return .webView(
                hashRoute: result.hashRoute,
                reason: result.isTerminal ? .terminal : .route
            )
        }
        return result.destination(useNativeTerminal: useNativeTerminal)
    }

    /// True when `MacNewSessionSheet` can safely hand off an optional initial prompt
    /// strictly in memory to `NativeChatStore.queueInitialPromptForLaunch` upon creation.
    public static func canQueueInitialPromptOnLaunch(
        isFastPathEnabled: Bool,
        isLocked: Bool
    ) -> Bool {
        isFastPathEnabled && !isLocked && AppLockPolicy.allowsSessionLauncherPresentation(isLocked: isLocked)
    }

    /// True when the compact concentric Usage & Quota ring bar should render in `MacNativeHomeView`.
    public static func shouldPresentUsageRings(
        renderableCount: Int,
        isLoading: Bool,
        isLocked: Bool
    ) -> Bool {
        guard AppLockPolicy.allowsUsagePresentation(isLocked: isLocked) else { return false }
        return renderableCount > 0 || isLoading
    }
}
