using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Windows.Forms;

namespace PocketAgent.DesktopHelper;

/// <summary>
/// Per-monitor GDI screen capture with aspect-preserving scaling and byte-size cap (PA-278).
/// Never logs or persists frame bytes.
/// </summary>
public sealed class ScreenCapture
{
    private readonly DesktopStateChecker _state;

    public ScreenCapture(DesktopStateChecker state)
    {
        _state = state;
    }

    public DesktopScreenshotDto Capture(
        int? monitorIndex,
        string? format,
        int? quality,
        int? maxWidth,
        int? maxHeight)
    {
        _state.EnsureDesktopReady();

        Screen[] screens = Screen.AllScreens;
        if (screens.Length == 0)
        {
            throw new DesktopHelperException(
                DesktopErrorCodes.NotOnConsole,
                "No display monitors are available in this session.");
        }

        int resolvedIndex;
        Screen targetScreen;
        if (monitorIndex.HasValue)
        {
            if (monitorIndex.Value < 0 || monitorIndex.Value >= screens.Length)
            {
                throw new DesktopHelperException(
                    DesktopErrorCodes.InvalidInput,
                    $"Monitor index {monitorIndex.Value} is out of range (0..{screens.Length - 1}).");
            }
            resolvedIndex = monitorIndex.Value;
            targetScreen = screens[resolvedIndex];
        }
        else
        {
            targetScreen = Screen.PrimaryScreen ?? screens[0];
            resolvedIndex = Array.IndexOf(screens, targetScreen);
            if (resolvedIndex < 0) resolvedIndex = 0;
        }

        Rectangle bounds = targetScreen.Bounds;
        var (outW, outH, scale) = CoordinateMath.ComputeScaledDimensions(
            bounds.Width,
            bounds.Height,
            maxWidth,
            maxHeight);

        using var rawBitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb);
        try
        {
            using var g = Graphics.FromImage(rawBitmap);
            g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, bounds.Size, CopyPixelOperation.SourceCopy);
        }
        catch (Exception ex)
        {
            // Re-check desktop state so a concurrent lock/UAC transition reports secure_desktop cleanly.
            _state.EnsureDesktopReady();
            throw new DesktopHelperException(
                DesktopErrorCodes.ActionFailed,
                $"Screen capture failed: {ex.Message}");
        }

        Bitmap finalBitmap = rawBitmap;
        bool ownsScaled = false;
        if (outW != bounds.Width || outH != bounds.Height)
        {
            finalBitmap = new Bitmap(outW, outH, PixelFormat.Format24bppRgb);
            ownsScaled = true;
            using var sg = Graphics.FromImage(finalBitmap);
            sg.InterpolationMode = InterpolationMode.HighQualityBicubic;
            sg.PixelOffsetMode = PixelOffsetMode.HighQuality;
            sg.DrawImage(rawBitmap, 0, 0, outW, outH);
        }

        try
        {
            bool usePng = string.Equals(format, "png", StringComparison.OrdinalIgnoreCase);
            int jpegQuality = Math.Clamp(quality ?? DesktopContract.DefaultJpegQuality, 30, 95);

            byte[] encoded;
            string mediaType;
            if (usePng)
            {
                encoded = EncodePng(finalBitmap);
                mediaType = "image/png";
                if (encoded.Length > DesktopContract.MaxScreenshotBytes)
                {
                    // Fall back to JPEG if PNG exceeds the hard byte cap.
                    encoded = EncodeJpegWithCap(finalBitmap, jpegQuality);
                    mediaType = "image/jpeg";
                }
            }
            else
            {
                encoded = EncodeJpegWithCap(finalBitmap, jpegQuality);
                mediaType = "image/jpeg";
            }

            return new DesktopScreenshotDto(
                MediaType: mediaType,
                Data: Convert.ToBase64String(encoded),
                Width: finalBitmap.Width,
                Height: finalBitmap.Height,
                MonitorIndex: resolvedIndex,
                MonitorBounds: new DesktopBounds(bounds.Left, bounds.Top, bounds.Width, bounds.Height),
                Scale: scale,
                Bytes: encoded.Length,
                DpiAware: _state.IsDpiAwarePerMonitorV2);
        }
        finally
        {
            if (ownsScaled)
            {
                finalBitmap.Dispose();
            }
        }
    }

    private static byte[] EncodePng(Bitmap bmp)
    {
        using var ms = new MemoryStream();
        bmp.Save(ms, ImageFormat.Png);
        return ms.ToArray();
    }

    private static byte[] EncodeJpegWithCap(Bitmap bmp, int initialQuality)
    {
        ImageCodecInfo? jpegCodec = ImageCodecInfo
            .GetImageEncoders()
            .FirstOrDefault(c => c.FormatID == ImageFormat.Jpeg.Guid);

        if (jpegCodec is null)
        {
            return EncodePng(bmp);
        }

        int q = initialQuality;
        byte[] last = Array.Empty<byte>();
        while (q >= 30)
        {
            using var ms = new MemoryStream();
            using var encParams = new EncoderParameters(1);
            encParams.Param[0] = new EncoderParameter(Encoder.Quality, (long)q);
            bmp.Save(ms, jpegCodec, encParams);
            last = ms.ToArray();
            if (last.Length <= DesktopContract.MaxScreenshotBytes)
            {
                return last;
            }
            q -= 15;
        }
        return last;
    }
}
