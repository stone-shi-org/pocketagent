using System;
using System.Globalization;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// The <c>hwnd:0x...</c> window id format. Kept free of Win32 so the tests run on Linux.
/// </summary>
public static class WindowId
{
    public static string Format(IntPtr hwnd) =>
        $"hwnd:0x{hwnd.ToInt64():X}";

    public static bool TryParse(string? windowId, out IntPtr hwnd)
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
}
