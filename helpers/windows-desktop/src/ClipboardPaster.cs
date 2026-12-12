using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// Pastes text into the focused control through the clipboard, then puts the person's clipboard back.
///
/// Why not SendInput with KEYEVENTF_UNICODE: measured on the Windows 11 spike VM (PA-278), Notepad
/// (WinUI / RichEdit) corrupts batched VK_PACKET input. Later characters are replaced by the most
/// recently sent one ("Hello from PocketAgent 3333333333"). Every pacing variant tried failed
/// except ~15 ms per character, and even that one hit Notepad's autocorrect. A paste is a single
/// insertion, so neither problem applies.
///
/// The text is offered with <b>delayed rendering</b> (<c>SetClipboardData(CF_UNICODETEXT, NULL)</c>),
/// so Windows asks this window for it (<c>WM_RENDERFORMAT</c>) at the moment the target reads it.
/// That gives an exact "the paste was consumed" signal: no fixed sleep that a slow app could
/// outlast and then paste the person's restored clipboard instead. If no request arrives, the
/// target did not paste and nothing was inserted, so falling back to keystrokes is safe.
///
/// The offer carries the clipboard-history and cloud-clipboard opt-out formats so Win+V history
/// and clipboard monitors skip it. Typed text is never logged.
/// </summary>
internal sealed class ClipboardPaster : NativeWindow, IDisposable
{
    public enum PasteOutcome
    {
        /// <summary>The target read the text.</summary>
        Consumed,
        /// <summary>Ctrl+V was sent but the target never asked for the text: nothing was inserted.</summary>
        NotConsumed,
        /// <summary>Another process held the clipboard open; Ctrl+V was not sent.</summary>
        ClipboardBusy,
    }

    private const uint CF_UNICODETEXT = 13;
    private const int WM_RENDERFORMAT = 0x0305;
    private const int WM_RENDERALLFORMATS = 0x0306;
    private const uint GMEM_MOVEABLE = 0x0002;
    private const uint PM_REMOVE = 0x0001;
    private static readonly IntPtr HWND_MESSAGE = new(-3);

    private readonly DataObject? _saved;
    private bool _touched;
    private bool _restored;
    private string? _pending;
    private bool _rendered;

    public ClipboardPaster()
    {
        CreateHandle(new CreateParams { Parent = HWND_MESSAGE, Caption = "pocketagent-desktop-helper-clipboard" });
        _saved = Snapshot();
    }

    /// <summary>
    /// Copies every format whose data can be read now. Delayed-render formats owned by an app
    /// that has since exited, and some private formats, cannot be read and are lost.
    /// </summary>
    private static DataObject? Snapshot()
    {
        try
        {
            IDataObject? src = Clipboard.GetDataObject();
            if (src is null) return null;
            var copy = new DataObject();
            int kept = 0;
            foreach (string fmt in src.GetFormats(false))
            {
                try
                {
                    object? data = src.GetData(fmt, false);
                    if (data is null) continue;
                    copy.SetData(fmt, false, data);
                    kept++;
                }
                catch
                {
                    // Unreadable format: skipped (best effort, see summary).
                }
            }
            return kept > 0 ? copy : null;
        }
        catch
        {
            return null;
        }
    }

    public PasteOutcome Paste(string text, Action sendPasteChord, TimeSpan timeout)
    {
        if (!OfferDelayed(text))
        {
            return PasteOutcome.ClipboardBusy;
        }

        sendPasteChord();

        DateTime deadline = DateTime.UtcNow + timeout;
        while (!_rendered && DateTime.UtcNow < deadline)
        {
            Pump();
            if (!_rendered) Thread.Sleep(5);
        }
        if (!_rendered)
        {
            _pending = null;
            return PasteOutcome.NotConsumed;
        }

        // A short settle so an app that reads the clipboard twice during one paste does not see
        // the next segment's offer.
        DateTime settle = DateTime.UtcNow + TimeSpan.FromMilliseconds(30);
        while (DateTime.UtcNow < settle)
        {
            Pump();
            Thread.Sleep(5);
        }
        _pending = null;
        return PasteOutcome.Consumed;
    }

    private bool OfferDelayed(string text)
    {
        if (!OpenWithRetry()) return false;
        try
        {
            _touched = true;
            _pending = text;
            _rendered = false;
            if (!EmptyClipboard()) return false;
            SetClipboardData(CF_UNICODETEXT, IntPtr.Zero);
            SetDword("ExcludeClipboardContentFromMonitorProcessing", 0);
            SetDword("CanIncludeInClipboardHistory", 0);
            SetDword("CanUploadToCloudClipboard", 0);
            return true;
        }
        finally
        {
            CloseClipboard();
        }
    }

    private bool OpenWithRetry()
    {
        for (int i = 0; i < 20; i++)
        {
            if (OpenClipboard(Handle)) return true;
            Thread.Sleep(15);
        }
        return false;
    }

    private static void SetDword(string formatName, uint value)
    {
        uint fmt = RegisterClipboardFormat(formatName);
        if (fmt == 0) return;
        IntPtr h = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)4);
        if (h == IntPtr.Zero) return;
        IntPtr p = GlobalLock(h);
        if (p == IntPtr.Zero)
        {
            GlobalFree(h);
            return;
        }
        Marshal.WriteInt32(p, unchecked((int)value));
        GlobalUnlock(h);
        if (SetClipboardData(fmt, h) == IntPtr.Zero) GlobalFree(h);
    }

    private static IntPtr AllocUnicode(string text)
    {
        int bytes = (text.Length + 1) * 2;
        IntPtr h = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes);
        if (h == IntPtr.Zero) return IntPtr.Zero;
        IntPtr p = GlobalLock(h);
        if (p == IntPtr.Zero)
        {
            GlobalFree(h);
            return IntPtr.Zero;
        }
        Marshal.Copy(text.ToCharArray(), 0, p, text.Length);
        Marshal.WriteInt16(p, text.Length * 2, 0);
        GlobalUnlock(h);
        return h;
    }

    private void Render()
    {
        if (_pending is null) return;
        IntPtr h = AllocUnicode(_pending);
        if (h == IntPtr.Zero) return;
        // Inside WM_RENDERFORMAT the clipboard is already open on the requester's behalf.
        if (SetClipboardData(CF_UNICODETEXT, h) == IntPtr.Zero)
        {
            GlobalFree(h);
            return;
        }
        _rendered = true;
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_RENDERFORMAT)
        {
            if ((uint)m.WParam.ToInt64() == CF_UNICODETEXT) Render();
            m.Result = IntPtr.Zero;
            return;
        }
        if (m.Msg == WM_RENDERALLFORMATS)
        {
            // Sent when this window is destroyed while still owning delayed formats. Render
            // nothing: Restore() has already replaced (or emptied) the clipboard on every path,
            // and leaving the typed text behind is what this class must not do.
            m.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref m);
    }

    private static void Pump()
    {
        while (PeekMessage(out MSG msg, IntPtr.Zero, 0, 0, PM_REMOVE))
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
    }

    /// <summary>
    /// Puts the person's clipboard back, or empties it if it was empty. Never leaves the typed
    /// text behind: if the saved content cannot be written back, the clipboard is emptied.
    /// </summary>
    public bool Restore()
    {
        if (_restored || !_touched) return true;
        _restored = true;
        _pending = null;
        if (_saved is not null)
        {
            try
            {
                Clipboard.SetDataObject(_saved, true, 10, 50);
                return true;
            }
            catch
            {
                // Fall through to emptying.
            }
        }
        if (OpenWithRetry())
        {
            EmptyClipboard();
            CloseClipboard();
            return _saved is null;
        }
        return false;
    }

    public void Dispose()
    {
        Restore();
        DestroyHandle();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr Hwnd;
        public uint Message;
        public IntPtr WParam;
        public IntPtr LParam;
        public uint Time;
        public int PtX;
        public int PtY;
        public uint Private;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool OpenClipboard(IntPtr hWndNewOwner);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EmptyClipboard();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint RegisterClipboardFormat(string lpszFormat);

    [DllImport("user32.dll")]
    private static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG lpMsg);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalLock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalUnlock(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GlobalFree(IntPtr hMem);
}
