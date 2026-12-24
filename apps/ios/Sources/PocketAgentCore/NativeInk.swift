import Foundation

/// Background mode used when rasterizing a PencilKit drawing to PNG.
public enum NativeInkBackground: String, Codable, Equatable, Hashable, Sendable {
    case white
    case transparent
}

/// Input policy for `PKCanvasView` inside the native PencilKit sheet.
public enum NativeInkDrawingPolicy: String, Codable, Equatable, Hashable, Sendable {
    case anyInput
    case pencilOnly
}

/// Validated request payload sent from JS (`openNativeInkSheet`) to Swift.
public struct NativeInkRequest: Codable, Equatable, Hashable, Sendable {
    public let requestId: String
    public let title: String?
    public let includeVectorStrokes: Bool
    public let scale: Double?
    public let background: NativeInkBackground
    public let canvasWidthPt: Double?
    public let canvasHeightPt: Double?
    public let drawingPolicy: NativeInkDrawingPolicy

    public init(
        requestId: String,
        title: String? = nil,
        includeVectorStrokes: Bool = true,
        scale: Double? = nil,
        background: NativeInkBackground = .white,
        canvasWidthPt: Double? = nil,
        canvasHeightPt: Double? = nil,
        drawingPolicy: NativeInkDrawingPolicy = .anyInput
    ) {
        self.requestId = requestId
        self.title = title
        self.includeVectorStrokes = includeVectorStrokes
        self.scale = scale
        self.background = background
        self.canvasWidthPt = canvasWidthPt
        self.canvasHeightPt = canvasHeightPt
        self.drawingPolicy = drawingPolicy
    }
}

/// Foundation-only rectangle in UIKit/PencilKit points (top-left origin).
public struct NativeInkRect: Codable, Equatable, Hashable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public var isEmpty: Bool {
        !x.isFinite || !y.isFinite || !width.isFinite || !height.isFinite || width <= 0 || height <= 0
    }

    public var maxX: Double { x + width }
    public var maxY: Double { y + height }
}

/// Foundation-only size in points.
public struct NativeInkSize: Codable, Equatable, Hashable, Sendable {
    public let width: Double
    public let height: Double

    public init(width: Double, height: Double) {
        self.width = width
        self.height = height
    }

    public var isValid: Bool {
        width.isFinite && height.isFinite && width > 0 && height > 0
    }
}

/// Computed crop box, export scale, and pixel dimensions for PNG rasterization.
public struct NativeInkExportPlan: Equatable, Hashable, Sendable {
    public let cropRect: NativeInkRect
    public let scale: Double
    public let widthPx: Int
    public let heightPx: Int

    public init(cropRect: NativeInkRect, scale: Double, widthPx: Int, heightPx: Int) {
        self.cropRect = cropRect
        self.scale = scale
        self.widthPx = widthPx
        self.heightPx = heightPx
    }
}

/// Single exported vector sample in both normalized `[0, 1]` and raw canvas point spaces.
public struct NativeInkPoint: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let xPt: Double
    public let yPt: Double
    public let pressure: Double
    public let tiltX: Double
    public let tiltY: Double
    public let altitudeRad: Double
    public let azimuthRad: Double
    public let widthPt: Double
    public let opacity: Double
    public let tOffsetMs: Double

    public init(
        x: Double,
        y: Double,
        xPt: Double,
        yPt: Double,
        pressure: Double,
        tiltX: Double,
        tiltY: Double,
        altitudeRad: Double,
        azimuthRad: Double,
        widthPt: Double,
        opacity: Double,
        tOffsetMs: Double
    ) {
        self.x = x
        self.y = y
        self.xPt = xPt
        self.yPt = yPt
        self.pressure = pressure
        self.tiltX = tiltX
        self.tiltY = tiltY
        self.altitudeRad = altitudeRad
        self.azimuthRad = azimuthRad
        self.widthPt = widthPt
        self.opacity = opacity
        self.tOffsetMs = tOffsetMs
    }
}

/// Exported vector stroke metadata compatible with PocketAgent's ink-notebook format.
public struct NativeInkStroke: Codable, Equatable, Sendable {
    public let index: Int
    public let inkType: String
    public let mappedTool: String
    public let color: String
    public let opacity: Double
    public let baseWidthPt: Double
    public let createdAt: String
    public let points: [NativeInkPoint]

    public init(
        index: Int,
        inkType: String,
        mappedTool: String,
        color: String,
        opacity: Double,
        baseWidthPt: Double,
        createdAt: String,
        points: [NativeInkPoint]
    ) {
        self.index = index
        self.inkType = inkType
        self.mappedTool = mappedTool
        self.color = color
        self.opacity = opacity
        self.baseWidthPt = baseWidthPt
        self.createdAt = createdAt
        self.points = points
    }
}

/// Optional normalized vector stroke payload returned alongside the PNG.
public struct NativeInkVectorPayload: Codable, Equatable, Sendable {
    public let version: Int
    public let coordinateSpace: String
    public let canvasWidthPt: Double
    public let canvasHeightPt: Double
    public let boundsPt: NativeInkRect
    public let truncated: Bool
    public let strokes: [NativeInkStroke]

    public init(
        version: Int = 1,
        coordinateSpace: String = "normalized-0-1",
        canvasWidthPt: Double,
        canvasHeightPt: Double,
        boundsPt: NativeInkRect,
        truncated: Bool,
        strokes: [NativeInkStroke]
    ) {
        self.version = version
        self.coordinateSpace = coordinateSpace
        self.canvasWidthPt = canvasWidthPt
        self.canvasHeightPt = canvasHeightPt
        self.boundsPt = boundsPt
        self.truncated = truncated
        self.strokes = strokes
    }
}

/// Reason a native PencilKit sheet request completed without returning a PNG.
public enum NativeInkCancelReason: String, Codable, Equatable, Hashable, Sendable {
    case user
    case empty
    case unavailable
    case busy
    case dismissed
    case failed
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-ink-result')`.
public struct NativeInkResultPayload: Codable, Equatable, Sendable {
    public let requestId: String
    public let status: String
    public let reason: NativeInkCancelReason?
    public let pngBase64: String?
    public let mimeType: String?
    public let widthPx: Int?
    public let heightPx: Int?
    public let scale: Double?
    public let canvasWidthPt: Double?
    public let canvasHeightPt: Double?
    public let boundsPt: NativeInkRect?
    public let strokeCount: Int?
    public let pointCount: Int?
    public let exportDurationMs: Double?
    public let background: NativeInkBackground?
    public let createdAt: String?
    public let vector: NativeInkVectorPayload?

    public static func cancelled(
        requestId: String,
        reason: NativeInkCancelReason
    ) -> NativeInkResultPayload {
        NativeInkResultPayload(
            requestId: requestId,
            status: "cancelled",
            reason: reason,
            pngBase64: nil,
            mimeType: nil,
            widthPx: nil,
            heightPx: nil,
            scale: nil,
            canvasWidthPt: nil,
            canvasHeightPt: nil,
            boundsPt: nil,
            strokeCount: nil,
            pointCount: nil,
            exportDurationMs: nil,
            background: nil,
            createdAt: nil,
            vector: nil
        )
    }

    public static func done(
        requestId: String,
        pngBase64: String,
        widthPx: Int,
        heightPx: Int,
        scale: Double,
        canvasWidthPt: Double,
        canvasHeightPt: Double,
        boundsPt: NativeInkRect,
        strokeCount: Int,
        pointCount: Int,
        exportDurationMs: Double,
        background: NativeInkBackground,
        createdAt: String,
        vector: NativeInkVectorPayload?
    ) -> NativeInkResultPayload {
        NativeInkResultPayload(
            requestId: requestId,
            status: "done",
            reason: nil,
            pngBase64: pngBase64,
            mimeType: "image/png",
            widthPx: widthPx,
            heightPx: heightPx,
            scale: scale,
            canvasWidthPt: canvasWidthPt,
            canvasHeightPt: canvasHeightPt,
            boundsPt: boundsPt,
            strokeCount: strokeCount,
            pointCount: pointCount,
            exportDurationMs: exportDurationMs,
            background: background,
            createdAt: createdAt,
            vector: vector
        )
    }
}

/// Raw, toolkit-agnostic point sample fed into `NativeInkNormalizer` by `NativeInkExporter`.
public struct NativeInkRawPoint: Equatable, Sendable {
    public let xPt: Double
    public let yPt: Double
    public let force: Double
    public let altitudeRad: Double
    public let azimuthRad: Double
    public let widthPt: Double
    public let opacity: Double
    public let timeOffsetSec: Double

    public init(
        xPt: Double,
        yPt: Double,
        force: Double,
        altitudeRad: Double,
        azimuthRad: Double,
        widthPt: Double,
        opacity: Double,
        timeOffsetSec: Double
    ) {
        self.xPt = xPt
        self.yPt = yPt
        self.force = force
        self.altitudeRad = altitudeRad
        self.azimuthRad = azimuthRad
        self.widthPt = widthPt
        self.opacity = opacity
        self.timeOffsetSec = timeOffsetSec
    }
}

/// Raw, toolkit-agnostic stroke fed into `NativeInkNormalizer` by `NativeInkExporter`.
public struct NativeInkRawStroke: Equatable, Sendable {
    public let inkType: String
    public let red: Double
    public let green: Double
    public let blue: Double
    public let alpha: Double
    public let creationDate: Date
    public let points: [NativeInkRawPoint]

    public init(
        inkType: String,
        red: Double,
        green: Double,
        blue: Double,
        alpha: Double,
        creationDate: Date,
        points: [NativeInkRawPoint]
    ) {
        self.inkType = inkType
        self.red = red
        self.green = green
        self.blue = blue
        self.alpha = alpha
        self.creationDate = creationDate
        self.points = points
    }
}

/// Validation limits matching `packages/protocol/src/ink-notebook.ts`.
public enum NativeInkLimits {
    public static let maxRequestIDLength = 128
    public static let maxTitleLength = 160
    public static let minScale = 1.0
    public static let maxScale = 3.0
    public static let minCanvasDimensionPt = 1.0
    public static let maxCanvasDimensionPt = 20_000.0
    public static let maxPixelDimension = 4_096
    public static let defaultPaddingPt = 16.0
    public static let defaultMinEdgePt = 64.0
    public static let maxPngBytes = 12 * 1024 * 1024
    public static let maxStrokes = 5_000
    public static let maxPointsPerStroke = 20_000
    public static let maxPressure = 2.0
    public static let maxOffsetMs = 86_400_000.0
}

public enum NativeInkRequestValidator {
    public static func isValidRequestID(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf8.count <= NativeInkLimits.maxRequestIDLength else {
            return false
        }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "_" || scalar == "." || scalar == ":" || scalar == "-"
        }
    }

    public static func normalizeTitle(_ raw: String?) throws -> String? {
        guard let raw else { return nil }
        guard raw.rangeOfCharacter(from: .controlCharacters) == nil,
              raw.rangeOfCharacter(from: .newlines) == nil else {
            throw BridgeMessageError.invalidField("title")
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard trimmed.count <= NativeInkLimits.maxTitleLength else {
            throw BridgeMessageError.invalidField("title")
        }
        return trimmed
    }

    public static func normalizeScale(_ raw: Double?) throws -> Double? {
        guard let raw else { return nil }
        guard raw.isFinite, raw > 0 else {
            throw BridgeMessageError.invalidField("scale")
        }
        return min(max(raw, NativeInkLimits.minScale), NativeInkLimits.maxScale)
    }

    public static func normalizeDimension(_ raw: Double?, field: String) throws -> Double? {
        guard let raw else { return nil }
        guard raw.isFinite,
              raw >= NativeInkLimits.minCanvasDimensionPt,
              raw <= NativeInkLimits.maxCanvasDimensionPt else {
            throw BridgeMessageError.invalidField(field)
        }
        return raw
    }
}

public enum NativeInkExportGeometry {
    /// Computes a padded, pixel-capped export rectangle and scale for a non-empty drawing.
    public static func computeExportPlan(
        drawingBounds: NativeInkRect,
        canvasSize: NativeInkSize,
        paddingPt: Double = NativeInkLimits.defaultPaddingPt,
        minEdgePt: Double = NativeInkLimits.defaultMinEdgePt,
        maxPixelDimension: Int = NativeInkLimits.maxPixelDimension,
        requestedScale: Double? = nil,
        displayScale: Double = 2.0
    ) -> NativeInkExportPlan? {
        guard !drawingBounds.isEmpty, maxPixelDimension > 0 else { return nil }

        let safePadding = paddingPt.isFinite && paddingPt >= 0 ? paddingPt : 0
        let safeMinEdge = minEdgePt.isFinite && minEdgePt > 0 ? minEdgePt : 1
        let safeDisplay = displayScale.isFinite && displayScale > 0 ? displayScale : 2.0

        var x = drawingBounds.x - safePadding
        var y = drawingBounds.y - safePadding
        var width = drawingBounds.width + safePadding * 2
        var height = drawingBounds.height + safePadding * 2

        if width < safeMinEdge {
            let delta = (safeMinEdge - width) / 2
            x -= delta
            width = safeMinEdge
        }
        if height < safeMinEdge {
            let delta = (safeMinEdge - height) / 2
            y -= delta
            height = safeMinEdge
        }

        if canvasSize.isValid {
            // Keep export inside [0, canvasSize] unless a stroke itself spilled beyond the edge.
            let limitMinX = min(0, drawingBounds.x)
            let limitMinY = min(0, drawingBounds.y)
            let limitMaxX = max(canvasSize.width, drawingBounds.maxX)
            let limitMaxY = max(canvasSize.height, drawingBounds.maxY)

            let clampedX = max(limitMinX, x)
            let clampedY = max(limitMinY, y)
            let clampedMaxX = min(limitMaxX, x + width)
            let clampedMaxY = min(limitMaxY, y + height)

            x = clampedX
            y = clampedY
            width = max(1, clampedMaxX - clampedX)
            height = max(1, clampedMaxY - clampedY)
        }

        let cropRect = NativeInkRect(
            x: NativeInkNormalizer.round(x, places: 2),
            y: NativeInkNormalizer.round(y, places: 2),
            width: NativeInkNormalizer.round(width, places: 2),
            height: NativeInkNormalizer.round(height, places: 2)
        )
        guard !cropRect.isEmpty else { return nil }

        let desiredScale = requestedScale ?? max(safeDisplay, 2.0)
        let clampedScale = min(max(desiredScale, NativeInkLimits.minScale), NativeInkLimits.maxScale)
        let longestPt = max(cropRect.width, cropRect.height)
        let effectiveScale = min(clampedScale, Double(maxPixelDimension) / longestPt)
        let widthPx = min(maxPixelDimension, max(1, Int((cropRect.width * effectiveScale).rounded())))
        let heightPx = min(maxPixelDimension, max(1, Int((cropRect.height * effectiveScale).rounded())))

        return NativeInkExportPlan(
            cropRect: cropRect,
            scale: NativeInkNormalizer.round(effectiveScale, places: 3),
            widthPx: widthPx,
            heightPx: heightPx
        )
    }
}

public enum NativeInkNormalizer {
    private static let halfPi = Double.pi / 2.0
    private static let radToDeg = 180.0 / Double.pi
    private static let epsilon = 1e-6

    /// Converts UIKit/PencilKit spherical angles (`altitude` in `[0, pi/2]`, `azimuth` from `+x`
    /// toward `+y`) into W3C Pointer Events `tiltX`/`tiltY` degrees in `[-90, 90]`.
    public static func altitudeAzimuthToTiltDegrees(
        altitudeRad: Double,
        azimuthRad: Double
    ) -> (tiltX: Double, tiltY: Double) {
        guard altitudeRad.isFinite, azimuthRad.isFinite else { return (0, 0) }
        let altitude = min(max(altitudeRad, 0), halfPi)
        if altitude >= halfPi - epsilon {
            return (0, 0)
        }
        let cosA = cos(azimuthRad)
        let sinA = sin(azimuthRad)
        if altitude <= epsilon {
            let tx: Double = abs(cosA) <= epsilon ? 0 : (cosA > 0 ? 90 : -90)
            let ty: Double = abs(sinA) <= epsilon ? 0 : (sinA > 0 ? 90 : -90)
            return (tx, ty)
        }
        let tanAlt = tan(altitude)
        let tiltX = min(max(atan(cosA / tanAlt) * radToDeg, -90), 90)
        let tiltY = min(max(atan(sinA / tanAlt) * radToDeg, -90), 90)
        return (round(tiltX, places: 2), round(tiltY, places: 2))
    }

    public static func normalizeHexColor(
        red: Double,
        green: Double,
        blue: Double,
        alpha: Double
    ) -> (hex: String, opacity: Double) {
        func channel(_ v: Double) -> Int {
            guard v.isFinite else { return 0 }
            return Int((min(max(v, 0), 1) * 255.0).rounded())
        }
        let hex = String(format: "#%02x%02x%02x", channel(red), channel(green), channel(blue))
        let safeAlpha = alpha.isFinite ? min(max(alpha, 0), 1) : 1
        return (hex, round(safeAlpha, places: 3))
    }

    public static func mapInkType(_ raw: String) -> (inkType: String, mappedTool: String) {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normalized = lower.isEmpty ? "pen" : lower
        let mappedTool = normalized == "marker" ? "highlighter" : "pen"
        return (normalized, mappedTool)
    }

    public static func formatISO8601(_ date: Date) -> String {
        Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(date)
    }

    public static func normalize(
        strokes rawStrokes: [NativeInkRawStroke],
        canvasSize: NativeInkSize,
        boundsPt: NativeInkRect,
        maxStrokes: Int = NativeInkLimits.maxStrokes,
        maxPointsPerStroke: Int = NativeInkLimits.maxPointsPerStroke
    ) -> (vector: NativeInkVectorPayload, totalPoints: Int) {
        let refWidth = canvasSize.isValid ? canvasSize.width : max(boundsPt.width, 1)
        let refHeight = canvasSize.isValid ? canvasSize.height : max(boundsPt.height, 1)
        let refOriginX = canvasSize.isValid ? 0.0 : boundsPt.x
        let refOriginY = canvasSize.isValid ? 0.0 : boundsPt.y

        let strokeCap = max(0, maxStrokes)
        let pointCap = max(0, maxPointsPerStroke)
        var truncated = rawStrokes.count > strokeCap
        var exportedStrokes: [NativeInkStroke] = []
        exportedStrokes.reserveCapacity(min(rawStrokes.count, strokeCap))
        var totalPoints = 0

        for rawStroke in rawStrokes.prefix(strokeCap) {
            guard !rawStroke.points.isEmpty else { continue }
            if rawStroke.points.count > pointCap {
                truncated = true
            }
            let slicedPoints = rawStroke.points.prefix(pointCap)
            let (inkType, mappedTool) = mapInkType(rawStroke.inkType)
            let (hex, strokeOpacity) = normalizeHexColor(
                red: rawStroke.red,
                green: rawStroke.green,
                blue: rawStroke.blue,
                alpha: rawStroke.alpha
            )

            var points: [NativeInkPoint] = []
            points.reserveCapacity(slicedPoints.count)
            var widthSum = 0.0
            var firstOffsetSec: Double?

            for pt in slicedPoints {
                guard pt.xPt.isFinite, pt.yPt.isFinite else { continue }
                let safeTime = pt.timeOffsetSec.isFinite ? pt.timeOffsetSec : (firstOffsetSec ?? 0)
                if firstOffsetSec == nil {
                    firstOffsetSec = safeTime
                }
                let offsetMs = min(
                    max((safeTime - (firstOffsetSec ?? 0)) * 1000.0, 0),
                    NativeInkLimits.maxOffsetMs
                )
                let normX = min(max((pt.xPt - refOriginX) / refWidth, 0), 1)
                let normY = min(max((pt.yPt - refOriginY) / refHeight, 0), 1)
                let pressure = pt.force.isFinite
                    ? min(max(pt.force, 0), NativeInkLimits.maxPressure)
                    : 0.5
                let (tiltX, tiltY) = altitudeAzimuthToTiltDegrees(
                    altitudeRad: pt.altitudeRad,
                    azimuthRad: pt.azimuthRad
                )
                let safeAlt = pt.altitudeRad.isFinite ? min(max(pt.altitudeRad, 0), halfPi) : 0
                let safeAz = pt.azimuthRad.isFinite ? pt.azimuthRad : 0
                let safeWidth = pt.widthPt.isFinite && pt.widthPt > 0 ? min(pt.widthPt, 256) : 2.0
                let safeOpacity = pt.opacity.isFinite ? min(max(pt.opacity, 0), 1) : 1.0
                widthSum += safeWidth

                points.append(NativeInkPoint(
                    x: round(normX, places: 5),
                    y: round(normY, places: 5),
                    xPt: round(pt.xPt, places: 2),
                    yPt: round(pt.yPt, places: 2),
                    pressure: round(pressure, places: 3),
                    tiltX: tiltX,
                    tiltY: tiltY,
                    altitudeRad: round(safeAlt, places: 4),
                    azimuthRad: round(safeAz, places: 4),
                    widthPt: round(safeWidth, places: 2),
                    opacity: round(safeOpacity, places: 3),
                    tOffsetMs: round(offsetMs, places: 1)
                ))
            }

            guard !points.isEmpty else { continue }
            totalPoints += points.count
            let avgWidth = round(max(0.5, min(widthSum / Double(points.count), 256)), places: 2)
            let effectiveOpacity = strokeOpacity > 0 ? strokeOpacity : 1.0

            exportedStrokes.append(NativeInkStroke(
                index: exportedStrokes.count,
                inkType: inkType,
                mappedTool: mappedTool,
                color: hex,
                opacity: effectiveOpacity,
                baseWidthPt: avgWidth,
                createdAt: formatISO8601(rawStroke.creationDate),
                points: points
            ))
        }

        let normalizedBounds = NativeInkRect(
            x: round(boundsPt.x, places: 2),
            y: round(boundsPt.y, places: 2),
            width: round(boundsPt.width, places: 2),
            height: round(boundsPt.height, places: 2)
        )
        let payload = NativeInkVectorPayload(
            version: 1,
            coordinateSpace: "normalized-0-1",
            canvasWidthPt: round(refWidth, places: 2),
            canvasHeightPt: round(refHeight, places: 2),
            boundsPt: normalizedBounds,
            truncated: truncated,
            strokes: exportedStrokes
        )
        return (payload, totalPoints)
    }

    public static func round(_ value: Double, places: Int) -> Double {
        guard value.isFinite else { return 0 }
        let factor = pow(10.0, Double(places))
        let rounded = (value * factor).rounded() / factor
        return rounded == 0 ? 0 : rounded
    }
}
