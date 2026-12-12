import Foundation
#if canImport(CoreFoundation)
import CoreFoundation
#endif

/// MCP JSON-RPC 2.0 dispatcher over stdio (NDJSON), mirroring
/// `helpers/windows-desktop/src/McpToolDispatcher.cs` and
/// `docs/desktop-helper-contract.md` (PA-278 / PA-279).
///
/// Privacy invariant: diagnostic messages written via `logStderr` NEVER include
/// screenshot bytes, typed text, UI element values, or raw tool arguments —
/// only method/tool names, ok/error flags, and typed error codes.
public final class McpToolDispatcher: @unchecked Sendable {
    private let sessionState: SessionStateProviding
    private let capture: ScreenCapturing
    private let windows: WindowControlling
    private let input: InputControlling
    private let accessibility: AccessibilityControlling
    private let logStderr: (String) -> Void
    private let encoder: JSONEncoder

    public init(
        sessionState: SessionStateProviding,
        capture: ScreenCapturing,
        windows: WindowControlling,
        input: InputControlling,
        accessibility: AccessibilityControlling,
        logStderr: @escaping (String) -> Void
    ) {
        self.sessionState = sessionState
        self.capture = capture
        self.windows = windows
        self.input = input
        self.accessibility = accessibility
        self.logStderr = logStderr
        self.encoder = JSONEncoder()
    }

    /// Handles one NDJSON line from stdin and returns a single-line JSON-RPC
    /// response, or `nil` for blank lines and JSON-RPC notifications.
    public func handleLine(_ line: String) async -> String? {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return nil }

        guard let data = trimmed.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: data, options: []),
              let root = parsed as? [String: Any] else {
            return serializeRpcError(id: NSNull(), code: -32700, message: "Parse error.")
        }

        let hasId = root.keys.contains("id")
        let idValue: Any = root["id"] ?? NSNull()

        guard let method = root["method"] as? String else {
            return hasId ? serializeRpcError(id: idValue, code: -32600, message: "Invalid Request: missing method.") : nil
        }

        // JSON-RPC notifications (no id) produce no response.
        if !hasId {
            return nil
        }

        let params = (root["params"] as? [String: Any]) ?? [:]

        switch method {
        case "initialize":
            return serializeRpcResult(id: idValue, result: handleInitialize())

        case "ping":
            return serializeRpcResult(id: idValue, result: [String: Any]())

        case "desktop/health":
            let health = StateClassifier.buildHealth(snapshot: sessionState.snapshot())
            return serializeRpcResult(id: idValue, result: encodeToJsonObject(health))

        case "tools/list":
            return serializeRpcResult(id: idValue, result: ["tools": Self.buildToolCatalog()])

        case "tools/call":
            let result = await handleToolCall(params: params)
            return serializeRpcResult(id: idValue, result: result)

        default:
            return serializeRpcError(id: idValue, code: -32601, message: "Method not found: \(method)")
        }
    }

    public static func buildToolCatalog() -> [[String: Any]] {
        [
            toolDef(
                name: "desktop_screenshot",
                description: "Capture monitor screenshot",
                readOnly: true,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "monitor": ["type": "integer"],
                        "format": ["type": "string", "enum": ["jpeg", "png"]],
                        "quality": ["type": "integer"],
                        "maxWidth": ["type": "integer"],
                        "maxHeight": ["type": "integer"],
                    ],
                ]
            ),
            toolDef(
                name: "desktop_list_windows",
                description: "List visible top-level windows",
                readOnly: true,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "includeMinimized": ["type": "boolean"],
                    ],
                ]
            ),
            toolDef(
                name: "desktop_ui_tree",
                description: "Inspect window Accessibility tree",
                readOnly: true,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "windowId": ["type": "string"],
                        "maxDepth": ["type": "integer"],
                        "maxNodes": ["type": "integer"],
                    ],
                ]
            ),
            toolDef(
                name: "desktop_ui_find",
                description: "Find Accessibility elements",
                readOnly: true,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "windowId": ["type": "string"],
                        "name": ["type": "string"],
                        "controlType": ["type": "string"],
                        "automationId": ["type": "string"],
                        "maxResults": ["type": "integer"],
                    ],
                ]
            ),
            toolDef(
                name: "desktop_click",
                description: "Click at display coordinates",
                readOnly: false,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "x": ["type": "number"],
                        "y": ["type": "number"],
                        "button": ["type": "string", "enum": ["left", "right", "middle"]],
                        "clickCount": ["type": "integer"],
                    ],
                    "required": ["x", "y"],
                ]
            ),
            toolDef(
                name: "desktop_move",
                description: "Move mouse pointer to display coordinates",
                readOnly: false,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "x": ["type": "number"],
                        "y": ["type": "number"],
                    ],
                    "required": ["x", "y"],
                ]
            ),
            toolDef(
                name: "desktop_scroll",
                description: "Scroll mouse wheel",
                readOnly: false,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "x": ["type": "number"],
                        "y": ["type": "number"],
                        "deltaX": ["type": "number"],
                        "deltaY": ["type": "number"],
                    ],
                ]
            ),
            toolDef(
                name: "desktop_type",
                description: "Type Unicode text into focused control",
                readOnly: false,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "text": ["type": "string"],
                        "submit": ["type": "boolean"],
                    ],
                    "required": ["text"],
                ]
            ),
            toolDef(
                name: "desktop_key",
                description: "Press a key or key chord",
                readOnly: false,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "key": ["type": "string"],
                    ],
                    "required": ["key"],
                ]
            ),
            toolDef(
                name: "desktop_ui_invoke",
                description: "Invoke an Accessibility pattern on a referenced element",
                readOnly: false,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "ref": ["type": "string"],
                        "action": ["type": "string", "enum": ["invoke", "set_value", "toggle", "expand", "collapse", "select", "focus"]],
                        "value": ["type": "string"],
                    ],
                    "required": ["ref"],
                ]
            ),
            toolDef(
                name: "desktop_focus_window",
                description: "Focus a window by id",
                readOnly: false,
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "windowId": ["type": "string"],
                    ],
                    "required": ["windowId"],
                ]
            ),
        ]
    }

    // MARK: - Dispatch

    private func handleInitialize() -> [String: Any] {
        [
            "protocolVersion": DesktopContract.mcpProtocolVersion,
            "capabilities": ["tools": [String: Any]()],
            "serverInfo": [
                "name": DesktopContract.serverName,
                "version": DesktopContract.serverVersion,
            ],
        ]
    }

    private func handleToolCall(params: [String: Any]) async -> [String: Any] {
        guard let toolName = params["name"] as? String, !toolName.isEmpty else {
            let err = DesktopErrorPayload(
                code: DesktopErrorCodes.invalidInput,
                message: "tools/call requires a string 'name'."
            )
            return formatToolError(err)
        }

        let args = (params["arguments"] as? [String: Any]) ?? [:]

        do {
            let result = try await dispatchTool(name: toolName, args: args)
            logStderr("[desktop-helper] tool=\(toolName) ok=true")
            return result
        } catch let err as DesktopHelperError {
            logStderr("[desktop-helper] tool=\(toolName) ok=false code=\(err.code)")
            return formatToolError(err.payload)
        } catch {
            logStderr("[desktop-helper] tool=\(toolName) ok=false code=\(DesktopErrorCodes.actionFailed)")
            return formatToolError(
                DesktopErrorPayload(
                    code: DesktopErrorCodes.actionFailed,
                    message: error.localizedDescription
                )
            )
        }
    }

    private func dispatchTool(name: String, args: [String: Any]) async throws -> [String: Any] {
        switch name {
        case "desktop_screenshot":
            let shot = try await capture.capture(
                monitor: optionalInt(args, "monitor"),
                format: optionalString(args, "format"),
                quality: optionalInt(args, "quality"),
                maxWidth: optionalInt(args, "maxWidth"),
                maxHeight: optionalInt(args, "maxHeight")
            )
            let meta: [String: Any] = [
                "width": shot.width,
                "height": shot.height,
                "monitorIndex": shot.monitorIndex,
                "monitorBounds": encodeToJsonObject(shot.monitorBounds),
                "scale": shot.scale,
                "bytes": shot.bytes,
                "mediaType": shot.mediaType,
                "dpiAware": shot.dpiAware,
            ]
            return [
                "content": [
                    ["type": "text", "text": serializeCompactJson(meta)],
                    ["type": "image", "data": shot.data, "mimeType": shot.mediaType],
                ],
                "structuredContent": encodeToJsonObject(shot),
            ]

        case "desktop_list_windows":
            let list = try windows.listWindows(includeMinimized: optionalBool(args, "includeMinimized") ?? false)
            let payload: [String: Any] = ["windows": list.map { encodeToJsonObject($0) }]
            return formatJsonToolSuccess(payload)

        case "desktop_focus_window":
            let windowId = try requiredString(args, "windowId")
            let win = try windows.focusWindow(windowId: windowId)
            return formatEncodableToolSuccess(win)

        case "desktop_ui_tree":
            let tree = try accessibility.getTree(
                windowId: optionalString(args, "windowId"),
                maxDepth: optionalInt(args, "maxDepth"),
                maxNodes: optionalInt(args, "maxNodes")
            )
            return formatEncodableToolSuccess(tree)

        case "desktop_ui_find":
            let found = try accessibility.findElements(
                windowId: optionalString(args, "windowId"),
                name: optionalString(args, "name"),
                controlType: optionalString(args, "controlType"),
                automationId: optionalString(args, "automationId"),
                maxResults: optionalInt(args, "maxResults")
            )
            return formatEncodableToolSuccess(found)

        case "desktop_ui_invoke":
            let ref = try requiredString(args, "ref")
            let action = optionalString(args, "action") ?? "invoke"
            let value = optionalString(args, "value")
            let res = try accessibility.invokeElement(ref: ref, action: action, value: value)
            return formatEncodableToolSuccess(res)

        case "desktop_click":
            let x = try requiredDouble(args, "x")
            let y = try requiredDouble(args, "y")
            let button = optionalString(args, "button") ?? "left"
            let clickCount = optionalInt(args, "clickCount") ?? 1
            let res = try input.click(x: x, y: y, button: button, clickCount: clickCount)
            return formatEncodableToolSuccess(res)

        case "desktop_move":
            let x = try requiredDouble(args, "x")
            let y = try requiredDouble(args, "y")
            let res = try input.move(x: x, y: y)
            return formatEncodableToolSuccess(res)

        case "desktop_scroll":
            let res = try input.scroll(
                x: optionalDouble(args, "x"),
                y: optionalDouble(args, "y"),
                deltaX: optionalDouble(args, "deltaX") ?? 0.0,
                deltaY: optionalDouble(args, "deltaY") ?? 0.0
            )
            return formatEncodableToolSuccess(res)

        case "desktop_type":
            let text = try requiredString(args, "text")
            let submit = optionalBool(args, "submit") ?? false
            let res = try input.typeText(text, submit: submit)
            return formatEncodableToolSuccess(res)

        case "desktop_key":
            let key = try requiredString(args, "key")
            let res = try input.pressKey(key)
            return formatEncodableToolSuccess(res)

        default:
            throw DesktopHelperError(
                code: DesktopErrorCodes.invalidInput,
                message: "Unknown desktop tool '\(name)'."
            )
        }
    }

    // MARK: - Formatting helpers

    private static func toolDef(
        name: String,
        description: String,
        readOnly: Bool,
        inputSchema: [String: Any]
    ) -> [String: Any] {
        [
            "name": name,
            "description": description,
            "inputSchema": inputSchema,
            "annotations": ["readOnlyHint": readOnly, "destructiveHint": !readOnly],
        ]
    }

    private func formatEncodableToolSuccess<T: Encodable>(_ value: T) -> [String: Any] {
        let obj = encodeToJsonObject(value)
        return formatJsonToolSuccess(obj)
    }

    private func formatJsonToolSuccess(_ obj: Any) -> [String: Any] {
        [
            "content": [
                ["type": "text", "text": serializeCompactJson(obj)],
            ],
            "structuredContent": obj,
        ]
    }

    private func formatToolError(_ err: DesktopErrorPayload) -> [String: Any] {
        let obj = encodeToJsonObject(err)
        return [
            "isError": true,
            "content": [
                ["type": "text", "text": serializeCompactJson(obj)],
            ],
            "structuredContent": obj,
        ]
    }

    private func serializeRpcResult(id: Any, result: Any) -> String {
        serializeCompactJson([
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        ])
    }

    private func serializeRpcError(id: Any, code: Int, message: String) -> String {
        serializeCompactJson([
            "jsonrpc": "2.0",
            "id": id,
            "error": [
                "code": code,
                "message": message,
            ],
        ])
    }

    private func encodeToJsonObject<T: Encodable>(_ value: T) -> Any {
        guard let data = try? encoder.encode(value),
              let obj = try? JSONSerialization.jsonObject(with: data, options: []) else {
            return [String: Any]()
        }
        return obj
    }

    private func serializeCompactJson(_ object: Any) -> String {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: []),
              let str = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return str
    }

    // MARK: - Argument extractors

    private func requiredString(_ args: [String: Any], _ key: String) throws -> String {
        guard let val = optionalString(args, key), !val.isEmpty else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.invalidInput,
                message: "Missing required string parameter '\(key)'."
            )
        }
        return val
    }

    private func optionalString(_ args: [String: Any], _ key: String) -> String? {
        args[key] as? String
    }

    private func isJsonBoolean(_ raw: Any) -> Bool {
        #if canImport(CoreFoundation)
        if let n = raw as? NSNumber {
            return CFGetTypeID(n) == CFBooleanGetTypeID()
        }
        #endif
        return raw is Bool
    }

    private func optionalInt(_ args: [String: Any], _ key: String) -> Int? {
        guard let raw = args[key], !isJsonBoolean(raw) else { return nil }
        if let i = raw as? Int { return i }
        if let n = raw as? NSNumber {
            return n.intValue
        }
        return nil
    }

    private func requiredDouble(_ args: [String: Any], _ key: String) throws -> Double {
        guard let val = optionalDouble(args, key), val.isFinite else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.invalidInput,
                message: "Missing required numeric parameter '\(key)'."
            )
        }
        return val
    }

    private func optionalDouble(_ args: [String: Any], _ key: String) -> Double? {
        guard let raw = args[key], !isJsonBoolean(raw) else { return nil }
        if let d = raw as? Double { return d }
        if let i = raw as? Int { return Double(i) }
        if let n = raw as? NSNumber {
            return n.doubleValue
        }
        return nil
    }

    private func optionalBool(_ args: [String: Any], _ key: String) -> Bool? {
        guard let raw = args[key], isJsonBoolean(raw) else { return nil }
        if let n = raw as? NSNumber {
            return n.boolValue
        }
        return raw as? Bool
    }
}
