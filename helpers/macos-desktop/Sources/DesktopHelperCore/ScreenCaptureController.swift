import Foundation

#if os(macOS)
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
#endif

/// Protocol abstracting screen capture for unit testing `McpToolDispatcher`.
public protocol ScreenCapturing: Sendable {
    func capture(
        monitor: Int?,
        format: String?,
        quality: Int?,
        maxWidth: Int?,
        maxHeight: Int?
    ) async throws -> DesktopScreenshotDto
}

#if os(macOS)
/// ScreenCaptureKit-based, Retina-aware per-display screenshot capture (PA-279).
///
/// Privacy invariant: frames are held in memory only, returned once over stdio
/// to the parent server, and NEVER written to disk or logged.
public final class ScreenCaptureController: ScreenCapturing, @unchecked Sendable {
    private let sessionState: SessionStateProviding

    public init(sessionState: SessionStateProviding) {
        self.sessionState = sessionState
    }

    public func capture(
        monitor: Int?,
        format: String?,
        quality: Int?,
        maxWidth: Int?,
        maxHeight: Int?
    ) async throws -> DesktopScreenshotDto {
        try sessionState.requireReady(for: .screenCapture)

        let shareable: SCShareableContent
        do {
            shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        } catch {
            // Re-check TCC preflight in case permission was revoked between checks.
            try sessionState.requireReady(for: .screenCapture)
            throw DesktopHelperError(
                code: DesktopErrorCodes.actionFailed,
                message: "ScreenCaptureKit failed to enumerate displays: \(error.localizedDescription)"
            )
        }

        let displays = shareable.displays
        guard !displays.isEmpty else {
            throw DesktopHelperError(
                code: DesktopErrorCodes.displayAsleep,
                message: "No active macOS displays are available to capture.",
                hint: "Wake the display or connect a display / virtual display."
            )
        }

        let mainDisplayId = CGMainDisplayID()
        // Order displays so index 0 is the primary display when present,
        // matching the contract ("omit or 0 captures primary").
        let ordered = displays.sorted { a, b in
            if a.displayID == mainDisplayId { return true }
            if b.displayID == mainDisplayId { return false }
            return a.displayID < b.displayID
        }

        let index: Int
        if let requested = monitor {
            guard requested >= 0, requested < ordered.count else {
                throw DesktopHelperError(
                    code: DesktopErrorCodes.invalidInput,
                    message: "Monitor index \(requested) is out of range (0..\(ordered.count - 1))."
                )
            }
            index = requested
        } else {
            index = 0
        }

        let display = ordered[index]
        if MacSessionProbe.isDisplayAsleep(display.displayID) {
            throw DesktopHelperError(
                code: DesktopErrorCodes.displayAsleep,
                message: "Monitor \(index) is asleep and cannot be captured.",
                hint: "Wake the display or install the LaunchAgent with --keep-awake."
            )
        }

        let cgBounds = CGDisplayBounds(display.displayID)
        let monitorBounds = DesktopBounds(
            x: Int(cgBounds.origin.x.rounded()),
            y: Int(cgBounds.origin.y.rounded()),
            width: max(1, Int(cgBounds.size.width.rounded())),
            height: max(1, Int(cgBounds.size.height.rounded()))
        )

        let backingScale = Self.backingScaleFactor(for: display.displayID, fallbackWidth: display.width, pointWidth: monitorBounds.width)
        let plan = CoordinateMath.planScreenshotCapture(
            monitorBounds: monitorBounds,
            backingScaleFactor: backingScale,
            requestedMaxWidth: maxWidth,
            requestedMaxHeight: maxHeight
        )

        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.width = plan.outputWidth
        config.height = plan.outputHeight
        config.showsCursor = true
        config.scalesToFit = true
        config.pixelFormat = kCVPixelFormatType_32BGRA

        let cgImage: CGImage
        do {
            if #available(macOS 14.0, *) {
                cgImage = try await SCScreenshotManager.captureImage(
                    contentFilter: filter,
                    configuration: config
                )
            } else {
                cgImage = try await captureSingleFrameWithSCStream(
                    filter: filter,
                    configuration: config
                )
            }
        } catch let err as DesktopHelperError {
            throw err
        } catch {
            try sessionState.requireReady(for: .screenCapture)
            throw DesktopHelperError(
                code: DesktopErrorCodes.actionFailed,
                message: "ScreenCaptureKit frame capture failed: \(error.localizedDescription)"
            )
        }

        let wantPng = (format?.lowercased() == "png")
        let requestedQuality = CoordinateMath.clampInt(
            quality ?? DesktopContract.defaultJpegQuality,
            min: 30,
            max: 95
        )

        let encoded = try Self.encodeCappedImage(
            cgImage,
            preferPng: wantPng,
            quality: requestedQuality,
            maxBytes: DesktopContract.maxScreenshotBytes
        )

        let actualWidth = cgImage.width
        let actualHeight = cgImage.height
        let actualScale = Double(actualWidth) / Double(monitorBounds.width)

        return DesktopScreenshotDto(
            mediaType: encoded.mediaType,
            data: encoded.data.base64EncodedString(),
            width: actualWidth,
            height: actualHeight,
            monitorIndex: index,
            monitorBounds: monitorBounds,
            scale: actualScale,
            bytes: encoded.data.count,
            dpiAware: true
        )
    }

    private static func backingScaleFactor(
        for displayId: CGDirectDisplayID,
        fallbackWidth: Int,
        pointWidth: Int
    ) -> Double {
        if let mode = CGDisplayCopyDisplayMode(displayId), mode.width > 0 {
            let ratio = Double(mode.pixelWidth) / Double(mode.width)
            if ratio.isFinite && ratio > 0 {
                return ratio
            }
        }
        if pointWidth > 0 && fallbackWidth > 0 {
            let ratio = Double(fallbackWidth) / Double(pointWidth)
            if ratio.isFinite && ratio > 0 {
                return ratio
            }
        }
        return 1.0
    }

    private static func encodeCappedImage(
        _ image: CGImage,
        preferPng: Bool,
        quality: Int,
        maxBytes: Int
    ) throws -> (data: Data, mediaType: String) {
        if preferPng {
            if let png = encodeImage(image, utType: UTType.png.identifier as CFString, jpegQuality: nil),
               png.count <= maxBytes {
                return (png, "image/png")
            }
        }

        var qualities: [Int] = [quality]
        for fallback in [75, 60, 45, 30] where fallback < quality {
            qualities.append(fallback)
        }

        var lastData: Data?
        for q in qualities {
            if let jpeg = encodeImage(
                image,
                utType: UTType.jpeg.identifier as CFString,
                jpegQuality: Double(q) / 100.0
            ) {
                lastData = jpeg
                if jpeg.count <= maxBytes {
                    return (jpeg, "image/jpeg")
                }
            }
        }

        if let data = lastData {
            return (data, "image/jpeg")
        }

        throw DesktopHelperError(
            code: DesktopErrorCodes.actionFailed,
            message: "Failed to encode captured screenshot image."
        )
    }

    private static func encodeImage(
        _ image: CGImage,
        utType: CFString,
        jpegQuality: Double?
    ) -> Data? {
        let outData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(outData, utType, 1, nil) else {
            return nil
        }
        let options: CFDictionary?
        if let jpegQuality {
            options = [kCGImageDestinationLossyCompressionQuality: jpegQuality] as CFDictionary
        } else {
            options = nil
        }
        CGImageDestinationAddImage(dest, image, options)
        guard CGImageDestinationFinalize(dest) else {
            return nil
        }
        return outData as Data
    }

    /// macOS 13 fallback using a one-shot `SCStream` when `SCScreenshotManager`
    /// (macOS 14+) is not available.
    private func captureSingleFrameWithSCStream(
        filter: SCContentFilter,
        configuration: SCStreamConfiguration
    ) async throws -> CGImage {
        let queue = DispatchQueue(label: "com.pocketagent.desktophelper.screencapture")
        let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)

        let image: CGImage = try await withCheckedThrowingContinuation { continuation in
            let output = SingleFrameStreamOutput(continuation: continuation)
            do {
                try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: queue)
            } catch {
                output.fail(error)
                return
            }

            // Timeout guard so a stalled stream never hangs the helper forever.
            queue.asyncAfter(deadline: .now() + 5.0) {
                output.fail(
                    DesktopHelperError(
                        code: DesktopErrorCodes.actionFailed,
                        message: "Timed out waiting for ScreenCaptureKit frame."
                    )
                )
            }

            stream.startCapture { startError in
                if let startError {
                    output.fail(startError)
                }
            }
        }

        try? await stream.stopCapture()
        return image
    }
}

private final class SingleFrameStreamOutput: NSObject, SCStreamOutput, @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<CGImage, Error>?
    private let ciContext = CIContext(options: nil)

    init(continuation: CheckedContinuation<CGImage, Error>) {
        self.continuation = continuation
    }

    func fail(_ error: Error) {
        lock.lock()
        let cont = continuation
        continuation = nil
        lock.unlock()
        cont?.resume(throwing: error)
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen,
              CMSampleBufferIsValid(sampleBuffer),
              let imageBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return
        }

        let ciImage = CIImage(cvImageBuffer: imageBuffer)
        guard let cgImage = ciContext.createCGImage(ciImage, from: ciImage.extent) else {
            return
        }

        lock.lock()
        let cont = continuation
        continuation = nil
        lock.unlock()
        cont?.resume(returning: cgImage)
    }
}
#endif
