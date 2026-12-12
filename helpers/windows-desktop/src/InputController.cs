using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// Per-Monitor DPI v2 SendInput mouse & keyboard controller (PA-278, findings J/K).
/// Checks desktop state (secure_desktop / disconnected / not_on_console), UIPI
/// elevation boundary (target_elevated), and UIA IsPassword before sending input.
/// Never logs typed text or key payloads.
/// </summary>
public sealed class InputController
{
    private readonly DesktopStateChecker _state;
    private static readonly int InputSize = Marshal.SizeOf<Win32Native.INPUT>();

    public InputController(DesktopStateChecker state)
    {
        _state = state;
    }

    public object Click(double x, double y, string button, int clickCount)
    {
        _state.EnsureDesktopReady();
        EnsurePointNotElevated(x, y);

        var (dx, dy) = ToVirtualAbsolute(x, y);
        var (downFlag, upFlag) = button.ToLowerInvariant() switch
        {
            "left" => (Win32Native.MOUSEEVENTF_LEFTDOWN, Win32Native.MOUSEEVENTF_LEFTUP),
            "right" => (Win32Native.MOUSEEVENTF_RIGHTDOWN, Win32Native.MOUSEEVENTF_RIGHTUP),
            "middle" => (Win32Native.MOUSEEVENTF_MIDDLEDOWN, Win32Native.MOUSEEVENTF_MIDDLEUP),
            _ => throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, $"Unsupported mouse button '{button}'."),
        };

        int count = Math.Clamp(clickCount, 1, 3);
        var inputs = new List<Win32Native.INPUT>(1 + count * 2)
        {
            MakeMouseInput(dx, dy, 0, Win32Native.MOUSEEVENTF_MOVE | Win32Native.MOUSEEVENTF_ABSOLUTE | Win32Native.MOUSEEVENTF_VIRTUALDESK),
        };
        for (int i = 0; i < count; i++)
        {
            inputs.Add(MakeMouseInput(dx, dy, 0, downFlag | Win32Native.MOUSEEVENTF_ABSOLUTE | Win32Native.MOUSEEVENTF_VIRTUALDESK));
            inputs.Add(MakeMouseInput(dx, dy, 0, upFlag | Win32Native.MOUSEEVENTF_ABSOLUTE | Win32Native.MOUSEEVENTF_VIRTUALDESK));
        }

        SendOrThrow(inputs.ToArray());
        return new { ok = true, x = (int)Math.Round(x), y = (int)Math.Round(y), button, clickCount = count };
    }

    public object Move(double x, double y)
    {
        _state.EnsureDesktopReady();
        EnsurePointNotElevated(x, y);

        var (dx, dy) = ToVirtualAbsolute(x, y);
        var inputs = new[]
        {
            MakeMouseInput(dx, dy, 0, Win32Native.MOUSEEVENTF_MOVE | Win32Native.MOUSEEVENTF_ABSOLUTE | Win32Native.MOUSEEVENTF_VIRTUALDESK),
        };
        SendOrThrow(inputs);
        return new { ok = true, x = (int)Math.Round(x), y = (int)Math.Round(y) };
    }

    public object Scroll(double? x, double? y, double deltaX, double deltaY)
    {
        _state.EnsureDesktopReady();

        var inputs = new List<Win32Native.INPUT>(3);
        if (x.HasValue && y.HasValue)
        {
            EnsurePointNotElevated(x.Value, y.Value);
            var (dx, dy) = ToVirtualAbsolute(x.Value, y.Value);
            inputs.Add(MakeMouseInput(dx, dy, 0, Win32Native.MOUSEEVENTF_MOVE | Win32Native.MOUSEEVENTF_ABSOLUTE | Win32Native.MOUSEEVENTF_VIRTUALDESK));
        }
        else
        {
            EnsureForegroundNotElevated();
        }

        int vWheel = CoordinateMath.VerticalDeltaToWin32Wheel(deltaY);
        int hWheel = CoordinateMath.HorizontalDeltaToWin32Wheel(deltaX);
        if (vWheel != 0)
        {
            inputs.Add(MakeMouseInput(0, 0, unchecked((uint)vWheel), Win32Native.MOUSEEVENTF_WHEEL));
        }
        if (hWheel != 0)
        {
            inputs.Add(MakeMouseInput(0, 0, unchecked((uint)hWheel), Win32Native.MOUSEEVENTF_HWHEEL));
        }

        if (inputs.Count > 0)
        {
            SendOrThrow(inputs.ToArray());
        }

        return new { ok = true, deltaX, deltaY };
    }

    public object TypeText(string text, bool submit, string? method = null)
    {
        TypePlan.Method mode = TypePlan.ParseMethod(method);
        _state.EnsureDesktopReady();
        if (string.IsNullOrEmpty(text))
        {
            throw new DesktopHelperException(DesktopErrorCodes.InvalidInput, "Text to type must not be empty.");
        }
        if (text.Length > DesktopContract.MaxTypeChars)
        {
            throw new DesktopHelperException(
                DesktopErrorCodes.InvalidInput,
                $"Text exceeds maximum length of {DesktopContract.MaxTypeChars} characters.");
        }

        EnsureForegroundNotElevated();
        EnsureFocusedElementIsNotPassword();

        IReadOnlyList<TypePlan.Segment> segments = TypePlan.Split(text, submit);
        int pasted = 0;
        int keyed = 0;

        if (mode == TypePlan.Method.Keys)
        {
            EnsureKeyBudget(TypePlan.CharCount(segments), "desktop_type with method \"keys\"");
            foreach (TypePlan.Segment seg in segments)
            {
                keyed += TypePaced(seg.Text);
                if (seg.EnterAfter) PressEnter();
            }
        }
        else
        {
            // Clipboard paste (see ClipboardPaster for why batched VK_PACKET input is not used).
            // A segment the target does not paste falls back to paced keys; that is safe because
            // a paste that was not consumed inserted nothing.
            using var paster = new ClipboardPaster();
            for (int i = 0; i < segments.Count; i++)
            {
                TypePlan.Segment seg = segments[i];
                if (seg.Text.Length > 0)
                {
                    ClipboardPaster.PasteOutcome outcome = paster.Paste(seg.Text, SendPasteChord, TimeSpan.FromSeconds(2));
                    if (outcome == ClipboardPaster.PasteOutcome.Consumed)
                    {
                        pasted += seg.Text.Length;
                    }
                    else
                    {
                        int remaining = 0;
                        for (int j = i; j < segments.Count; j++) remaining += segments[j].Text.Length;
                        EnsureKeyBudget(
                            remaining,
                            outcome == ClipboardPaster.PasteOutcome.ClipboardBusy
                                ? "The clipboard is held open by another program, so"
                                : "The focused control did not accept a paste, so");
                        keyed += TypePaced(seg.Text);
                    }
                }
                if (seg.EnterAfter) PressEnter();
            }
            paster.Restore();
        }

        // Never echo typed text back in the response payload either.
        string used = keyed == 0 ? "paste" : pasted == 0 ? "keys" : "mixed";
        return new { ok = true, charsTyped = pasted + keyed, submitted = submit, method = used };
    }

    private static void EnsureKeyBudget(int chars, string reason)
    {
        if (chars > TypePlan.MaxPacedKeyChars)
        {
            throw new DesktopHelperException(
                DesktopErrorCodes.ActionFailed,
                $"{reason} the text would have to be typed key by key, and {chars} characters is more than the " +
                $"{TypePlan.MaxPacedKeyChars} that fit in one call. Nothing further was typed. " +
                "Send shorter pieces, or use desktop_ui_invoke with action \"set_value\".");
        }
    }

    private void SendPasteChord()
    {
        var chord = new[]
        {
            MakeKeyInput(0x11, 0, 0),
            MakeKeyInput(0x56, 0, 0),
            MakeKeyInput(0x56, 0, Win32Native.KEYEVENTF_KEYUP),
            MakeKeyInput(0x11, 0, Win32Native.KEYEVENTF_KEYUP),
        };
        SendOrThrow(chord, new ushort[] { 0x11 });
    }

    private void PressEnter()
    {
        SendOrThrow(new[]
        {
            MakeKeyInput(0x0D, 0, 0),
            MakeKeyInput(0x0D, 0, Win32Native.KEYEVENTF_KEYUP),
        });
        // Measured: the character right after an Enter was the one most often corrupted
        // ("line two" -> "iine wwo"), so give the target time to finish the new line.
        Thread.Sleep(60);
    }

    /// <summary>
    /// One character per SendInput call, paced. The only keystroke variant that worked in
    /// Windows 11 Notepad on the spike VM; batched or unpaced VK_PACKET input corrupts text there.
    /// </summary>
    private int TypePaced(string text)
    {
        int n = 0;
        foreach (char ch in text)
        {
            SendOrThrow(new[]
            {
                MakeKeyInput(0, ch, Win32Native.KEYEVENTF_UNICODE),
                MakeKeyInput(0, ch, Win32Native.KEYEVENTF_UNICODE | Win32Native.KEYEVENTF_KEYUP),
            });
            n++;
            Thread.Sleep(15);
        }
        return n;
    }

    public object PressKey(string keyChord)
    {
        _state.EnsureDesktopReady();
        EnsureForegroundNotElevated();

        var (modifiers, mainKey, isExtended) = ParseKeyChord(keyChord);
        var inputs = new List<Win32Native.INPUT>(modifiers.Count * 2 + 2);

        foreach (ushort modVk in modifiers)
        {
            inputs.Add(MakeKeyInput(modVk, 0, 0));
        }
        uint mainFlags = isExtended ? Win32Native.KEYEVENTF_EXTENDEDKEY : 0;
        inputs.Add(MakeKeyInput(mainKey, 0, mainFlags));
        inputs.Add(MakeKeyInput(mainKey, 0, mainFlags | Win32Native.KEYEVENTF_KEYUP));
        for (int i = modifiers.Count - 1; i >= 0; i--)
        {
            inputs.Add(MakeKeyInput(modifiers[i], 0, Win32Native.KEYEVENTF_KEYUP));
        }

        SendOrThrow(inputs.ToArray(), modifiers);
        return new { ok = true, key = keyChord };
    }

    /// <summary>
    /// Pure key-chord parser ("Ctrl+S", "Alt+F4", "Return", "Shift+Tab", etc.).
    /// </summary>
    public static (IReadOnlyList<ushort> Modifiers, ushort MainKey, bool IsExtended) ParseKeyChord(string raw)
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

    private (int Dx, int Dy) ToVirtualAbsolute(double x, double y)
    {
        int vLeft = Win32Native.GetSystemMetrics(Win32Native.SM_XVIRTUALSCREEN);
        int vTop = Win32Native.GetSystemMetrics(Win32Native.SM_YVIRTUALSCREEN);
        int vWidth = Win32Native.GetSystemMetrics(Win32Native.SM_CXVIRTUALSCREEN);
        int vHeight = Win32Native.GetSystemMetrics(Win32Native.SM_CYVIRTUALSCREEN);
        return CoordinateMath.ToVirtualDesktopAbsolute(x, y, vLeft, vTop, Math.Max(1, vWidth), Math.Max(1, vHeight));
    }

    private void EnsurePointNotElevated(double x, double y)
    {
        var pt = new Win32Native.POINT { X = (int)Math.Round(x), Y = (int)Math.Round(y) };
        IntPtr hwnd = Win32Native.WindowFromPoint(pt);
        if (hwnd != IntPtr.Zero)
        {
            _state.EnsureWindowNotElevated(hwnd);
        }
    }

    private void EnsureForegroundNotElevated()
    {
        IntPtr fg = Win32Native.GetForegroundWindow();
        if (fg != IntPtr.Zero)
        {
            _state.EnsureWindowNotElevated(fg);
        }
    }

    private static void EnsureFocusedElementIsNotPassword()
    {
        // Fail closed: if FocusedElement is null or UIA throws (COM error, focus transition,
        // element gone), refuse typing rather than risking entry into a password field.
        PasswordCheck.EnsureNotPasswordForWrite(() =>
        {
            AutomationElement? focused = AutomationElement.FocusedElement;
            if (focused is null) return null;
            return focused.Current.IsPassword;
        });
    }

    private void SendOrThrow(Win32Native.INPUT[] inputs, IReadOnlyList<ushort>? heldModifiers = null)
    {
        uint sent = Win32Native.SendInput((uint)inputs.Length, inputs, InputSize);
        if (sent != (uint)inputs.Length)
        {
            int err = Marshal.GetLastWin32Error();
            // On a partial key-chord send, best-effort release any modifiers so no key stays stuck.
            if (sent > 0 && heldModifiers is not null && heldModifiers.Count > 0)
            {
                var release = new Win32Native.INPUT[heldModifiers.Count];
                for (int i = 0; i < heldModifiers.Count; i++)
                {
                    release[i] = MakeKeyInput(heldModifiers[heldModifiers.Count - 1 - i], 0, Win32Native.KEYEVENTF_KEYUP);
                }
                Win32Native.SendInput((uint)release.Length, release, InputSize);
            }
            // Re-check desktop state so a concurrent UAC prompt reports secure_desktop instead of generic error 5.
            _state.EnsureDesktopReady();
            if (err == ErrorClassifier.Win32ErrorAccessDenied)
            {
                throw new DesktopHelperException(
                    DesktopErrorCodes.SecureDesktop,
                    "SendInput was blocked by Windows (error 5: access denied — typically a UAC prompt, lock screen, or UIPI boundary).");
            }
            throw new DesktopHelperException(
                DesktopErrorCodes.ActionFailed,
                sent == 0
                    ? $"SendInput failed (Win32 error {err})."
                    : $"SendInput partially failed ({sent}/{inputs.Length} events sent, Win32 error {err}).");
        }
    }

    private static Win32Native.INPUT MakeMouseInput(int dx, int dy, uint mouseData, uint flags) => new()
    {
        Type = Win32Native.INPUT_MOUSE,
        Data = new Win32Native.INPUTUNION
        {
            Mouse = new Win32Native.MOUSEINPUT
            {
                Dx = dx,
                Dy = dy,
                MouseData = mouseData,
                DwFlags = flags,
                Time = 0,
                DwExtraInfo = IntPtr.Zero,
            },
        },
    };

    private static Win32Native.INPUT MakeKeyInput(ushort vk, ushort scan, uint flags) => new()
    {
        Type = Win32Native.INPUT_KEYBOARD,
        Data = new Win32Native.INPUTUNION
        {
            Keyboard = new Win32Native.KEYBDINPUT
            {
                WVk = vk,
                WScan = scan,
                DwFlags = flags,
                Time = 0,
                DwExtraInfo = IntPtr.Zero,
            },
        },
    };
}
