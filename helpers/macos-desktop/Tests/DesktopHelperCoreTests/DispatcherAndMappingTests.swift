import DesktopHelperCore
import Foundation
import XCTest

final class DispatcherAndMappingTests: XCTestCase {
    func testKeyMappingChords() {
        let cmdS = KeyMapping.parseChord("Cmd+S")
        XCTAssertEqual(cmdS?.keyCode, 0x01)
        XCTAssertEqual(cmdS?.modifiers, [.command])

        let cmdShiftP = KeyMapping.parseChord("Command+Shift+P")
        XCTAssertEqual(cmdShiftP?.keyCode, 0x23)
        XCTAssertEqual(cmdShiftP?.modifiers, [.command, .shift])

        let ret = KeyMapping.parseChord("Return")
        XCTAssertEqual(ret?.keyCode, 0x24)
        XCTAssertEqual(ret?.modifiers, [])

        XCTAssertNil(KeyMapping.parseChord(""))
        XCTAssertNil(KeyMapping.parseChord("Cmd"))
        XCTAssertNil(KeyMapping.parseChord("Cmd+UnknownKey"))
    }

    func testPasswordFieldDetectionAndRedaction() {
        XCTAssertTrue(AccessibilityHelpers.isPasswordRole(role: "AXSecureTextField", subrole: nil))
        XCTAssertTrue(AccessibilityHelpers.isPasswordRole(role: "AXTextField", subrole: "AXSecureTextField"))
        XCTAssertFalse(AccessibilityHelpers.isPasswordRole(role: "AXTextField", subrole: nil))

        let patterns = AccessibilityHelpers.derivePatterns(
            actions: [],
            isValueSettable: true,
            isPassword: true,
            role: "AXSecureTextField",
            isExpandedSettable: false,
            isSelectedSettable: false,
            isFocusedSettable: true
        )
        XCTAssertFalse(patterns.contains("set_value"))
        XCTAssertTrue(patterns.contains("focus"))

        let node = DesktopUiNodeDto(
            ref: "u3",
            controlType: "Edit",
            name: "Password",
            enabled: true,
            isPassword: true,
            patterns: patterns,
            value: "secret-must-never-appear",
            depth: 1
        )
        XCTAssertNil(node.value)
    }

    func testToolCatalogMatchesCanonicalContract() {
        let catalog = McpToolDispatcher.buildToolCatalog()
        let names = catalog.compactMap { $0["name"] as? String }
        XCTAssertEqual(names, DesktopContract.allTools)
        XCTAssertEqual(names.count, 11)

        for entry in catalog {
            let name = entry["name"] as? String ?? ""
            let annotations = entry["annotations"] as? [String: Any]
            let readOnly = annotations?["readOnlyHint"] as? Bool
            let destructive = annotations?["destructiveHint"] as? Bool
            let schema = entry["inputSchema"] as? [String: Any]
            XCTAssertEqual(schema?["type"] as? String, "object", "Expected object inputSchema for \(name)")
            XCTAssertNotNil(schema?["properties"] as? [String: Any], "Expected properties for \(name)")
            if DesktopContract.readOnlyTools.contains(name) {
                XCTAssertEqual(readOnly, true, "Expected \(name) to be readOnly")
                XCTAssertEqual(destructive, false, "Expected \(name) destructiveHint=false")
            } else {
                XCTAssertEqual(readOnly, false, "Expected \(name) to be mutating")
                XCTAssertEqual(destructive, true, "Expected \(name) destructiveHint=true")
            }
        }
    }

    func testWindowIdRoundTrip() {
        let formatted = AccessibilityHelpers.formatWindowId(windowNumber: 421, pid: 8821)
        XCTAssertEqual(formatted, "cgw:421:8821")
        let parsed = AccessibilityHelpers.parseWindowId(formatted)
        XCTAssertEqual(parsed?.windowNumber, 421)
        XCTAssertEqual(parsed?.pid, 8821)
        XCTAssertNil(AccessibilityHelpers.parseWindowId("hwnd:0x1234"))
    }

    func testTruncateLabelCapsLongAndMultilineAppNames() {
        XCTAssertEqual(AccessibilityHelpers.truncateLabel("   "), "unknown")
        XCTAssertEqual(AccessibilityHelpers.truncateLabel("TextEdit\nExtra"), "TextEdit Extra")
        let longName = String(repeating: "A", count: 200)
        let truncated = AccessibilityHelpers.truncateLabel(longName)
        XCTAssertEqual(truncated.count, 121) // 120 chars + ellipsis
        XCTAssertTrue(truncated.hasSuffix("…"))
    }

    func testDispatcherReportsPermissionMissingHealthAndRedactsLogs() async {
        final class FakeState: SessionStateProviding, @unchecked Sendable {
            let snap: MacSessionSnapshot
            init(_ snap: MacSessionSnapshot) { self.snap = snap }
            func snapshot() -> MacSessionSnapshot { snap }
        }
        final class FakeCapture: ScreenCapturing, @unchecked Sendable {
            func capture(monitor: Int?, format: String?, quality: Int?, maxWidth: Int?, maxHeight: Int?) async throws -> DesktopScreenshotDto {
                throw DesktopHelperError(code: DesktopErrorCodes.permissionDenied, message: "missing")
            }
        }
        final class FakeWindows: WindowControlling, @unchecked Sendable {
            func listWindows(includeMinimized: Bool) throws -> [DesktopWindowDto] { [] }
            func focusWindow(windowId: String) throws -> DesktopWindowDto {
                throw DesktopHelperError(code: DesktopErrorCodes.windowNotFound, message: "gone")
            }
        }
        final class FakeInput: InputControlling, @unchecked Sendable {
            func click(x: Double, y: Double, button: String, clickCount: Int) throws -> DesktopPointerResult {
                DesktopPointerResult(ok: true, x: x, y: y, button: button, clickCount: clickCount)
            }
            func move(x: Double, y: Double) throws -> DesktopPointerResult {
                DesktopPointerResult(ok: true, x: x, y: y)
            }
            func scroll(x: Double?, y: Double?, deltaX: Double, deltaY: Double) throws -> DesktopPointerResult {
                DesktopPointerResult(ok: true, x: x, y: y)
            }
            func typeText(_ text: String, submit: Bool) throws -> DesktopTypeResult {
                throw DesktopHelperError(code: DesktopErrorCodes.passwordFieldRefused, message: "refused")
            }
            func pressKey(_ key: String) throws -> DesktopKeyResult {
                DesktopKeyResult(ok: true, key: key)
            }
        }
        final class FakeAX: AccessibilityControlling, @unchecked Sendable {
            func getTree(windowId: String?, maxDepth: Int?, maxNodes: Int?) throws -> DesktopUiTreeResult {
                DesktopUiTreeResult(windowId: "cgw:1:100", windowTitle: "TextEdit", nodeCount: 0, truncated: false, nodes: [])
            }
            func findElements(windowId: String?, name: String?, controlType: String?, automationId: String?, maxResults: Int?) throws -> DesktopUiFindResult {
                DesktopUiFindResult(windowId: "cgw:1:100", windowTitle: "TextEdit", matchCount: 0, truncated: false, matches: [])
            }
            func invokeElement(ref: String, action: String, value: String?) throws -> DesktopUiInvokeResult {
                DesktopUiInvokeResult(ok: true, ref: ref, action: action)
            }
            func isFocusedElementPassword() -> Bool { true }
        }

        var logged: [String] = []
        let dispatcher = McpToolDispatcher(
            sessionState: FakeState(MacSessionSnapshot(screenRecordingGranted: true, accessibilityGranted: false)),
            capture: FakeCapture(),
            windows: FakeWindows(),
            input: FakeInput(),
            accessibility: FakeAX(),
            logStderr: { logged.append($0) }
        )

        let healthLine = await dispatcher.handleLine(#"{"jsonrpc":"2.0","id":1,"method":"desktop/health","params":{}}"#)
        XCTAssertNotNil(healthLine)
        XCTAssertTrue(healthLine?.contains("permission_missing") == true)
        XCTAssertTrue(healthLine?.contains("System Settings > Privacy & Security > Accessibility") == true)

        let typeLine = await dispatcher.handleLine(#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"desktop_type","arguments":{"text":"SUPER_SECRET_PASSWORD"}}}"#)
        XCTAssertTrue(typeLine?.contains("password_field_refused") == true)
        XCTAssertFalse(typeLine?.contains("SUPER_SECRET_PASSWORD") == true)
        XCTAssertFalse(logged.joined(separator: "\n").contains("SUPER_SECRET_PASSWORD"))

        // JSON boolean `true` must never be accepted where a numeric coordinate is required.
        let boolCoordLine = await dispatcher.handleLine(#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"desktop_click","arguments":{"x":true,"y":100}}}"#)
        XCTAssertTrue(boolCoordLine?.contains("invalid_input") == true)
    }
}
