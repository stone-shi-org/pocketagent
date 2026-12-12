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
}
