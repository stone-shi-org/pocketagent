using System;
using System.Collections.Generic;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// Shared constants, error codes, and DTOs matching packages/protocol/src/desktop.ts
/// and docs/desktop-helper-contract.md (PA-278 / PA-279).
/// </summary>
public static class DesktopContract
{
    public const string ServerName = "pocketagent-desktop-helper";
    public const string ServerVersion = "1.0.0";
    public const string McpProtocolVersion = "2025-03-26";

    public const int MaxScreenshotWidth = 1280;
    public const int MaxScreenshotHeight = 1280;
    public const int MaxScreenshotBytes = 1_500_000;
    public const int DefaultJpegQuality = 80;
    public const int MaxTypeChars = 2_000;
    public const int DefaultMaxTreeDepth = 6;
    public const int MaxTreeDepth = 12;
    public const int DefaultMaxTreeNodes = 250;
    public const int MaxTreeNodes = 600;

    public static readonly string[] ReadOnlyTools =
    {
        "desktop_screenshot",
        "desktop_list_windows",
        "desktop_ui_tree",
        "desktop_ui_find",
    };

    public static readonly string[] MutatingTools =
    {
        "desktop_click",
        "desktop_move",
        "desktop_scroll",
        "desktop_type",
        "desktop_key",
        "desktop_ui_invoke",
        "desktop_focus_window",
    };

    public static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        WriteIndented = false,
    };
}

public static class DesktopErrorCodes
{
    public const string SecureDesktop = "secure_desktop";
    public const string TargetElevated = "target_elevated";
    public const string SessionDisconnected = "session_disconnected";
    public const string NotOnConsole = "not_on_console";
    public const string DpiUnaware = "dpi_unaware";
    public const string PasswordFieldRefused = "password_field_refused";
    public const string ElementNotFound = "element_not_found";
    public const string PatternUnsupported = "pattern_unsupported";
    public const string WindowNotFound = "window_not_found";
    public const string InvalidInput = "invalid_input";
    public const string ActionFailed = "action_failed";
}

public sealed class DesktopHelperException : Exception
{
    public string Code { get; }
    public string? Hint { get; }

    public DesktopHelperException(string code, string message, string? hint = null)
        : base(message)
    {
        Code = code;
        Hint = hint;
    }

    public DesktopErrorPayload ToPayload() => new(Code, Message, Hint);
}

public sealed record DesktopErrorPayload(
    string Code,
    string Message,
    string? Hint = null);

public sealed record DesktopBounds(int X, int Y, int Width, int Height);

public sealed record DesktopWindowDto(
    string Id,
    string Title,
    string ProcessName,
    int Pid,
    DesktopBounds Bounds,
    bool Focused,
    bool Minimized,
    bool Elevated);

public sealed record DesktopUiNodeDto(
    string Ref,
    string ControlType,
    string Name,
    string? AutomationId,
    DesktopBounds? Bounds,
    bool Enabled,
    bool? IsPassword,
    IReadOnlyList<string> Patterns,
    string? Value,
    int Depth);

public sealed record DesktopScreenshotDto(
    string MediaType,
    string Data,
    int Width,
    int Height,
    int MonitorIndex,
    DesktopBounds MonitorBounds,
    double Scale,
    int Bytes,
    bool DpiAware);

public sealed record DesktopHealthDto(
    bool Ok,
    string State,
    string? Code,
    string? Message,
    string? Hint,
    bool DpiAware,
    uint SessionId,
    string? IntegrityLevel);
