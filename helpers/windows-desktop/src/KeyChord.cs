using System;
using System.Collections.Generic;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// Key-chord parsing, kept free of Win32 so the tests run on Linux (see tests/*.csproj).
/// </summary>
public static class KeyChord
{
    /// <summary>
    /// Pure key-chord parser ("Ctrl+S", "Alt+F4", "Return", "Shift+Tab", etc.).
    /// </summary>
    public static (IReadOnlyList<ushort> Modifiers, ushort MainKey, bool IsExtended) Parse(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, "Key chord must not be empty.");
        }

        string[] parts = raw.Split('+', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (parts.Length == 0)
        {
            throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, $"Invalid key chord '{raw}'.");
        }

        var modifiers = new List<ushort>();
        for (int i = 0; i < parts.Length - 1; i++)
        {
            ushort modVk = parts[i].ToLowerInvariant() switch
            {
                "ctrl" or "control" => 0x11,
                "shift" => 0x10,
                "alt" or "option" => 0x12,
                "win" or "meta" or "super" or "cmd" => 0x5B,
                _ => throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, $"Unknown modifier key '{parts[i]}'."),
            };
            if (!modifiers.Contains(modVk)) modifiers.Add(modVk);
        }

        string keyToken = parts[^1];
        var (vk, extended) = ResolveVirtualKey(keyToken);
        return (modifiers, vk, extended);
    }

    private static (ushort Vk, bool Extended) ResolveVirtualKey(string token)
    {
        string lower = token.ToLowerInvariant();
        return lower switch
        {
            "return" or "enter" => (0x0D, false),
            "tab" => (0x09, false),
            "escape" or "esc" => (0x1B, false),
            "space" => (0x20, false),
            "backspace" => (0x08, false),
            "delete" or "del" => (0x2E, true),
            "insert" or "ins" => (0x2D, true),
            "home" => (0x24, true),
            "end" => (0x23, true),
            "pageup" or "pgup" => (0x21, true),
            "pagedown" or "pgdn" => (0x22, true),
            "left" or "arrowleft" => (0x25, true),
            "up" or "arrowup" => (0x26, true),
            "right" or "arrowright" => (0x27, true),
            "down" or "arrowdown" => (0x28, true),
            "f1" => (0x70, false),
            "f2" => (0x71, false),
            "f3" => (0x72, false),
            "f4" => (0x73, false),
            "f5" => (0x74, false),
            "f6" => (0x75, false),
            "f7" => (0x76, false),
            "f8" => (0x77, false),
            "f9" => (0x78, false),
            "f10" => (0x79, false),
            "f11" => (0x7A, false),
            "f12" => (0x7B, false),
            "ctrl" or "control" => (0x11, false),
            "shift" => (0x10, false),
            "alt" => (0x12, false),
            "win" or "meta" or "super" => (0x5B, true),
            _ when token.Length == 1 && char.IsAsciiLetter(token[0]) => ((ushort)char.ToUpperInvariant(token[0]), false),
            _ when token.Length == 1 && char.IsAsciiDigit(token[0]) => ((ushort)token[0], false),
            _ => throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, $"Unsupported key '{token}'."),
        };
    }
}
