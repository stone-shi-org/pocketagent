using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// Top-level window enumeration and foreground focus management (PA-278).
/// Reports per-window UIPI elevation status honestly.
/// </summary>
public sealed class WindowController
{
    private readonly DesktopStateChecker _state;

    public WindowController(DesktopStateChecker state)
    {
        _state = state;
    }

    public static string FormatWindowId(IntPtr hwnd) =>
        $"hwnd:0x{hwnd.ToInt64():X}";

    public static bool TryParseWindowId(string? windowId, out IntPtr hwnd)
    {
        hwnd = IntPtr.Zero;
        if (string.IsNullOrWhiteSpace(windowId)) return false;
        string trimmed = windowId.Trim();
        if (!trimmed.StartsWith("hwnd:0x", StringComparison.OrdinalIgnoreCase)) return false;
        if (!long.TryParse(trimmed.Substring(7), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out long val))
        {
            return false;
        }
        if (val == 0) return false;
        hwnd = new IntPtr(val);
        return true;
    }

    public IReadOnlyList<DesktopWindowDto> ListWindows(bool includeMinimized)
    {
        _state.EnsureDesktopReady();

        IntPtr fg = Win32Native.GetForegroundWindow();
        var list = new List<DesktopWindowDto>();

        Win32Native.EnumWindows((hwnd, _) =>
        {
            if (!Win32Native.IsWindowVisible(hwnd)) return true;

            bool minimized = Win32Native.IsIconic(hwnd);
            if (minimized && !includeMinimized) return true;

            int len = Win32Native.GetWindowTextLength(hwnd);
            if (len <= 0) return true;

            var sb = new StringBuilder(len + 1);
            Win32Native.GetWindowText(hwnd, sb, sb.Capacity);
            string title = sb.ToString().Trim();
            if (string.IsNullOrEmpty(title)) return true;

            if (!Win32Native.GetWindowRect(hwnd, out var rect)) return true;
            int width = Math.Max(0, rect.Right - rect.Left);
            int height = Math.Max(0, rect.Bottom - rect.Top);
            if (!minimized && (width == 0 || height == 0)) return true;

            Win32Native.GetWindowThreadProcessId(hwnd, out uint pid);
            string procName = DesktopStateChecker.TryGetProcessName((int)pid) ?? "unknown";
            bool elevated = _state.IsWindowElevated(hwnd);

            list.Add(new DesktopWindowDto(
                Id: FormatWindowId(hwnd),
                Title: title.Length > 200 ? title.Substring(0, 200) : title,
                ProcessName: procName,
                Pid: (int)pid,
                Bounds: new DesktopBounds(rect.Left, rect.Top, width, height),
                Focused: hwnd == fg,
                Minimized: minimized,
                Elevated: elevated));
            return true;
        }, IntPtr.Zero);

        return list;
    }

    public DesktopWindowDto FocusWindow(string windowId)
    {
        _state.EnsureDesktopReady();

        if (!TryParseWindowId(windowId, out IntPtr hwnd) || !Win32Native.IsWindow(hwnd))
        {
            throw new DesktopHelperException(
                DesktopErrorCodes.WindowNotFound,
                $"Window '{windowId}' no longer exists. Call desktop_list_windows to refresh.");
        }

        string title = ReadWindowTitle(hwnd);
        _state.EnsureWindowNotElevated(hwnd, title);

        if (Win32Native.IsIconic(hwnd))
        {
            Win32Native.ShowWindow(hwnd, Win32Native.SW_RESTORE);
        }

        Win32Native.SetForegroundWindow(hwnd);

        Win32Native.GetWindowRect(hwnd, out var rect);
        Win32Native.GetWindowThreadProcessId(hwnd, out uint pid);
        string procName = DesktopStateChecker.TryGetProcessName((int)pid) ?? "unknown";

        return new DesktopWindowDto(
            Id: FormatWindowId(hwnd),
            Title: title,
            ProcessName: procName,
            Pid: (int)pid,
            Bounds: new DesktopBounds(rect.Left, rect.Top, Math.Max(0, rect.Right - rect.Left), Math.Max(0, rect.Bottom - rect.Top)),
            Focused: Win32Native.GetForegroundWindow() == hwnd,
            Minimized: Win32Native.IsIconic(hwnd),
            Elevated: false);
    }

    internal static string ReadWindowTitle(IntPtr hwnd)
    {
        int len = Win32Native.GetWindowTextLength(hwnd);
        if (len <= 0) return string.Empty;
        var sb = new StringBuilder(len + 1);
        Win32Native.GetWindowText(hwnd, sb, sb.Capacity);
        return sb.ToString().Trim();
    }
}
