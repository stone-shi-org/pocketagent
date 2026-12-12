import Foundation

/// Pure Accessibility role/subrole normalization, password-field detection,
/// and UI pattern derivation helpers shared between `AccessibilityController`
/// and unit tests.
public enum AccessibilityHelpers {
    /// Returns `true` whenever an Accessibility element represents a secure /
    /// password entry field (`AXSecureTextField`). Password values are never
    /// read or returned and typing / `set_value` is always refused with
    /// `password_field_refused`.
    public static func isPasswordRole(role: String?, subrole: String?) -> Bool {
        if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
            return true
        }
        return false
    }

    /// Normalizes a macOS `AXRole` (and optional `AXSubrole`) to the shared
    /// cross-platform `controlType` vocabulary used by `desktop_ui_tree` and
    /// `desktop_ui_find`.
    public static func normalizeControlType(role: String?, subrole: String?) -> String {
        if isPasswordRole(role: role, subrole: subrole) {
            return "Edit"
        }
        guard let role, !role.isEmpty else {
            return "Custom"
        }
        switch role {
        case "AXButton": return "Button"
        case "AXTextField", "AXSearchField": return "Edit"
        case "AXTextArea", "AXWebArea": return "Document"
        case "AXCheckBox": return "CheckBox"
        case "AXRadioButton": return "RadioButton"
        case "AXPopUpButton", "AXComboBox": return "ComboBox"
        case "AXMenuItem": return "MenuItem"
        case "AXMenuBar": return "MenuBar"
        case "AXMenu": return "Menu"
        case "AXStaticText": return "Text"
        case "AXLink": return "Hyperlink"
        case "AXList": return "List"
        case "AXTable", "AXOutline": return "Table"
        case "AXRow": return "DataItem"
        case "AXCell": return "Custom"
        case "AXWindow": return "Window"
        case "AXTabGroup": return "Tab"
        case "AXSlider": return "Slider"
        case "AXScrollArea": return "Pane"
        case "AXToolbar": return "ToolBar"
        case "AXGroup", "AXSplitGroup": return "Group"
        case "AXImage": return "Image"
        case "AXSheet", "AXDialog": return "Window"
        default:
            if role.hasPrefix("AX"), role.count > 2 {
                return String(role.dropFirst(2))
            }
            return role
        }
    }

    /// Case-insensitive filter check matching either normalized `controlType`
    /// (e.g. `"Button"`, `"Edit"`, `"Document"`) or raw macOS AX role
    /// (e.g. `"AXButton"`, `"AXTextField"`, `"AXTextArea"`).
    public static func matchesControlType(
        normalizedControlType: String,
        rawRole: String?,
        filter: String
    ) -> Bool {
        let needle = filter.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if needle.isEmpty { return true }
        if normalizedControlType.lowercased() == needle { return true }
        if let rawRole, rawRole.lowercased() == needle { return true }
        if let rawRole, rawRole.hasPrefix("AX"), String(rawRole.dropFirst(2)).lowercased() == needle {
            return true
        }
        return false
    }

    /// Derives the contract's `DESKTOP_UI_INVOKE_ACTIONS` list from an element's
    /// supported AX actions and attribute settability.
    /// Never advertises `set_value` on password fields.
    public static func derivePatterns(
        actions: [String],
        isValueSettable: Bool,
        isPassword: Bool,
        role: String?,
        isExpandedSettable: Bool,
        isSelectedSettable: Bool,
        isFocusedSettable: Bool
    ) -> [String] {
        var patterns: [String] = []
        let actionSet = Set(actions)

        if actionSet.contains("AXPress") || actionSet.contains("AXConfirm") || actionSet.contains("AXOpen") {
            patterns.append("invoke")
        }
        if isValueSettable && !isPassword {
            patterns.append("set_value")
        }
        if (role == "AXCheckBox" || role == "AXSwitch" || role == "AXDisclosureTriangle"),
           actionSet.contains("AXPress") {
            patterns.append("toggle")
        }
        if isExpandedSettable || actionSet.contains("AXShowMenu") {
            patterns.append("expand")
            if isExpandedSettable {
                patterns.append("collapse")
            }
        }
        if actionSet.contains("AXPick") || isSelectedSettable {
            patterns.append("select")
        }
        if isFocusedSettable {
            patterns.append("focus")
        }
        return patterns
    }

    /// Formats a stable opaque macOS window identifier (`cgw:<windowId>:<pid>`).
    public static func formatWindowId(windowNumber: UInt32, pid: Int32) -> String {
        "cgw:\(windowNumber):\(pid)"
    }

    /// Parses a `"cgw:<windowId>:<pid>"` identifier.
    public static func parseWindowId(_ windowId: String) -> (windowNumber: UInt32, pid: Int32)? {
        let parts = windowId.split(separator: ":")
        guard parts.count == 3,
              parts[0] == "cgw",
              let num = UInt32(parts[1]),
              let pid = Int32(parts[2]),
              pid > 0 else {
            return nil
        }
        return (num, pid)
    }

    /// Truncates UI element values so huge document buffers never blow up tool responses.
    public static func truncateValue(_ value: String?, maxLength: Int = 512) -> String? {
        guard let value else { return nil }
        if value.count <= maxLength { return value }
        return String(value.prefix(maxLength)) + "…"
    }

    /// Truncates untrusted app/window labels interpolated into error messages
    /// to at most `maxLength` characters (default 120, matching Windows helper
    /// `CreateTargetElevatedError` in PA-278).
    public static func truncateLabel(_ label: String, maxLength: Int = 120) -> String {
        let cleaned = label
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty { return "unknown" }
        if cleaned.count <= maxLength { return cleaned }
        return String(cleaned.prefix(maxLength)) + "…"
    }
}
