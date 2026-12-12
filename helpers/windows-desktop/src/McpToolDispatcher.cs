using System;
using System.Collections.Generic;
using System.Text.Json;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// MCP JSON-RPC 2.0 dispatcher over stdio (PA-278).
///
/// Privacy invariant: diagnostic messages written via logStderr NEVER include
/// screenshot bytes, typed text, UI element values, or raw tool arguments —
/// only method/tool names, ok/error flags, and typed error codes.
/// </summary>
public sealed class McpToolDispatcher
{
    private readonly DesktopStateChecker _state;
    private readonly ScreenCapture _capture;
    private readonly WindowController _windows;
    private readonly InputController _input;
    private readonly UiAutomationController _uia;
    private readonly Action<string> _logStderr;

    public McpToolDispatcher(
        DesktopStateChecker state,
        ScreenCapture capture,
        WindowController windows,
        InputController input,
        UiAutomationController uia,
        Action<string> logStderr)
    {
        _state = state;
        _capture = capture;
        _windows = windows;
        _input = input;
        _uia = uia;
        _logStderr = logStderr;
    }

    public string? HandleLine(string line)
    {
        if (string.IsNullOrWhiteSpace(line)) return null;

        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(line);
        }
        catch
        {
            return SerializeError(null, -32700, "Parse error.");
        }

        using (doc)
        {
            JsonElement root = doc.RootElement;
            bool hasId = root.TryGetProperty("id", out JsonElement idElem);
            object? idValue = hasId ? ExtractId(idElem) : null;

            if (!root.TryGetProperty("method", out JsonElement methodElem) || methodElem.ValueKind != JsonValueKind.String)
            {
                return hasId ? SerializeError(idValue, -32600, "Invalid Request: missing method.") : null;
            }

            string method = methodElem.GetString()!;
            root.TryGetProperty("params", out JsonElement paramsElem);

            // Notifications (no id) produce no response.
            if (!hasId)
            {
                return null;
            }

            try
            {
                object result = method switch
                {
                    "initialize" => HandleInitialize(),
                    "ping" => new { },
                    "desktop/health" => _state.GetHealth(),
                    "tools/list" => new { tools = BuildToolCatalog() },
                    "tools/call" => HandleToolCall(paramsElem),
                    _ => throw new JsonRpcMethodNotFoundException(method),
                };
                return SerializeResult(idValue, result);
            }
            catch (JsonRpcMethodNotFoundException ex)
            {
                return SerializeError(idValue, -32601, $"Method not found: {ex.Method}");
            }
            catch (DesktopHelperException ex)
            {
                _logStderr($"[desktop-helper] method={method} ok=false code={ex.Code}");
                return SerializeResult(idValue, FormatToolError(ex.ToPayload()));
            }
            catch (Exception ex)
            {
                _logStderr($"[desktop-helper] method={method} ok=false code={DesktopErrorCodes.ActionFailed}");
                return SerializeResult(idValue, FormatToolError(new DesktopErrorPayload(DesktopErrorCodes.ActionFailed, ex.Message)));
            }
        }
    }

    private static object HandleInitialize() => new
    {
        protocolVersion = DesktopContract.McpProtocolVersion,
        capabilities = new { tools = new { } },
        serverInfo = new { name = DesktopContract.ServerName, version = DesktopContract.ServerVersion },
    };

    private object HandleToolCall(JsonElement paramsElem)
    {
        if (paramsElem.ValueKind != JsonValueKind.Object
            || !paramsElem.TryGetProperty("name", out JsonElement nameElem)
            || nameElem.ValueKind != JsonValueKind.String)
        {
            throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, "tools/call requires a string 'name'.");
        }

        string toolName = nameElem.GetString()!;
        JsonElement args = paramsElem.TryGetProperty("arguments", out JsonElement argElem) && argElem.ValueKind == JsonValueKind.Object
            ? argElem
            : default;

        try
        {
            object payload = DispatchTool(toolName, args);
            _logStderr($"[desktop-helper] tool={toolName} ok=true");

            if (payload is DesktopScreenshotDto shot)
            {
                return new
                {
                    content = new object[]
                    {
                        new { type = "text", text = JsonSerializer.Serialize(new { shot.Width, shot.Height, shot.MonitorIndex, shot.MonitorBounds, shot.Scale, shot.Bytes, shot.MediaType, shot.DpiAware }, DesktopContract.JsonOptions) },
                        new { type = "image", data = shot.Data, mimeType = shot.MediaType },
                    },
                    structuredContent = shot,
                };
            }

            return new
            {
                content = new object[]
                {
                    new { type = "text", text = JsonSerializer.Serialize(payload, DesktopContract.JsonOptions) },
                },
                structuredContent = payload,
            };
        }
        catch (DesktopHelperException ex)
        {
            _logStderr($"[desktop-helper] tool={toolName} ok=false code={ex.Code}");
            return FormatToolError(ex.ToPayload());
        }
    }

    private object DispatchTool(string toolName, JsonElement args) => toolName switch
    {
        "desktop_screenshot" => _capture.Capture(
            GetOptionalInt(args, "monitor"),
            GetOptionalString(args, "format"),
            GetOptionalInt(args, "quality"),
            GetOptionalInt(args, "maxWidth"),
            GetOptionalInt(args, "maxHeight")),
        "desktop_list_windows" => new { windows = _windows.ListWindows(GetOptionalBool(args, "includeMinimized") ?? false) },
        "desktop_focus_window" => _windows.FocusWindow(GetRequiredString(args, "windowId")),
        "desktop_ui_tree" => _uia.GetTree(
            GetOptionalString(args, "windowId"),
            GetOptionalInt(args, "maxDepth"),
            GetOptionalInt(args, "maxNodes")),
        "desktop_ui_find" => _uia.FindElements(
            GetOptionalString(args, "windowId"),
            GetOptionalString(args, "name"),
            GetOptionalString(args, "controlType"),
            GetOptionalString(args, "automationId"),
            GetOptionalInt(args, "maxResults")),
        "desktop_ui_invoke" => _uia.InvokeElement(
            GetRequiredString(args, "ref"),
            GetOptionalString(args, "action") ?? "invoke",
            GetOptionalString(args, "value")),
        "desktop_click" => _input.Click(
            GetRequiredDouble(args, "x"),
            GetRequiredDouble(args, "y"),
            GetOptionalString(args, "button") ?? "left",
            GetOptionalInt(args, "clickCount") ?? 1),
        "desktop_move" => _input.Move(
            GetRequiredDouble(args, "x"),
            GetRequiredDouble(args, "y")),
        "desktop_scroll" => _input.Scroll(
            GetOptionalDouble(args, "x"),
            GetOptionalDouble(args, "y"),
            GetOptionalDouble(args, "deltaX") ?? 0.0,
            GetOptionalDouble(args, "deltaY") ?? 0.0),
        "desktop_type" => _input.TypeText(
            GetRequiredString(args, "text"),
            GetOptionalBool(args, "submit") ?? false,
            GetOptionalString(args, "method")),
        "desktop_key" => _input.PressKey(GetRequiredString(args, "key")),
        _ => throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, $"Unknown desktop tool '{toolName}'."),
    };

    private static object FormatToolError(DesktopErrorPayload err) => new
    {
        isError = true,
        content = new object[]
        {
            new { type = "text", text = JsonSerializer.Serialize(err, DesktopContract.JsonOptions) },
        },
        structuredContent = err,
    };

    private static object[] BuildToolCatalog() => new object[]
    {
        ToolDef(
            "desktop_screenshot",
            "Capture monitor screenshot",
            true,
            new
            {
                type = "object",
                properties = new
                {
                    monitor = new { type = "integer" },
                    format = new { type = "string", @enum = new[] { "jpeg", "png" } },
                    quality = new { type = "integer" },
                    maxWidth = new { type = "integer" },
                    maxHeight = new { type = "integer" },
                },
            }),
        ToolDef(
            "desktop_list_windows",
            "List visible top-level windows",
            true,
            new
            {
                type = "object",
                properties = new { includeMinimized = new { type = "boolean" } },
            }),
        ToolDef(
            "desktop_ui_tree",
            "Inspect window UI Automation tree",
            true,
            new
            {
                type = "object",
                properties = new
                {
                    windowId = new { type = "string" },
                    maxDepth = new { type = "integer" },
                    maxNodes = new { type = "integer" },
                },
            }),
        ToolDef(
            "desktop_ui_find",
            "Find UI Automation elements",
            true,
            new
            {
                type = "object",
                properties = new
                {
                    windowId = new { type = "string" },
                    name = new { type = "string" },
                    controlType = new { type = "string" },
                    automationId = new { type = "string" },
                    maxResults = new { type = "integer" },
                },
            }),
        ToolDef(
            "desktop_click",
            "Click at physical screen coordinates",
            false,
            new
            {
                type = "object",
                properties = new
                {
                    x = new { type = "number" },
                    y = new { type = "number" },
                    button = new { type = "string", @enum = new[] { "left", "right", "middle" } },
                    clickCount = new { type = "integer" },
                },
                required = new[] { "x", "y" },
            }),
        ToolDef(
            "desktop_move",
            "Move mouse pointer to screen coordinates",
            false,
            new
            {
                type = "object",
                properties = new
                {
                    x = new { type = "number" },
                    y = new { type = "number" },
                },
                required = new[] { "x", "y" },
            }),
        ToolDef(
            "desktop_scroll",
            "Scroll mouse wheel",
            false,
            new
            {
                type = "object",
                properties = new
                {
                    x = new { type = "number" },
                    y = new { type = "number" },
                    deltaX = new { type = "number" },
                    deltaY = new { type = "number" },
                },
            }),
        ToolDef(
            "desktop_type",
            "Type Unicode text into focused control",
            false,
            new
            {
                type = "object",
                properties = new
                {
                    text = new { type = "string" },
                    submit = new { type = "boolean" },
                    method = new { type = "string", @enum = new[] { "auto", "keys" } },
                },
                required = new[] { "text" },
            }),
        ToolDef(
            "desktop_key",
            "Press a key or key chord",
            false,
            new
            {
                type = "object",
                properties = new { key = new { type = "string" } },
                required = new[] { "key" },
            }),
        ToolDef(
            "desktop_ui_invoke",
            "Invoke a UI Automation pattern on a referenced element",
            false,
            new
            {
                type = "object",
                properties = new
                {
                    @ref = new { type = "string" },
                    action = new { type = "string", @enum = new[] { "invoke", "set_value", "toggle", "expand", "collapse", "select", "focus" } },
                    value = new { type = "string" },
                },
                required = new[] { "ref" },
            }),
        ToolDef(
            "desktop_focus_window",
            "Focus a window by id",
            false,
            new
            {
                type = "object",
                properties = new { windowId = new { type = "string" } },
                required = new[] { "windowId" },
            }),
    };

    private static object ToolDef(string name, string description, bool readOnly, object inputSchema) => new
    {
        name,
        description,
        inputSchema,
        annotations = new { readOnlyHint = readOnly, destructiveHint = !readOnly },
    };

    private static string SerializeResult(object? id, object result) =>
        JsonSerializer.Serialize(new { jsonrpc = "2.0", id, result }, DesktopContract.JsonOptions);

    private static string SerializeError(object? id, int code, string message) =>
        JsonSerializer.Serialize(new { jsonrpc = "2.0", id, error = new { code, message } }, DesktopContract.JsonOptions);

    private static object? ExtractId(JsonElement elem) => elem.ValueKind switch
    {
        JsonValueKind.Number when elem.TryGetInt64(out long l) => l,
        JsonValueKind.String => elem.GetString(),
        _ => null,
    };

    private static string GetRequiredString(JsonElement args, string key)
    {
        string? val = GetOptionalString(args, key);
        if (string.IsNullOrEmpty(val))
        {
            throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, $"Missing required string parameter '{key}'.");
        }
        return val;
    }

    private static string? GetOptionalString(JsonElement args, string key)
    {
        if (args.ValueKind != JsonValueKind.Object) return null;
        if (!args.TryGetProperty(key, out JsonElement prop) || prop.ValueKind != JsonValueKind.String) return null;
        return prop.GetString();
    }

    private static int? GetOptionalInt(JsonElement args, string key)
    {
        if (args.ValueKind != JsonValueKind.Object) return null;
        if (!args.TryGetProperty(key, out JsonElement prop) || prop.ValueKind != JsonValueKind.Number) return null;
        return prop.TryGetInt32(out int v) ? v : null;
    }

    private static double GetRequiredDouble(JsonElement args, string key)
    {
        double? val = GetOptionalDouble(args, key);
        if (!val.HasValue || double.IsNaN(val.Value) || double.IsInfinity(val.Value))
        {
            throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, $"Missing required numeric parameter '{key}'.");
        }
        return val.Value;
    }

    private static double? GetOptionalDouble(JsonElement args, string key)
    {
        if (args.ValueKind != JsonValueKind.Object) return null;
        if (!args.TryGetProperty(key, out JsonElement prop) || prop.ValueKind != JsonValueKind.Number) return null;
        return prop.TryGetDouble(out double v) ? v : null;
    }

    private static bool? GetOptionalBool(JsonElement args, string key)
    {
        if (args.ValueKind != JsonValueKind.Object) return null;
        if (!args.TryGetProperty(key, out JsonElement prop)) return null;
        return prop.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => null,
        };
    }

    private sealed class JsonRpcMethodNotFoundException : Exception
    {
        public string Method { get; }
        public JsonRpcMethodNotFoundException(string method) : base(method) => Method = method;
    }
}
