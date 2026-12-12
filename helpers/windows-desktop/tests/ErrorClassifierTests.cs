using Xunit;

namespace PocketAgent.DesktopHelper.Tests;

public sealed class ErrorClassifierTests
{
    [Fact]
    public void ClassifyDesktopState_ReadyWhenPerMonitorV2OnConsoleDefaultDesktop()
    {
        var snap = new DesktopEnvironmentSnapshot(
            DpiAwarePerMonitorV2: true,
            ProcessSessionId: 1,
            ActiveConsoleSessionId: 1,
            WtsConnectState: ErrorClassifier.WtsActive,
            OpenInputDesktopSucceeded: true,
            OpenInputDesktopError: 0,
            InputDesktopName: "Default",
            ThreadDesktopName: "Default");

        var verdict = ErrorClassifier.ClassifyDesktopState(snap);
        Assert.True(verdict.Ready);
        Assert.Equal("ready", verdict.CapabilityState);
        Assert.Null(verdict.ErrorCode);
    }

    [Fact]
    public void ClassifyDesktopState_ReportsDpiUnawareFirst()
    {
        var snap = new DesktopEnvironmentSnapshot(
            DpiAwarePerMonitorV2: false,
            ProcessSessionId: 1,
            ActiveConsoleSessionId: 1,
            WtsConnectState: ErrorClassifier.WtsActive,
            OpenInputDesktopSucceeded: true,
            OpenInputDesktopError: 0,
            InputDesktopName: "Default",
            ThreadDesktopName: "Default");

        var verdict = ErrorClassifier.ClassifyDesktopState(snap);
        Assert.False(verdict.Ready);
        Assert.Equal(DesktopErrorCodes.DpiUnaware, verdict.ErrorCode);
    }

    [Fact]
    public void ClassifyDesktopState_ReportsNotOnConsoleInSessionZero()
    {
        var snap = new DesktopEnvironmentSnapshot(
            DpiAwarePerMonitorV2: true,
            ProcessSessionId: 0,
            ActiveConsoleSessionId: 1,
            WtsConnectState: ErrorClassifier.WtsDisconnected,
            OpenInputDesktopSucceeded: false,
            OpenInputDesktopError: 5,
            InputDesktopName: null,
            ThreadDesktopName: null);

        var verdict = ErrorClassifier.ClassifyDesktopState(snap);
        Assert.False(verdict.Ready);
        Assert.Equal("not-on-console", verdict.CapabilityState);
        Assert.Equal(DesktopErrorCodes.NotOnConsole, verdict.ErrorCode);
    }

    [Fact]
    public void ClassifyDesktopState_ReportsSessionDisconnectedWithReturnToConsoleHint()
    {
        var snap = new DesktopEnvironmentSnapshot(
            DpiAwarePerMonitorV2: true,
            ProcessSessionId: 2,
            ActiveConsoleSessionId: 1,
            WtsConnectState: ErrorClassifier.WtsDisconnected,
            OpenInputDesktopSucceeded: false,
            OpenInputDesktopError: 5,
            InputDesktopName: null,
            ThreadDesktopName: "Default");

        var verdict = ErrorClassifier.ClassifyDesktopState(snap);
        Assert.False(verdict.Ready);
        Assert.Equal("disconnected", verdict.CapabilityState);
        Assert.Equal(DesktopErrorCodes.SessionDisconnected, verdict.ErrorCode);
        Assert.Contains("Return to console", verdict.Hint);
    }

    [Fact]
    public void ClassifyDesktopState_ReportsSecureDesktopWhenOpenInputDesktopFailsOrWinlogon()
    {
        var failedOpen = new DesktopEnvironmentSnapshot(
            DpiAwarePerMonitorV2: true,
            ProcessSessionId: 1,
            ActiveConsoleSessionId: 1,
            WtsConnectState: ErrorClassifier.WtsActive,
            OpenInputDesktopSucceeded: false,
            OpenInputDesktopError: ErrorClassifier.Win32ErrorAccessDenied,
            InputDesktopName: null,
            ThreadDesktopName: "Default");

        var v1 = ErrorClassifier.ClassifyDesktopState(failedOpen);
        Assert.False(v1.Ready);
        Assert.Equal("secure-desktop", v1.CapabilityState);
        Assert.Equal(DesktopErrorCodes.SecureDesktop, v1.ErrorCode);

        var winlogon = failedOpen with { OpenInputDesktopSucceeded = true, InputDesktopName = "Winlogon" };
        var v2 = ErrorClassifier.ClassifyDesktopState(winlogon);
        Assert.False(v2.Ready);
        Assert.Equal(DesktopErrorCodes.SecureDesktop, v2.ErrorCode);
    }

    [Fact]
    public void IsTargetElevated_DetectsHigherIntegrityAndAccessDenied()
    {
        Assert.False(ErrorClassifier.IsTargetElevated(ErrorClassifier.IntegrityMedium, ErrorClassifier.IntegrityMedium, null));
        Assert.False(ErrorClassifier.IsTargetElevated(ErrorClassifier.IntegrityMedium, ErrorClassifier.IntegrityLow, null));
        Assert.True(ErrorClassifier.IsTargetElevated(ErrorClassifier.IntegrityMedium, ErrorClassifier.IntegrityHigh, null));
        Assert.True(ErrorClassifier.IsTargetElevated(ErrorClassifier.IntegrityMedium, ErrorClassifier.IntegritySystem, null));
        Assert.True(ErrorClassifier.IsTargetElevated(ErrorClassifier.IntegrityMedium, null, ErrorClassifier.Win32ErrorAccessDenied));
    }

    [Fact]
    public void PasswordCheck_EnsureNotPasswordForWrite_AllowsOnlyExplicitFalseAndFailsClosedOtherwise()
    {
        // Explicit false -> allowed.
        PasswordCheck.EnsureNotPasswordForWrite(() => false);

        // Explicit true -> password_field_refused.
        var pwEx = Assert.Throws<DesktopHelperException>(() => PasswordCheck.EnsureNotPasswordForWrite(() => true));
        Assert.Equal(DesktopErrorCodes.PasswordFieldRefused, pwEx.Code);

        // Null / no focused element -> fails closed with action_failed.
        var nullEx = Assert.Throws<DesktopHelperException>(() => PasswordCheck.EnsureNotPasswordForWrite(() => null));
        Assert.Equal(DesktopErrorCodes.ActionFailed, nullEx.Code);
        Assert.Contains("password field", nullEx.Message);

        // Any unexpected UIA/COM exception -> fails closed with action_failed.
        var errEx = Assert.Throws<DesktopHelperException>(() =>
            PasswordCheck.EnsureNotPasswordForWrite(() => throw new System.InvalidOperationException("COM error")));
        Assert.Equal(DesktopErrorCodes.ActionFailed, errEx.Code);
        Assert.Contains("password field", errEx.Message);
    }

    [Fact]
    public void PasswordCheck_IsPasswordForReadRedaction_FailsClosedOnNullOrException()
    {
        Assert.False(PasswordCheck.IsPasswordForReadRedaction(() => false));
        Assert.True(PasswordCheck.IsPasswordForReadRedaction(() => true));
        Assert.True(PasswordCheck.IsPasswordForReadRedaction(() => null));
        Assert.True(PasswordCheck.IsPasswordForReadRedaction(() => throw new System.InvalidOperationException("UIA unavailable")));
    }

    [Fact]
    public void CreateTargetElevatedError_TruncatesLongWindowTitlesAndProcessNames()
    {
        string longTitle = new string('A', 250);
        var titleEx = ErrorClassifier.CreateTargetElevatedError(windowTitle: longTitle);
        Assert.Equal(DesktopErrorCodes.TargetElevated, titleEx.Code);
        Assert.DoesNotContain(longTitle, titleEx.Message);
        Assert.Contains(new string('A', ErrorClassifier.MaxErrorTargetLabelLength) + "...", titleEx.Message);

        string longProc = new string('p', 200);
        var procEx = ErrorClassifier.CreateTargetElevatedError(processName: longProc);
        Assert.Equal(DesktopErrorCodes.TargetElevated, procEx.Code);
        Assert.DoesNotContain(longProc, procEx.Message);
        Assert.Contains(new string('p', ErrorClassifier.MaxErrorTargetLabelLength) + "...", procEx.Message);
    }
}
