import Foundation

/// Shared constants, error codes, and DTOs matching `packages/protocol/src/desktop.ts`
/// and `docs/desktop-helper-contract.md` (PA-278 / PA-279).
public enum DesktopContract {
    public static let serverName = "pocketagent-desktop-helper"
    public static let serverVersion = "1.0.0"
    public static let mcpProtocolVersion = "2025-03-26"
    public static let bundleIdentifier = "com.pocketagent.desktophelper"

    public static let maxScreenshotWidth = 1280
    public static let maxScreenshotHeight = 1280
    public static let maxScreenshotBytes = 1_500_000
    public static let defaultJpegQuality = 80
    public static let maxTypeChars = 2_000
    public static let defaultMaxTreeDepth = 6
    public static let maxTreeDepth = 12
    public static let defaultMaxTreeNodes = 250
    public static let maxTreeNodes = 600

    public static let readOnlyTools: [String] = [
        "desktop_screenshot",
        "desktop_list_windows",
        "desktop_ui_tree",
        "desktop_ui_find",
    ]

    public static let mutatingTools: [String] = [
        "desktop_click",
        "desktop_move",
        "desktop_scroll",
        "desktop_type",
        "desktop_key",
        "desktop_ui_invoke",
        "desktop_focus_window",
    ]

    public static var allTools: [String] {
        readOnlyTools + mutatingTools
    }
}

public enum DesktopErrorCodes {
    public static let secureDesktop = "secure_desktop"
    public static let targetElevated = "target_elevated"
    public static let sessionDisconnected = "session_disconnected"
    public static let notOnConsole = "not_on_console"
    public static let dpiUnaware = "dpi_unaware"
    public static let passwordFieldRefused = "password_field_refused"
    public static let permissionDenied = "permission_denied"
    public static let screenLocked = "screen_locked"
    public static let loginWindow = "login_window"
    public static let secureInputEnabled = "secure_input_enabled"
    public static let displayAsleep = "display_asleep"
    public static let elementNotFound = "element_not_found"
    public static let patternUnsupported = "pattern_unsupported"
    public static let windowNotFound = "window_not_found"
    public static let invalidInput = "invalid_input"
    public static let actionFailed = "action_failed"
}

public enum DesktopPermissionId: String, Codable, Equatable, Sendable {
    case screenRecording = "screen_recording"
    case accessibility = "accessibility"
}

public struct DesktopMissingPermission: Codable, Equatable, Sendable {
    public let id: DesktopPermissionId
    public let label: String
    public let settingsPath: String

    public init(id: DesktopPermissionId, label: String, settingsPath: String) {
        self.id = id
        self.label = label
        self.settingsPath = settingsPath
    }

    public static let screenRecording = DesktopMissingPermission(
        id: .screenRecording,
        label: "Screen Recording",
        settingsPath: "System Settings > Privacy & Security > Screen Recording"
    )

    public static let accessibility = DesktopMissingPermission(
        id: .accessibility,
        label: "Accessibility",
        settingsPath: "System Settings > Privacy & Security > Accessibility"
    )
}

public struct DesktopErrorPayload: Codable, Equatable, Sendable {
    public let code: String
    public let message: String
    public let hint: String?
    public let missingPermissions: [DesktopMissingPermission]?

    public init(
        code: String,
        message: String,
        hint: String? = nil,
        missingPermissions: [DesktopMissingPermission]? = nil
    ) {
        self.code = code
        self.message = message
        self.hint = hint
        self.missingPermissions = (missingPermissions?.isEmpty == false) ? missingPermissions : nil
    }
}

public final class DesktopHelperError: Error, Sendable {
    public let payload: DesktopErrorPayload

    public var code: String { payload.code }
    public var message: String { payload.message }
    public var hint: String? { payload.hint }
    public var missingPermissions: [DesktopMissingPermission]? { payload.missingPermissions }

    public init(
        code: String,
        message: String,
        hint: String? = nil,
        missingPermissions: [DesktopMissingPermission]? = nil
    ) {
        self.payload = DesktopErrorPayload(
            code: code,
            message: message,
            hint: hint,
            missingPermissions: missingPermissions
        )
    }

    public init(payload: DesktopErrorPayload) {
        self.payload = payload
    }
}

public struct DesktopBounds: Codable, Equatable, Sendable {
    public let x: Int
    public let y: Int
    public let width: Int
    public let height: Int

    public init(x: Int, y: Int, width: Int, height: Int) {
        self.x = x
        self.y = y
        self.width = max(0, width)
        self.height = max(0, height)
    }
}

public struct DesktopWindowDto: Codable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let processName: String
    public let pid: Int
    public let bounds: DesktopBounds
    public let focused: Bool
    public let minimized: Bool
    public let elevated: Bool

    public init(
        id: String,
        title: String,
        processName: String,
        pid: Int,
        bounds: DesktopBounds,
        focused: Bool,
        minimized: Bool,
        elevated: Bool = false
    ) {
        self.id = id
        self.title = title
        self.processName = processName
        self.pid = pid
        self.bounds = bounds
        self.focused = focused
        self.minimized = minimized
        self.elevated = elevated
    }
}

public struct DesktopUiNodeDto: Codable, Equatable, Sendable {
    public let ref: String
    public let controlType: String
    public let name: String
    public let automationId: String?
    public let bounds: DesktopBounds?
    public let enabled: Bool
    public let isPassword: Bool?
    public let patterns: [String]
    public let value: String?
    public let depth: Int

    public init(
        ref: String,
        controlType: String,
        name: String,
        automationId: String? = nil,
        bounds: DesktopBounds? = nil,
        enabled: Bool,
        isPassword: Bool? = nil,
        patterns: [String],
        value: String? = nil,
        depth: Int
    ) {
        self.ref = ref
        self.controlType = controlType
        self.name = name
        self.automationId = automationId
        self.bounds = bounds
        self.enabled = enabled
        self.isPassword = isPassword
        self.patterns = patterns
        self.value = (isPassword == true) ? nil : value
        self.depth = depth
    }

    private enum CodingKeys: String, CodingKey {
        case ref, controlType, name, automationId, bounds, enabled, isPassword, patterns, value, depth
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(ref, forKey: .ref)
        try container.encode(controlType, forKey: .controlType)
        try container.encode(name, forKey: .name)
        try container.encodeIfPresent(automationId, forKey: .automationId)
        try container.encodeIfPresent(bounds, forKey: .bounds)
        try container.encode(enabled, forKey: .enabled)
        try container.encodeIfPresent(isPassword, forKey: .isPassword)
        try container.encode(patterns, forKey: .patterns)
        if isPassword == true {
            try container.encodeNil(forKey: .value)
        } else {
            try container.encodeIfPresent(value, forKey: .value)
        }
        try container.encode(depth, forKey: .depth)
    }
}

public struct DesktopScreenshotDto: Codable, Equatable, Sendable {
    public let mediaType: String
    public let data: String
    public let width: Int
    public let height: Int
    public let monitorIndex: Int
    public let monitorBounds: DesktopBounds
    public let scale: Double
    public let bytes: Int
    public let dpiAware: Bool

    public init(
        mediaType: String,
        data: String,
        width: Int,
        height: Int,
        monitorIndex: Int,
        monitorBounds: DesktopBounds,
        scale: Double,
        bytes: Int,
        dpiAware: Bool = true
    ) {
        self.mediaType = mediaType
        self.data = data
        self.width = width
        self.height = height
        self.monitorIndex = monitorIndex
        self.monitorBounds = monitorBounds
        self.scale = scale
        self.bytes = bytes
        self.dpiAware = dpiAware
    }
}

public struct DesktopHealthDto: Codable, Equatable, Sendable {
    public let ok: Bool
    public let state: String
    public let code: String?
    public let message: String?
    public let hint: String?
    public let missingPermissions: [DesktopMissingPermission]?
    public let dpiAware: Bool
    public let screenRecordingGranted: Bool
    public let accessibilityGranted: Bool
    public let secureInputEnabled: Bool

    public init(
        ok: Bool,
        state: String,
        code: String? = nil,
        message: String? = nil,
        hint: String? = nil,
        missingPermissions: [DesktopMissingPermission]? = nil,
        dpiAware: Bool = true,
        screenRecordingGranted: Bool,
        accessibilityGranted: Bool,
        secureInputEnabled: Bool
    ) {
        self.ok = ok
        self.state = state
        self.code = code
        self.message = message
        self.hint = hint
        self.missingPermissions = (missingPermissions?.isEmpty == false) ? missingPermissions : nil
        self.dpiAware = dpiAware
        self.screenRecordingGranted = screenRecordingGranted
        self.accessibilityGranted = accessibilityGranted
        self.secureInputEnabled = secureInputEnabled
    }
}
