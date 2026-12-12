using System;
using System.Collections.Generic;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// How <c>desktop_type</c> delivers text. Pure, so the split rules are unit-tested off Windows.
/// </summary>
public static class TypePlan
{
    /// <summary>
    /// Paced keystrokes cost ~15 ms a character (measured on the spike VM, see ClipboardPaster), and
    /// the server allows one helper call 20 s (<c>DESKTOP_TOOL_TIMEOUT_MS</c>). Beyond this many
    /// characters a key-by-key fallback would be killed half-typed, so it is refused up front.
    /// </summary>
    public const int MaxPacedKeyChars = 800;

    public enum Method
    {
        /// <summary>Paste through the clipboard; fall back to paced keys if the target does not paste.</summary>
        Auto,
        /// <summary>Paced keystrokes only, for targets where Ctrl+V is not paste (terminal vim, some games).</summary>
        Keys,
    }

    public readonly record struct Segment(string Text, bool EnterAfter);

    public static Method ParseMethod(string? raw) => (raw ?? "auto").Trim().ToLowerInvariant() switch
    {
        "auto" or "" => Method.Auto,
        "keys" => Method.Keys,
        _ => throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, $"Unsupported desktop_type method '{raw}' (use \"auto\" or \"keys\")."),
    };

    /// <summary>
    /// Splits text at newlines. Each newline becomes an Enter key press rather than a pasted line
    /// break, which keeps the previous keystroke semantics: in a chat box Enter sends, and a
    /// single-line field would otherwise silently drop or join pasted lines. <c>\r</c> is ignored.
    /// </summary>
    public static IReadOnlyList<Segment> Split(string text, bool submit)
    {
        var segments = new List<Segment>();
        string[] lines = text.Replace("\r", string.Empty, StringComparison.Ordinal).Split('\n');
        for (int i = 0; i < lines.Length; i++)
        {
            bool last = i == lines.Length - 1;
            bool enter = !last || submit;
            if (last && lines[i].Length == 0 && !enter) continue;
            segments.Add(new Segment(lines[i], enter));
        }
        return segments;
    }

    public static int CharCount(IReadOnlyList<Segment> segments)
    {
        int n = 0;
        foreach (Segment s in segments) n += s.Text.Length;
        return n;
    }
}
