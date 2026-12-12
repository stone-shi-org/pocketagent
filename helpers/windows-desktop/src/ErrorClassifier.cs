using System;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// Observed Windows desktop/session/integrity facts fed into pure classification logic.
/// </summary>
public sealed record DesktopEnvironmentSnapshot(
    bool DpiAwarePerMonitorV2,
    uint ProcessSessionId,
    uint ActiveConsoleSessionId,
    int WtsConnectState,
    bool OpenInputDesktopSucceeded,
    int OpenInputDesktopError,
    string? InputDesktopName,
    string? ThreadDesktopName);

public sealed record DesktopStateVerdict(
    bool Ready,
    string CapabilityState,
    string? ErrorCode,
    string? Message,
    string? Hint);

/// <summary>
/// Pure classification of Windows desktop session state, DPI awareness,
/// secure desktop (UAC/lock screen), and UIPI integrity boundaries (PA-278, findings J/K/L).
/// </summary>
public static class ErrorClassifier
{
    public const uint InvalidSessionId = 0xFFFFFFFF;
    // WTS_CONNECTSTATE_CLASS values (wtsapi32.h)
    public const int WtsActive = 0;
    public const int WtsConnected = 1;
    public const int WtsDisconnected = 4;

    // Standard Windows Mandatory Integrity RIDs (winnt.h)
    public const uint IntegrityUntrusted = 0x0000;
    public const uint IntegrityLow = 0x1000;
    public const uint IntegrityMedium = 0x2000;
    public const uint IntegrityMediumPlus = 0x2100;
    public const uint IntegrityHigh = 0x3000;
    public const uint IntegritySystem = 0x4000;

    public const int Win32ErrorAccessDenied = 5;

    public static DesktopStateVerdict ClassifyDesktopState(DesktopEnvironmentSnapshot snap)
    {
        if (!snap.DpiAwarePerMonitorV2)
        {
            return new DesktopStateVerdict(
                Ready: false,
                CapabilityState: "unavailable",
                ErrorCode: DesktopErrorCodes.DpiUnaware,
                Message: "The desktop helper is not Per-Monitor DPI v2 aware; refusing capture and input to prevent coordinate mismatch.",
                Hint: "Rebuild the helper with app.manifest declaring PerMonitorV2.");
        }

        if (snap.ProcessSessionId == 0)
        {
            return new DesktopStateVerdict(
                Ready: false,
                CapabilityState: "not-on-console",
                ErrorCode: DesktopErrorCodes.NotOnConsole,
                Message: "PocketAgent is running in Windows session 0 (a service or non-interactive SSH session), which has no interactive desktop.",
                Hint: "Run PocketAgent via the interactive logon task (scripts/windows/pocketagent-task.ps1 install) instead of a Windows service or SSH.");
        }

        if (snap.WtsConnectState == WtsDisconnected)
        {
            return new DesktopStateVerdict(
                Ready: false,
                CapabilityState: "disconnected",
                ErrorCode: DesktopErrorCodes.SessionDisconnected,
                Message: "The interactive Windows session is disconnected (for example after closing an RDP window), so screen capture and input are unavailable.",
                Hint: "Use Return to console in Settings -> This Host (POST /api/admin/return-to-console, which runs tscon via the PA-273 task) to restore the console session.");
        }

        if (!snap.OpenInputDesktopSucceeded)
        {
            // When the screen is locked or a UAC consent prompt is displayed on Winlogon,
            // OpenInputDesktop fails (typically Win32 error 5 ACCESS_DENIED) or returns no desktop.
            if (snap.ActiveConsoleSessionId != InvalidSessionId
                && snap.ActiveConsoleSessionId != snap.ProcessSessionId
                && snap.WtsConnectState != WtsActive)
            {
                return new DesktopStateVerdict(
                    Ready: false,
                    CapabilityState: "not-on-console",
                    ErrorCode: DesktopErrorCodes.NotOnConsole,
                    Message: "The desktop helper session is not attached to the active console session.",
                    Hint: "Use Return to console in Settings -> This Host to attach this session back to the console.");
            }

            return new DesktopStateVerdict(
                Ready: false,
                CapabilityState: "secure-desktop",
                ErrorCode: DesktopErrorCodes.SecureDesktop,
                Message: "A UAC prompt or lock screen is active on the Windows secure desktop and needs a person at the machine.",
                Hint: "Unlock the machine or answer the UAC prompt directly at the console; the helper never handles UAC.");
        }

        if (!string.Equals(snap.InputDesktopName, "Default", StringComparison.OrdinalIgnoreCase))
        {
            return new DesktopStateVerdict(
                Ready: false,
                CapabilityState: "secure-desktop",
                ErrorCode: DesktopErrorCodes.SecureDesktop,
                Message: $"The active input desktop is '{snap.InputDesktopName ?? "unknown"}' (secure desktop, e.g. UAC prompt or lock screen) and needs a person at the machine.",
                Hint: "Unlock the machine or answer the UAC prompt directly at the console; the helper never handles UAC.");
        }

        if (!string.IsNullOrEmpty(snap.ThreadDesktopName)
            && !string.Equals(snap.ThreadDesktopName, "Default", StringComparison.OrdinalIgnoreCase))
        {
            return new DesktopStateVerdict(
                Ready: false,
                CapabilityState: "not-on-console",
                ErrorCode: DesktopErrorCodes.NotOnConsole,
                Message: $"The helper thread is attached to desktop '{snap.ThreadDesktopName}' rather than 'Default'.",
                Hint: "Start PocketAgent inside the logged-in interactive user session.");
        }

        return new DesktopStateVerdict(
            Ready: true,
            CapabilityState: "ready",
            ErrorCode: null,
            Message: null,
            Hint: null);
    }

    /// <summary>
    /// Determines whether sending input from a helper with selfIntegrityRid to a target
    /// window/process would be silently dropped by UIPI (finding K).
    /// </summary>
    public static bool IsTargetElevated(uint selfIntegrityRid, uint? targetIntegrityRid, int? targetQueryError)
    {
        if (targetIntegrityRid.HasValue)
        {
            return targetIntegrityRid.Value > selfIntegrityRid;
        }
        // Opening a higher-integrity or protected process/token fails with ACCESS_DENIED (5).
        return targetQueryError == Win32ErrorAccessDenied;
    }

    public const int MaxErrorTargetLabelLength = 120;

    /// <summary>
    /// Truncates attacker-controlled target labels (window titles, process names)
    /// embedded in error messages to bound prompt/log surface area.
    /// </summary>
    public static string TruncateTargetLabel(string value, int maxLength = MaxErrorTargetLabelLength)
    {
        if (string.IsNullOrEmpty(value)) return string.Empty;
        string trimmed = value.Trim();
        return trimmed.Length <= maxLength
            ? trimmed
            : trimmed.Substring(0, maxLength) + "...";
    }

    public static DesktopHelperException CreateTargetElevatedError(string? windowTitle = null, string? processName = null)
    {
        string targetDesc = !string.IsNullOrWhiteSpace(processName)
            ? $" ({TruncateTargetLabel(processName)})"
            : !string.IsNullOrWhiteSpace(windowTitle)
                ? $" ('{TruncateTargetLabel(windowTitle)}')"
                : string.Empty;
        return new DesktopHelperException(
            DesktopErrorCodes.TargetElevated,
            $"Cannot send input to an elevated (Administrator) window{targetDesc} from the unelevated desktop helper (Windows UIPI blocks lower-integrity input).",
            "A person at the machine must interact with elevated windows directly; PocketAgent never auto-elevates.");
    }

    public static DesktopHelperException CreatePasswordFieldRefusedError() =>
        new(
            DesktopErrorCodes.PasswordFieldRefused,
            "Refusing to type into a password field. Ask a person at the machine to enter credentials directly.",
            "Never ask for or type passwords through desktop automation.");

    public static DesktopHelperException CreatePasswordCheckUnavailableError() =>
        new(
            DesktopErrorCodes.ActionFailed,
            "Could not verify the focused control is not a password field; refusing to enter text.",
            "Focus a verified non-password control and retry, or ask a person at the machine to enter text directly.");

    public static string IntegrityRidLabel(uint rid) => rid switch
    {
        < IntegrityLow => "untrusted",
        < IntegrityMedium => "low",
        < IntegrityMediumPlus => "medium",
        < IntegrityHigh => "medium-plus",
        < IntegritySystem => "high",
        _ => "system",
    };
}

/// <summary>
/// Pure fail-closed password-field decision helpers (PA-278).
/// Kept free of UIA dependencies so every branch is directly unit-testable.
/// </summary>
public static class PasswordCheck
{
    /// <summary>
    /// Verifies that a write/typing target is definitively NOT a password field.
    /// - probe returns true  -> throws password_field_refused
    /// - probe returns false -> allowed
    /// - probe returns null (no focused element / ambiguous) or throws -> fails CLOSED with action_failed
    /// </summary>
    public static void EnsureNotPasswordForWrite(Func<bool?> probeIsPassword)
    {
        bool? result;
        try
        {
            result = probeIsPassword();
        }
        catch (DesktopHelperException)
        {
            throw;
        }
        catch
        {
            throw ErrorClassifier.CreatePasswordCheckUnavailableError();
        }

        if (result == true)
        {
            throw ErrorClassifier.CreatePasswordFieldRefusedError();
        }

        if (result != false)
        {
            throw ErrorClassifier.CreatePasswordCheckUnavailableError();
        }
    }

    /// <summary>
    /// Determines whether a control's value must be redacted when reading UI trees.
    /// Fails CLOSED: any exception or ambiguous result is treated as a password field.
    /// </summary>
    public static bool IsPasswordForReadRedaction(Func<bool?> probeIsPassword)
    {
        try
        {
            return probeIsPassword() != false;
        }
        catch
        {
            return true;
        }
    }
}
