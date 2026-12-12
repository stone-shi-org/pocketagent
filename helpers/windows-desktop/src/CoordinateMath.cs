using System;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// Pure coordinate scaling, screenshot dimension clamping, and SendInput
/// virtual-desktop coordinate math (PA-278, finding J).
///
/// Kept free of Win32/GDI dependencies so every formula is unit-testable.
/// </summary>
public static class CoordinateMath
{
    /// <summary>
    /// Computes aspect-preserving screenshot dimensions clamped within maxWidth/maxHeight
    /// (which are themselves capped at DesktopContract.MaxScreenshotWidth/Height).
    /// Never upscales a smaller monitor.
    /// </summary>
    public static (int Width, int Height, double Scale) ComputeScaledDimensions(
        int sourceWidth,
        int sourceHeight,
        int? requestedMaxWidth = null,
        int? requestedMaxHeight = null)
    {
        if (sourceWidth <= 0) throw new ArgumentOutOfRangeException(nameof(sourceWidth));
        if (sourceHeight <= 0) throw new ArgumentOutOfRangeException(nameof(sourceHeight));

        int maxW = Math.Clamp(
            requestedMaxWidth ?? DesktopContract.MaxScreenshotWidth,
            160,
            DesktopContract.MaxScreenshotWidth);
        int maxH = Math.Clamp(
            requestedMaxHeight ?? DesktopContract.MaxScreenshotHeight,
            160,
            DesktopContract.MaxScreenshotHeight);

        double scaleW = (double)maxW / sourceWidth;
        double scaleH = (double)maxH / sourceHeight;
        double scale = Math.Min(1.0, Math.Min(scaleW, scaleH));

        int outW = Math.Max(1, (int)Math.Round(sourceWidth * scale));
        int outH = Math.Max(1, (int)Math.Round(sourceHeight * scale));
        double actualScale = (double)outW / sourceWidth;
        return (outW, outH, actualScale);
    }

    /// <summary>
    /// Converts a physical screen point (x, y) into the [0, 65535] normalized
    /// coordinate space required by SendInput with MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK.
    /// Supports multi-monitor layouts where secondary monitors have negative origin coordinates.
    /// </summary>
    public static (int NormalizedX, int NormalizedY) ToVirtualDesktopAbsolute(
        double screenX,
        double screenY,
        int virtualLeft,
        int virtualTop,
        int virtualWidth,
        int virtualHeight)
    {
        if (virtualWidth <= 0) throw new ArgumentOutOfRangeException(nameof(virtualWidth));
        if (virtualHeight <= 0) throw new ArgumentOutOfRangeException(nameof(virtualHeight));

        double denomX = Math.Max(1.0, virtualWidth - 1.0);
        double denomY = Math.Max(1.0, virtualHeight - 1.0);

        double clampedX = Math.Clamp(screenX, virtualLeft, virtualLeft + virtualWidth - 1);
        double clampedY = Math.Clamp(screenY, virtualTop, virtualTop + virtualHeight - 1);

        int dx = (int)Math.Round(((clampedX - virtualLeft) * 65535.0) / denomX);
        int dy = (int)Math.Round(((clampedY - virtualTop) * 65535.0) / denomY);
        return (Math.Clamp(dx, 0, 65535), Math.Clamp(dy, 0, 65535));
    }

    /// <summary>
    /// Maps a pixel coordinate inside a scaled screenshot back to physical virtual-desktop coordinates.
    /// Inverse of ComputeScaledDimensions + monitor origin offset.
    /// </summary>
    public static (int ScreenX, int ScreenY) ScreenshotPixelToScreen(
        double pixelX,
        double pixelY,
        DesktopBounds monitorBounds,
        double scale)
    {
        if (scale <= 0 || double.IsNaN(scale) || double.IsInfinity(scale))
            throw new ArgumentOutOfRangeException(nameof(scale));

        int sx = monitorBounds.X + (int)Math.Round(pixelX / scale);
        int sy = monitorBounds.Y + (int)Math.Round(pixelY / scale);
        return (sx, sy);
    }

    /// <summary>
    /// Converts scroll notches/pixels into Win32 WHEEL_DELTA (120 per notch).
    /// Positive deltaY in the cross-platform contract means scroll DOWN (like browser wheels),
    /// whereas Win32 MOUSEEVENTF_WHEEL uses negative values for scrolling down.
    /// </summary>
    public static int VerticalDeltaToWin32Wheel(double deltaY)
    {
        if (Math.Abs(deltaY) < 1e-9) return 0;
        // Treat small magnitudes (<= 20) as scroll notches; larger magnitudes as pixel deltas (~40px/notch).
        double notches = Math.Abs(deltaY) <= 20.0 ? deltaY : deltaY / 40.0;
        int win32 = (int)Math.Round(-notches * 120.0);
        return Math.Clamp(win32, -120 * 50, 120 * 50);
    }

    /// <summary>
    /// Converts horizontal scroll delta into Win32 MOUSEEVENTF_HWHEEL delta.
    /// Positive deltaX scrolls right (same sign as Win32 MOUSEEVENTF_HWHEEL).
    /// </summary>
    public static int HorizontalDeltaToWin32Wheel(double deltaX)
    {
        if (Math.Abs(deltaX) < 1e-9) return 0;
        double notches = Math.Abs(deltaX) <= 20.0 ? deltaX : deltaX / 40.0;
        int win32 = (int)Math.Round(notches * 120.0);
        return Math.Clamp(win32, -120 * 50, 120 * 50);
    }
}
