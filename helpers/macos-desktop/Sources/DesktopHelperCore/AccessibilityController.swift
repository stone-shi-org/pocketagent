import Foundation

#if os(macOS)
import AppKit
import ApplicationServices
import CoreGraphics
#endif

public struct DesktopUiTreeResult: Codable, Equatable, Sendable {
    public let windowId: String
    public let windowTitle: String
    public let nodeCount: Int
    public let truncated: Bool
    public let nodes: [DesktopUiNodeDto]

    public init(windowId: String, windowTitle: String, nodeCount: Int, truncated: Bool, nodes: [DesktopUiNodeDto]) {
        self.windowId = windowId
        self.windowTitle = windowTitle
        self.nodeCount = nodeCount
        self.truncated = truncated
        self.nodes = nodes
    }
}

public struct DesktopUiFindResult: Codable, Equatable, Sendable {
    public let windowId: String
    public let windowTitle: String
    public let matchCount: Int
    public let truncated: Bool
    public let matches: [DesktopUiNodeDto]

    public init(windowId: String, windowTitle: String, matchCount: Int, truncated: Bool, matches: [DesktopUiNodeDto]) {
        self.windowId = windowId
        self.windowTitle = windowTitle
        self.matchCount = matchCount
        self.truncated = truncated
        self.matches = matches
    }
}

public struct DesktopUiInvokeResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let ref: String
    public let action: String
    public let charsSet: Int?

    public init(ok: Bool, ref: String, action: String, charsSet: Int? = nil) {
        self.ok = ok
        self.ref = ref
        self.action = action
        self.charsSet = charsSet
    }
}

/// Protocol abstracting Accessibility tree / find / invoke for unit testing.
public protocol AccessibilityControlling: Sendable {
    func getTree(windowId: String?, maxDepth: Int?, maxNodes: Int?) throws -> DesktopUiTreeResult
    func findElements(
        windowId: String?,
        name: String?,
        controlType: String?,
        automationId: String?,
        maxResults: Int?
    ) throws -> DesktopUiFindResult
    func invokeElement(ref: String, action: String, value: String?) throws -> DesktopUiInvokeResult
    func isFocusedElementPassword() -> Bool
}

#if os(macOS)
/// macOS Accessibility (`AXUIElement`) controller implementing `desktop_ui_tree`,
/// `desktop_ui_find`, `desktop_ui_invoke`, and focused password-field detection (PA-279).
///
/// Security & privacy invariants:
/// - Password fields (`AXSecureTextField`) are ALWAYS detected, their `AXValue`
///   is NEVER read or returned (`isPassword: true`, `value: null`), `set_value`
///   is omitted from `patterns`, and `set_value` is refused with `password_field_refused`.
/// - Never requests or modifies TCC permissions; relies exclusively on
///   `sessionState.requireReady(for: .accessibility)`.
public final class AccessibilityController: AccessibilityControlling, @unchecked Sendable {
    private let sessionState: SessionStateProviding
    private let windows: WindowController
    private let lock = NSLock()
    private var refs: [String: AXUIElement] = [:]
    private var nextRefIndex = 1

    public init(sessionState: SessionStateProviding, windows: WindowController) {
        self.sessionState = sessionState
        self.windows = windows
    }

    public func isFocusedElementPassword() -> Bool {
        let systemWide = AXUIElementCreateSystemWide()
        var focusedRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(systemWide, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
              let focused = Self.asAXUIElement(focusedRef) else {
            return false
        }
        let role = Self.readString(focused, attribute: kAXRoleAttribute)
        let subrole = Self.readString(focused, attribute: kAXSubroleAttribute)
        return AccessibilityHelpers.isPasswordRole(role: role, subrole: subrole)
    }

    public func getTree(windowId: String?, maxDepth: Int?, maxNodes: Int?) throws -> DesktopUiTreeResult {
        try sessionState.requireReady(for: .accessibility)

        let depthLimit = CoordinateMath.clampInt(
            maxDepth ?? DesktopContract.defaultMaxTreeDepth,
            min: 1,
            max: DesktopContract.maxTreeDepth
        )
        let nodeLimit = CoordinateMath.clampInt(
            maxNodes ?? DesktopContract.defaultMaxTreeNodes,
            min: 1,
            max: DesktopContract.maxTreeNodes
        )

        let target = try resolveWindowElement(windowId: windowId)

        lock.lock()
        refs.removeAll(keepingCapacity: true)
        nextRefIndex = 1
        lock.unlock()

        var nodes: [DesktopUiNodeDto] = []
        var truncated = false
        var queue: [(element: AXUIElement, depth: Int)] = [(target.element, 0)]
        var cursor = 0

        while cursor < queue.count {
            let current = queue[cursor]
            cursor += 1

            if nodes.count >= nodeLimit {
                truncated = true
                break
            }

            let ref = registerRef(current.element)
            let node = buildNodeDto(element: current.element, ref: ref, depth: current.depth)
            nodes.append(node)

            if current.depth < depthLimit {
                let children = Self.readChildren(of: current.element)
                for child in children {
                    queue.append((child, current.depth + 1))
                }
            }
        }

        return DesktopUiTreeResult(
            windowId: target.windowId,
            windowTitle: target.windowTitle,
            nodeCount: nodes.count,
            truncated: truncated,
            nodes: nodes
        )
    }

    public func findElements(
        windowId: String?,
        name: String?,
        controlType: String?,
        automationId: String?,
        maxResults: Int?
    ) throws -> DesktopUiFindResult {
        try sessionState.requireReady(for: .accessibility)

        let limit = CoordinateMath.clampInt(maxResults ?? 50, min: 1, max: 200)
        let target = try resolveWindowElement(windowId: windowId)

        let nameNeedle = name?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let hasName = (nameNeedle?.isEmpty == false)
        let typeNeedle = controlType?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasType = (typeNeedle?.isEmpty == false)
        let autoIdNeedle = automationId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasAutoId = (autoIdNeedle?.isEmpty == false)

        lock.lock()
        refs.removeAll(keepingCapacity: true)
        nextRefIndex = 1
        lock.unlock()

        var matches: [DesktopUiNodeDto] = []
        var truncated = false
        var queue: [(element: AXUIElement, depth: Int)] = [(target.element, 0)]
        var cursor = 0
        var visited = 0
        let maxVisit = 2500

        while cursor < queue.count {
            let current = queue[cursor]
            cursor += 1
            visited += 1
            if visited > maxVisit {
                truncated = true
                break
            }

            let role = Self.readString(current.element, attribute: kAXRoleAttribute)
            let subrole = Self.readString(current.element, attribute: kAXSubroleAttribute)
            let normalizedType = AccessibilityHelpers.normalizeControlType(role: role, subrole: subrole)
            let displayName = Self.readDisplayName(of: current.element)
            let identifier = Self.readString(current.element, attribute: kAXIdentifierAttribute)

            var isMatch = true
            if hasName, let needle = nameNeedle {
                isMatch = isMatch && displayName.lowercased().contains(needle)
            }
            if hasType, let filter = typeNeedle {
                isMatch = isMatch && AccessibilityHelpers.matchesControlType(
                    normalizedControlType: normalizedType,
                    rawRole: role,
                    filter: filter
                )
            }
            if hasAutoId, let wantedId = autoIdNeedle {
                isMatch = isMatch && (identifier == wantedId)
            }

            if isMatch {
                if matches.count >= limit {
                    truncated = true
                    break
                }
                let ref = registerRef(current.element)
                matches.append(buildNodeDto(element: current.element, ref: ref, depth: current.depth))
            }

            if current.depth < DesktopContract.maxTreeDepth {
                for child in Self.readChildren(of: current.element) {
                    queue.append((child, current.depth + 1))
                }
            }
        }

        return DesktopUiFindResult(
            windowId: target.windowId,
            windowTitle: target.windowTitle,
            matchCount: matches.count,
            truncated: truncated,
            matches: matches
        )
    }

    public func invokeElement(ref: String, action: String, value: String?) throws -> DesktopUiInvokeResult {
        try sessionState.requireReady(for: .accessibility)

        lock.lock()
        let element = refs[ref]
        lock.unlock()

        guard let element else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.elementNotFound,
                message: "Element ref '\(ref)' was not found.",
                hint: "Re-run desktop_ui_tree or desktop_ui_find to obtain fresh element refs."
            )
        }

        // Verify the element is still valid in the Accessibility hierarchy.
        var roleRef: CFTypeRef?
        let roleErr = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleRef)
        if roleErr == .invalidUIElement || roleErr == .cannotComplete {
            throw DesktopHelperError(
                code: DesktopErrorCodes.elementNotFound,
                message: "Element ref '\(ref)' no longer exists.",
                hint: "Re-run desktop_ui_tree or desktop_ui_find to refresh."
            )
        }
        let role = roleRef as? String
        let subrole = Self.readString(element, attribute: kAXSubroleAttribute)
        let isPassword = AccessibilityHelpers.isPasswordRole(role: role, subrole: subrole)

        let normalizedAction = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        switch normalizedAction {
        case "invoke":
            let actions = Self.readActionNames(of: element)
            let candidate = ["AXPress", "AXConfirm", "AXOpen"].first(where: { actions.contains($0) })
            guard let axAction = candidate else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.patternUnsupported,
                    message: "Element '\(ref)' does not support invoke (no AXPress/AXConfirm/AXOpen action).",
                    hint: "Inspect 'patterns' on the element or fall back to desktop_click."
                )
            }
            try performAction(element, action: axAction, ref: ref)
            return DesktopUiInvokeResult(ok: true, ref: ref, action: "invoke")

        case "set_value":
            if isPassword {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.passwordFieldRefused,
                    message: "Refusing to set value on a password field (AXSecureTextField). Ask a person at the machine to enter credentials directly."
                )
            }
            guard let textValue = value else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.invalidInput,
                    message: "desktop_ui_invoke with action 'set_value' requires a string 'value'."
                )
            }
            if textValue.count > DesktopContract.maxTypeChars {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.invalidInput,
                    message: "Value exceeds maximum length of \(DesktopContract.maxTypeChars) characters."
                )
            }
            guard Self.isAttributeSettable(element, attribute: kAXValueAttribute) else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.patternUnsupported,
                    message: "Element '\(ref)' does not support set_value (AXValue is not settable).",
                    hint: "Focus the element and use desktop_type, or inspect 'patterns'."
                )
            }
            let err = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, textValue as CFTypeRef)
            guard err == .success else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.actionFailed,
                    message: "AXUIElementSetAttributeValue(AXValue) failed with AXError \(err.rawValue)."
                )
            }
            return DesktopUiInvokeResult(ok: true, ref: ref, action: "set_value", charsSet: textValue.count)

        case "toggle":
            let actions = Self.readActionNames(of: element)
            guard actions.contains("AXPress") else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.patternUnsupported,
                    message: "Element '\(ref)' does not support toggle."
                )
            }
            try performAction(element, action: "AXPress", ref: ref)
            return DesktopUiInvokeResult(ok: true, ref: ref, action: "toggle")

        case "expand":
            if Self.isAttributeSettable(element, attribute: kAXExpandedAttribute) {
                let err = AXUIElementSetAttributeValue(element, kAXExpandedAttribute as CFString, kCFBooleanTrue)
                guard err == .success else {
                    throw DesktopHelperError(
                        code: DesktopErrorCodes.actionFailed,
                        message: "Failed to expand element '\(ref)' (AXError \(err.rawValue))."
                    )
                }
                return DesktopUiInvokeResult(ok: true, ref: ref, action: "expand")
            }
            let actions = Self.readActionNames(of: element)
            if actions.contains("AXShowMenu") {
                try performAction(element, action: "AXShowMenu", ref: ref)
                return DesktopUiInvokeResult(ok: true, ref: ref, action: "expand")
            }
            throw DesktopHelperError(
                code: DesktopErrorCodes.patternUnsupported,
                message: "Element '\(ref)' does not support expand."
            )

        case "collapse":
            guard Self.isAttributeSettable(element, attribute: kAXExpandedAttribute) else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.patternUnsupported,
                    message: "Element '\(ref)' does not support collapse."
                )
            }
            let err = AXUIElementSetAttributeValue(element, kAXExpandedAttribute as CFString, kCFBooleanFalse)
            guard err == .success else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.actionFailed,
                    message: "Failed to collapse element '\(ref)' (AXError \(err.rawValue))."
                )
            }
            return DesktopUiInvokeResult(ok: true, ref: ref, action: "collapse")

        case "select":
            let actions = Self.readActionNames(of: element)
            if actions.contains("AXPick") {
                try performAction(element, action: "AXPick", ref: ref)
                return DesktopUiInvokeResult(ok: true, ref: ref, action: "select")
            }
            if Self.isAttributeSettable(element, attribute: kAXSelectedAttribute) {
                let err = AXUIElementSetAttributeValue(element, kAXSelectedAttribute as CFString, kCFBooleanTrue)
                guard err == .success else {
                    throw DesktopHelperError(
                        code: DesktopErrorCodes.actionFailed,
                        message: "Failed to select element '\(ref)' (AXError \(err.rawValue))."
                    )
                }
                return DesktopUiInvokeResult(ok: true, ref: ref, action: "select")
            }
            throw DesktopHelperError(
                code: DesktopErrorCodes.patternUnsupported,
                message: "Element '\(ref)' does not support select."
            )

        case "focus":
            guard Self.isAttributeSettable(element, attribute: kAXFocusedAttribute) else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.patternUnsupported,
                    message: "Element '\(ref)' does not support focus (AXFocused is not settable)."
                )
            }
            let err = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            guard err == .success else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.actionFailed,
                    message: "Failed to focus element '\(ref)' (AXError \(err.rawValue))."
                )
            }
            return DesktopUiInvokeResult(ok: true, ref: ref, action: "focus")

        default:
            throw DesktopHelperError(
                code: DesktopErrorCodes.invalidInput,
                message: "Unsupported desktop_ui_invoke action '\(action)'."
            )
        }
    }

    // MARK: - Private AX helpers

    private func registerRef(_ element: AXUIElement) -> String {
        lock.lock()
        let key = "u\(nextRefIndex)"
        nextRefIndex += 1
        refs[key] = element
        lock.unlock()
        return key
    }

    private func resolveWindowElement(
        windowId: String?
    ) throws -> (element: AXUIElement, windowId: String, windowTitle: String) {
        if let windowId, !windowId.isEmpty {
            guard let parsed = AccessibilityHelpers.parseWindowId(windowId),
                  let win = windows.findWindow(windowId: windowId) else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.windowNotFound,
                    message: "Window '\(windowId)' no longer exists.",
                    hint: "Re-run desktop_list_windows to refresh window ids."
                )
            }
            guard let axWin = WindowController.findAXWindow(
                pid: parsed.pid,
                expectedTitle: win.title,
                expectedBounds: win.bounds
            ) else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.windowNotFound,
                    message: "No accessible window was found for '\(windowId)'."
                )
            }
            let title = Self.readString(axWin, attribute: kAXTitleAttribute) ?? win.title
            return (axWin, win.id, title)
        }

        // Default to the currently focused application via Accessibility
        // (`kAXFocusedApplicationAttribute`), which queries WindowServer
        // synchronously without depending on main-RunLoop NSWorkspace notifications.
        // Falls back to `NSWorkspace.shared.frontmostApplication` only if AX fails.
        let (appElement, pid, fallbackAppName) = try Self.resolveFocusedApplication()

        var winRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &winRef) != .success || winRef == nil {
            _ = AXUIElementCopyAttributeValue(appElement, kAXMainWindowAttribute as CFString, &winRef)
        }

        let axWin: AXUIElement
        if let resolved = Self.asAXUIElement(winRef) {
            axWin = resolved
        } else {
            var windowsRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef) == .success,
                  let axWindows = windowsRef as? [AXUIElement],
                  let first = axWindows.first else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.windowNotFound,
                    message: "No accessible window is open for foreground app '\(AccessibilityHelpers.truncateLabel(fallbackAppName))'."
                )
            }
            axWin = first
        }

        let title = Self.readString(axWin, attribute: kAXTitleAttribute) ?? fallbackAppName
        let visible = (try? windows.listWindows(includeMinimized: false)) ?? []
        let matchedId = visible.first(where: { $0.pid == Int(pid) && ($0.focused || $0.title == title) })?.id
            ?? AccessibilityHelpers.formatWindowId(windowNumber: 0, pid: pid)
        return (axWin, matchedId, title)
    }

    /// Returns the PID of the currently focused macOS application using
    /// `kAXFocusedApplicationAttribute` (synchronous IPC to WindowServer, immune
    /// to main-RunLoop staleness), falling back to `NSWorkspace.shared.frontmostApplication`
    /// only when Accessibility is unavailable.
    internal static func focusedApplicationPid() -> pid_t? {
        let systemWide = AXUIElementCreateSystemWide()
        var appRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(
            systemWide,
            kAXFocusedApplicationAttribute as CFString,
            &appRef
        ) == .success,
           let appElement = asAXUIElement(appRef) {
            var pid: pid_t = 0
            if AXUIElementGetPid(appElement, &pid) == .success, pid > 0 {
                return pid
            }
        }
        return NSWorkspace.shared.frontmostApplication?.processIdentifier
    }

    private static func resolveFocusedApplication() throws -> (element: AXUIElement, pid: pid_t, name: String) {
        let systemWide = AXUIElementCreateSystemWide()
        var appRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(
            systemWide,
            kAXFocusedApplicationAttribute as CFString,
            &appRef
        ) == .success,
           let appElement = asAXUIElement(appRef) {
            var pid: pid_t = 0
            if AXUIElementGetPid(appElement, &pid) == .success, pid > 0 {
                let name = readString(appElement, attribute: kAXTitleAttribute)
                    ?? NSRunningApplication(processIdentifier: pid)?.localizedName
                    ?? "unknown"
                return (appElement, pid, name)
            }
        }

        guard let frontApp = NSWorkspace.shared.frontmostApplication else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.windowNotFound,
                message: "No foreground macOS application window is currently active."
            )
        }
        let pid = frontApp.processIdentifier
        return (AXUIElementCreateApplication(pid), pid, frontApp.localizedName ?? "unknown")
    }

    private func buildNodeDto(element: AXUIElement, ref: String, depth: Int) -> DesktopUiNodeDto {
        let role = Self.readString(element, attribute: kAXRoleAttribute)
        let subrole = Self.readString(element, attribute: kAXSubroleAttribute)
        let isPassword = AccessibilityHelpers.isPasswordRole(role: role, subrole: subrole)
        let controlType = AccessibilityHelpers.normalizeControlType(role: role, subrole: subrole)
        let name = Self.readDisplayName(of: element)
        let identifier = Self.readString(element, attribute: kAXIdentifierAttribute)
        let enabled = Self.readBool(element, attribute: kAXEnabledAttribute) ?? true
        let bounds = Self.readBounds(of: element)
        let actions = Self.readActionNames(of: element)

        let valueSettable = Self.isAttributeSettable(element, attribute: kAXValueAttribute)
        let expandedSettable = Self.isAttributeSettable(element, attribute: kAXExpandedAttribute)
        let selectedSettable = Self.isAttributeSettable(element, attribute: kAXSelectedAttribute)
        let focusedSettable = Self.isAttributeSettable(element, attribute: kAXFocusedAttribute)

        let patterns = AccessibilityHelpers.derivePatterns(
            actions: actions,
            isValueSettable: valueSettable,
            isPassword: isPassword,
            role: role,
            isExpandedSettable: expandedSettable,
            isSelectedSettable: selectedSettable,
            isFocusedSettable: focusedSettable
        )

        // Privacy invariant: NEVER read AXValue from a password field.
        let value: String?
        if isPassword {
            value = nil
        } else {
            value = AccessibilityHelpers.truncateValue(Self.readScalarValue(of: element))
        }

        return DesktopUiNodeDto(
            ref: ref,
            controlType: controlType,
            name: name,
            automationId: (identifier?.isEmpty == false) ? identifier : nil,
            bounds: bounds,
            enabled: enabled,
            isPassword: isPassword ? true : nil,
            patterns: patterns,
            value: value,
            depth: depth
        )
    }

    private func performAction(_ element: AXUIElement, action: String, ref: String) throws {
        let err = AXUIElementPerformAction(element, action as CFString)
        guard err == .success else {
            if err == .invalidUIElement {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.elementNotFound,
                    message: "Element ref '\(ref)' no longer exists."
                )
            }
            if err == .actionUnsupported {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.patternUnsupported,
                    message: "Element '\(ref)' rejected action '\(action)'."
                )
            }
            throw DesktopHelperError(
                code: DesktopErrorCodes.actionFailed,
                message: "AXUIElementPerformAction('\(action)') failed with AXError \(err.rawValue)."
            )
        }
    }

    internal static func readBounds(of element: AXUIElement) -> DesktopBounds? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let posVal = asAXValue(posRef),
              let sizeVal = asAXValue(sizeRef) else {
            return nil
        }
        var point = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(posVal, .cgPoint, &point),
              AXValueGetValue(sizeVal, .cgSize, &size) else {
            return nil
        }
        return DesktopBounds(
            x: Int(point.x.rounded()),
            y: Int(point.y.rounded()),
            width: max(0, Int(size.width.rounded())),
            height: max(0, Int(size.height.rounded()))
        )
    }

    private static func readDisplayName(of element: AXUIElement) -> String {
        if let title = readString(element, attribute: kAXTitleAttribute), !title.isEmpty {
            return title
        }
        if let desc = readString(element, attribute: kAXDescriptionAttribute), !desc.isEmpty {
            return desc
        }
        if let help = readString(element, attribute: kAXHelpAttribute), !help.isEmpty {
            return help
        }
        return ""
    }

    private static func readScalarValue(of element: AXUIElement) -> String? {
        var valRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &valRef) == .success,
              let val = valRef else {
            return nil
        }
        if let s = val as? String { return s }
        if let n = val as? NSNumber { return n.stringValue }
        return nil
    }

    private static func readString(_ element: AXUIElement, attribute: String) -> String? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &ref) == .success else {
            return nil
        }
        return ref as? String
    }

    private static func readBool(_ element: AXUIElement, attribute: String) -> Bool? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &ref) == .success else {
            return nil
        }
        if let b = ref as? Bool { return b }
        if let n = ref as? NSNumber { return n.boolValue }
        return nil
    }

    private static func readChildren(of element: AXUIElement) -> [AXUIElement] {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &ref) == .success,
              let arr = ref as? [AXUIElement] else {
            return []
        }
        return arr
    }

    private static func readActionNames(of element: AXUIElement) -> [String] {
        var ref: CFArray?
        guard AXUIElementCopyActionNames(element, &ref) == .success,
              let arr = ref as? [String] else {
            return []
        }
        return arr
    }

    private static func isAttributeSettable(_ element: AXUIElement, attribute: String) -> Bool {
        var settable: DarwinBoolean = false
        guard AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success else {
            return false
        }
        return settable.boolValue
    }

    private static func asAXUIElement(_ ref: CFTypeRef?) -> AXUIElement? {
        guard let ref, CFGetTypeID(ref) == AXUIElementGetTypeID() else {
            return nil
        }
        return unsafeBitCast(ref, to: AXUIElement.self)
    }

    private static func asAXValue(_ ref: CFTypeRef?) -> AXValue? {
        guard let ref, CFGetTypeID(ref) == AXValueGetTypeID() else {
            return nil
        }
        return unsafeBitCast(ref, to: AXValue.self)
    }
}
#endif
