import Foundation

#if os(macOS)
import CoreGraphics
#endif

public struct DesktopPointerResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let x: Double?
    public let y: Double?
    public let button: String?
    public let clickCount: Int?

    public init(ok: Bool, x: Double? = nil, y: Double? = nil, button: String? = nil, clickCount: Int? = nil) {
        self.ok = ok
        self.x = x
        self.y = y
        self.button = button
        self.clickCount = clickCount
    }
}

public struct DesktopTypeResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let charsTyped: Int
    public let submitted: Bool

    public init(ok: Bool, charsTyped: Int, submitted: Bool) {
        self.ok = ok
        self.charsTyped = charsTyped
        self.submitted = submitted
    }
}

public struct DesktopKeyResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let key: String

    public init(ok: Bool, key: String) {
        self.ok = ok
        self.key = key
    }
}

/// Protocol abstracting CGEvent pointer & keyboard input for unit testing.
public protocol InputControlling: Sendable {
    func click(x: Double, y: Double, button: String, clickCount: Int) throws -> DesktopPointerResult
    func move(x: Double, y: Double) throws -> DesktopPointerResult
    func scroll(x: Double?, y: Double?, deltaX: Double, deltaY: Double) throws -> DesktopPointerResult
    func typeText(_ text: String, submit: Bool) throws -> DesktopTypeResult
    func pressKey(_ key: String) throws -> DesktopKeyResult
}

#if os(macOS)
/// macOS `CGEvent` pointer and keyboard controller (PA-279).
///
/// Security & privacy invariants:
/// - Refuses typing into `AXSecureTextField` with `password_field_refused`.
/// - Refuses keyboard input while `IsSecureEventInputEnabled()` is true with
///   `secure_input_enabled`.
/// - Never logs or returns typed text (only `charsTyped` and `submitted`).
public final class InputController: InputControlling, @unchecked Sendable {
    private let sessionState: SessionStateProviding
    private let accessibility: AccessibilityControlling

    public init(sessionState: SessionStateProviding, accessibility: AccessibilityControlling) {
        self.sessionState = sessionState
        self.accessibility = accessibility
    }

    public func move(x: Double, y: Double) throws -> DesktopPointerResult {
        try sessionState.requireReady(for: .pointerInput)
        try validateCoordinate(x, name: "x")
        try validateCoordinate(y, name: "y")

        let source = makeEventSource()
        let point = CGPoint(x: x, y: y)
        guard let event = CGEvent(
            mouseEventSource: source,
            mouseType: .mouseMoved,
            mouseCursorPosition: point,
            mouseButton: .left
        ) else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.actionFailed,
                message: "Failed to construct CGEvent mouseMoved."
            )
        }
        event.post(tap: .cghidEventTap)
        return DesktopPointerResult(ok: true, x: x, y: y)
    }

    public func click(x: Double, y: Double, button: String, clickCount: Int) throws -> DesktopPointerResult {
        try sessionState.requireReady(for: .pointerInput)
        try validateCoordinate(x, name: "x")
        try validateCoordinate(y, name: "y")

        let count = CoordinateMath.clampInt(clickCount, min: 1, max: 3)
        let normalizedButton = button.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        let downType: CGEventType
        let upType: CGEventType
        let cgButton: CGMouseButton
        switch normalizedButton {
        case "left":
            downType = .leftMouseDown
            upType = .leftMouseUp
            cgButton = .left
        case "right":
            downType = .rightMouseDown
            upType = .rightMouseUp
            cgButton = .right
        case "middle":
            downType = .otherMouseDown
            upType = .otherMouseUp
            cgButton = .center
        default:
            throw DesktopHelperError(
                code: DesktopErrorCodes.invalidInput,
                message: "Invalid mouse button '\(button)'. Expected 'left', 'right', or 'middle'."
            )
        }

        let source = makeEventSource()
        let point = CGPoint(x: x, y: y)

        if let moveEvent = CGEvent(
            mouseEventSource: source,
            mouseType: .mouseMoved,
            mouseCursorPosition: point,
            mouseButton: .left
        ) {
            moveEvent.post(tap: .cghidEventTap)
        }

        for state in 1...count {
            guard let down = CGEvent(
                mouseEventSource: source,
                mouseType: downType,
                mouseCursorPosition: point,
                mouseButton: cgButton
            ),
            let up = CGEvent(
                mouseEventSource: source,
                mouseType: upType,
                mouseCursorPosition: point,
                mouseButton: cgButton
            ) else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.actionFailed,
                    message: "Failed to construct CGEvent mouse click."
                )
            }
            down.setIntegerValueField(.mouseEventClickState, value: Int64(state))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(state))
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }

        return DesktopPointerResult(ok: true, x: x, y: y, button: normalizedButton, clickCount: count)
    }

    public func scroll(x: Double?, y: Double?, deltaX: Double, deltaY: Double) throws -> DesktopPointerResult {
        try sessionState.requireReady(for: .pointerInput)

        let source = makeEventSource()
        if let x, let y {
            try validateCoordinate(x, name: "x")
            try validateCoordinate(y, name: "y")
            if let moveEvent = CGEvent(
                mouseEventSource: source,
                mouseType: .mouseMoved,
                mouseCursorPosition: CGPoint(x: x, y: y),
                mouseButton: .left
            ) {
                moveEvent.post(tap: .cghidEventTap)
            }
        }

        let wheels = CoordinateMath.scrollWheelDeltas(deltaX: deltaX, deltaY: deltaY)
        guard let event = CGEvent(
            scrollWheelEvent2Source: source,
            units: .line,
            wheelCount: 2,
            wheel1: wheels.wheel1,
            wheel2: wheels.wheel2,
            wheel3: 0
        ) else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.actionFailed,
                message: "Failed to construct CGEvent scrollWheel."
            )
        }
        event.post(tap: .cghidEventTap)
        return DesktopPointerResult(ok: true, x: x, y: y)
    }

    public func typeText(_ text: String, submit: Bool) throws -> DesktopTypeResult {
        try sessionState.requireReady(for: .keyboardInput)

        if text.isEmpty {
            throw DesktopHelperError(
                code: DesktopErrorCodes.invalidInput,
                message: "desktop_type requires non-empty text."
            )
        }
        if text.count > DesktopContract.maxTypeChars {
            throw DesktopHelperError(
                code: DesktopErrorCodes.invalidInput,
                message: "desktop_type text exceeds maximum length of \(DesktopContract.maxTypeChars) characters."
            )
        }

        if accessibility.isFocusedElementPassword() {
            throw DesktopHelperError(
                code: DesktopErrorCodes.passwordFieldRefused,
                message: "Refusing to type into a password field (AXSecureTextField). Ask a person at the machine to enter credentials directly."
            )
        }

        // Re-check Secure Event Input right before posting events.
        try sessionState.requireReady(for: .keyboardInput)

        let source = makeEventSource()
        // Normalize CRLF to LF and split on newlines so Return presses work cleanly
        // across AppKit text views (e.g. TextEdit) and dialogs.
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false)

        for (lineIdx, segment) in lines.enumerated() {
            if !segment.isEmpty {
                try postUnicodeString(String(segment), source: source)
            }
            if lineIdx < lines.count - 1 {
                try postKeyCode(KeyMapping.returnKeyCode, modifiers: [], source: source)
            }
        }

        if submit {
            try postKeyCode(KeyMapping.returnKeyCode, modifiers: [], source: source)
        }

        return DesktopTypeResult(ok: true, charsTyped: text.count, submitted: submit)
    }

    public func pressKey(_ key: String) throws -> DesktopKeyResult {
        try sessionState.requireReady(for: .keyboardInput)

        guard let chord = KeyMapping.parseChord(key) else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.invalidInput,
                message: "Unsupported or invalid key chord '\(key)'."
            )
        }

        let source = makeEventSource()
        try postKeyCode(chord.keyCode, modifiers: chord.modifiers, source: source)
        return DesktopKeyResult(ok: true, key: key)
    }

    // MARK: - Private CGEvent helpers

    private func makeEventSource() -> CGEventSource? {
        CGEventSource(stateID: .hidSystemState)
    }

    private func validateCoordinate(_ value: Double, name: String) throws {
        guard value.isFinite, value >= -100_000, value <= 100_000 else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.invalidInput,
                message: "Coordinate '\(name)' must be a finite number within [-100000, 100000]."
            )
        }
    }

    /// Posts Unicode text in chunks of up to 16 UTF-16 code units because
    /// `CGEventKeyboardSetUnicodeString` truncates buffers longer than 20 UniChars.
    private func postUnicodeString(_ text: String, source: CGEventSource?) throws {
        let units = Array(text.utf16)
        let chunkSize = 16
        var offset = 0

        while offset < units.count {
            let end = min(units.count, offset + chunkSize)
            let chunk = Array(units[offset..<end])
            guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.actionFailed,
                    message: "Failed to construct CGEvent keyboard Unicode event."
                )
            }
            chunk.withUnsafeBufferPointer { buf in
                down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
            }
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
            offset = end
        }
    }

    private func postKeyCode(
        _ keyCode: UInt16,
        modifiers: KeyMapping.ModifierFlags,
        source: CGEventSource?
    ) throws {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(keyCode), keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(keyCode), keyDown: false) else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.actionFailed,
                message: "Failed to construct CGEvent keyboard event."
            )
        }
        let flags = CGEventFlags(rawValue: modifiers.rawValue)
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        up.post(tap: .cghidEventTap)
    }
}
#endif
