using System;
using Xunit;

namespace PocketAgent.DesktopHelper.Tests;

public sealed class CoordinateMathTests
{
    [Fact]
    public void ComputeScaledDimensions_PreservesSmallerMonitorWithoutUpscaling()
    {
        var (w, h, scale) = CoordinateMath.ComputeScaledDimensions(1280, 800);
        Assert.Equal(1280, w);
        Assert.Equal(800, h);
        Assert.Equal(1.0, scale, precision: 5);
    }

    [Fact]
    public void ComputeScaledDimensions_Scales4KMonitorDownToMaxWidth()
    {
        var (w, h, scale) = CoordinateMath.ComputeScaledDimensions(3840, 2160);
        Assert.Equal(1280, w);
        Assert.Equal(720, h);
        Assert.Equal(1.0 / 3.0, scale, precision: 4);
    }

    [Fact]
    public void ComputeScaledDimensions_ClampsExcessiveCallerRequest()
    {
        var (w, h, _) = CoordinateMath.ComputeScaledDimensions(2560, 1440, 9999, 9999);
        Assert.Equal(DesktopContract.MaxScreenshotWidth, w);
        Assert.Equal(720, h);
    }

    [Fact]
    public void ToVirtualDesktopAbsolute_MapsCornersAndMultiMonitorNegativeOrigin()
    {
        // Primary 1920x1080 at (0,0) plus secondary 1920x1080 on the left at (-1920,0).
        var (leftX, topY) = CoordinateMath.ToVirtualDesktopAbsolute(-1920, 0, -1920, 0, 3840, 1080);
        Assert.Equal(0, leftX);
        Assert.Equal(0, topY);

        var (rightX, bottomY) = CoordinateMath.ToVirtualDesktopAbsolute(1919, 1079, -1920, 0, 3840, 1080);
        Assert.Equal(65535, rightX);
        Assert.Equal(65535, bottomY);
    }

    [Fact]
    public void ScreenshotPixelToScreen_InvertsScalingAndAddsMonitorOrigin()
    {
        var bounds = new DesktopBounds(-1920, 0, 1920, 1080);
        var (sx, sy) = CoordinateMath.ScreenshotPixelToScreen(640, 360, bounds, 1280.0 / 1920.0);
        Assert.Equal(-960, sx);
        Assert.Equal(540, sy);
    }

    [Fact]
    public void VerticalDeltaToWin32Wheel_InvertsSignForDownwardScroll()
    {
        // Positive deltaY = scroll down = negative Win32 WHEEL_DELTA.
        Assert.Equal(-360, CoordinateMath.VerticalDeltaToWin32Wheel(3));
        Assert.Equal(240, CoordinateMath.VerticalDeltaToWin32Wheel(-2));
        Assert.Equal(0, CoordinateMath.VerticalDeltaToWin32Wheel(0));
    }
}
