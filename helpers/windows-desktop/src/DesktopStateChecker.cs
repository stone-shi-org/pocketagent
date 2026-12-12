using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// Runtime inspection of DPI awareness, Windows session/desktop state, and
/// UIPI integrity levels (PA-278, findings J/K/L).
/// </summary>
public sealed class DesktopStateChecker
{
    public bool IsDpiAwarePerMonitorV2 { get; private set; }
    public uint SelfIntegrityRid { get; private set; } = ErrorClassifier.IntegrityMedium;

    /// <summary>
    /// Asserts Per-Monitor DPI v2 awareness at startup. The app.manifest declares
    /// PerMonitorV2; if not already active, attempts SetProcessDpiAwarenessContext(-4)
    /// and records the actual measured result.
    /// </summary>
    public void InitializeAtStartup()
    {
        IsDpiAwarePerMonitorV2 = CheckPerMonitorV2();
        if (!IsDpiAwarePerMonitorV2)
        {
            Win32Native.SetProcessDpiAwarenessContext(Win32Native.DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            IsDpiAwarePerMonitorV2 = CheckPerMonitorV2();
        }

        var (rid, _) = QueryProcessIntegrityRid(Win32Native.GetCurrentProcessId());
        if (rid.HasValue)
        {
            SelfIntegrityRid = rid.Value;
        }
    }

    public DesktopHealthDto GetHealth()
    {
        var snap = CaptureEnvironmentSnapshot();
        var verdict = ErrorClassifier.ClassifyDesktopState(snap);
        return new DesktopHealthDto(
            Ok: verdict.Ready,
            State: verdict.CapabilityState,
            Code: verdict.ErrorCode,
            Message: verdict.Message,
            Hint: verdict.Hint,
            DpiAware: snap.DpiAwarePerMonitorV2,
            SessionId: snap.ProcessSessionId,
            IntegrityLevel: ErrorClassifier.IntegrityRidLabel(SelfIntegrityRid));
    }

    /// <summary>
    /// Throws a typed DesktopHelperException if the interactive desktop is not ready
    /// (dpi_unaware, not_on_console, session_disconnected, or secure_desktop).
    /// </summary>
    public void EnsureDesktopReady()
    {
        var snap = CaptureEnvironmentSnapshot();
        var verdict = ErrorClassifier.ClassifyDesktopState(snap);
        if (!verdict.Ready)
        {
            throw new DesktopHelperException(
                verdict.ErrorCode ?? DesktopErrorCodes.ActionFailed,
                verdict.Message ?? "Desktop session is not ready.",
                verdict.Hint);
        }
    }

    /// <summary>
    /// Checks whether a target window belongs to a higher-integrity process (UIPI).
    /// Throws target_elevated before SendInput so input is never dropped silently.
    /// </summary>
    public void EnsureWindowNotElevated(IntPtr hwnd, string? windowTitle = null)
    {
        if (hwnd == IntPtr.Zero) return;
        IntPtr root = Win32Native.GetAncestor(hwnd, Win32Native.GA_ROOT);
        if (root != IntPtr.Zero) hwnd = root;

        Win32Native.GetWindowThreadProcessId(hwnd, out uint pid);
        if (pid == 0 || pid == Win32Native.GetCurrentProcessId()) return;

        var (targetRid, err) = QueryProcessIntegrityRid(pid);
        if (ErrorClassifier.IsTargetElevated(SelfIntegrityRid, targetRid, err))
        {
            string? procName = TryGetProcessName((int)pid);
            throw ErrorClassifier.CreateTargetElevatedError(windowTitle, procName);
        }
    }

    public bool IsWindowElevated(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return false;
        Win32Native.GetWindowThreadProcessId(hwnd, out uint pid);
        if (pid == 0 || pid == Win32Native.GetCurrentProcessId()) return false;
        var (targetRid, err) = QueryProcessIntegrityRid(pid);
        return ErrorClassifier.IsTargetElevated(SelfIntegrityRid, targetRid, err);
    }

    private DesktopEnvironmentSnapshot CaptureEnvironmentSnapshot()
    {
        Win32Native.ProcessIdToSessionId(Win32Native.GetCurrentProcessId(), out uint sessionId);
        uint activeConsoleId = Win32Native.WTSGetActiveConsoleSessionId();
        int connectState = QueryWtsConnectState();

        IntPtr hInputDesk = Win32Native.OpenInputDesktop(0, false, Win32Native.DESKTOP_READOBJECTS);
        int openErr = hInputDesk == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
        string? inputName = null;
        if (hInputDesk != IntPtr.Zero)
        {
            try
            {
                inputName = ReadDesktopName(hInputDesk);
            }
            finally
            {
                Win32Native.CloseDesktop(hInputDesk);
            }
        }

        IntPtr hThreadDesk = Win32Native.GetThreadDesktop(Win32Native.GetCurrentThreadId());
        string? threadName = hThreadDesk != IntPtr.Zero ? ReadDesktopName(hThreadDesk) : null;

        return new DesktopEnvironmentSnapshot(
            DpiAwarePerMonitorV2: IsDpiAwarePerMonitorV2,
            ProcessSessionId: sessionId,
            ActiveConsoleSessionId: activeConsoleId,
            WtsConnectState: connectState,
            OpenInputDesktopSucceeded: hInputDesk != IntPtr.Zero,
            OpenInputDesktopError: openErr,
            InputDesktopName: inputName,
            ThreadDesktopName: threadName);
    }

    private static bool CheckPerMonitorV2()
    {
        IntPtr ctx = Win32Native.GetThreadDpiAwarenessContext();
        if (ctx == IntPtr.Zero) return false;
        if (Win32Native.AreDpiAwarenessContextsEqual(ctx, Win32Native.DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2))
        {
            return true;
        }
        return Win32Native.GetAwarenessFromDpiAwarenessContext(ctx) == Win32Native.DPI_AWARENESS_PER_MONITOR_AWARE;
    }

    private static int QueryWtsConnectState()
    {
        IntPtr buffer = IntPtr.Zero;
        try
        {
            if (Win32Native.WTSQuerySessionInformation(
                Win32Native.WTS_CURRENT_SERVER_HANDLE,
                Win32Native.WTS_CURRENT_SESSION,
                Win32Native.WTSConnectState,
                out buffer,
                out uint bytes) && buffer != IntPtr.Zero && bytes >= 4)
            {
                return Marshal.ReadInt32(buffer);
            }
            return ErrorClassifier.WtsActive;
        }
        finally
        {
            if (buffer != IntPtr.Zero)
            {
                Win32Native.WTSFreeMemory(buffer);
            }
        }
    }

    private static string? ReadDesktopName(IntPtr hDesktop)
    {
        Win32Native.GetUserObjectInformation(hDesktop, Win32Native.UOI_NAME, null, 0, out uint needed);
        if (needed == 0 || needed > 4096) return null;
        byte[] buf = new byte[needed];
        if (!Win32Native.GetUserObjectInformation(hDesktop, Win32Native.UOI_NAME, buf, needed, out _))
        {
            return null;
        }
        return Encoding.Unicode.GetString(buf).TrimEnd('\0');
    }

    internal static (uint? Rid, int? Win32Error) QueryProcessIntegrityRid(uint pid)
    {
        IntPtr hProc = IntPtr.Zero;
        IntPtr hToken = IntPtr.Zero;
        IntPtr tokenBuf = IntPtr.Zero;
        try
        {
            if (pid == Win32Native.GetCurrentProcessId())
            {
                hProc = Win32Native.GetCurrentProcess();
            }
            else
            {
                hProc = Win32Native.OpenProcess(Win32Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (hProc == IntPtr.Zero)
                {
                    return (null, Marshal.GetLastWin32Error());
                }
            }

            if (!Win32Native.OpenProcessToken(hProc, Win32Native.TOKEN_QUERY, out hToken))
            {
                return (null, Marshal.GetLastWin32Error());
            }

            Win32Native.GetTokenInformation(hToken, Win32Native.TokenIntegrityLevel, IntPtr.Zero, 0, out uint needed);
            if (needed == 0)
            {
                return (null, Marshal.GetLastWin32Error());
            }

            tokenBuf = Marshal.AllocHGlobal((int)needed);
            if (!Win32Native.GetTokenInformation(hToken, Win32Native.TokenIntegrityLevel, tokenBuf, needed, out _))
            {
                return (null, Marshal.GetLastWin32Error());
            }

            var label = Marshal.PtrToStructure<Win32Native.TOKEN_MANDATORY_LABEL>(tokenBuf);
            if (label.Label.Sid == IntPtr.Zero) return (null, null);

            IntPtr countPtr = Win32Native.GetSidSubAuthorityCount(label.Label.Sid);
            if (countPtr == IntPtr.Zero) return (null, null);
            byte count = Marshal.ReadByte(countPtr);
            if (count == 0) return (null, null);

            IntPtr ridPtr = Win32Native.GetSidSubAuthority(label.Label.Sid, (uint)(count - 1));
            if (ridPtr == IntPtr.Zero) return (null, null);
            uint rid = unchecked((uint)Marshal.ReadInt32(ridPtr));
            return (rid, null);
        }
        finally
        {
            if (tokenBuf != IntPtr.Zero) Marshal.FreeHGlobal(tokenBuf);
            if (hToken != IntPtr.Zero) Win32Native.CloseHandle(hToken);
            if (hProc != IntPtr.Zero && pid != Win32Native.GetCurrentProcessId()) Win32Native.CloseHandle(hProc);
        }
    }

    internal static string? TryGetProcessName(int pid)
    {
        try
        {
            using var proc = Process.GetProcessById(pid);
            return proc.ProcessName;
        }
        catch
        {
            return null;
        }
    }
}
