import Foundation
#if canImport(CoreFoundation)
import CoreFoundation
#endif

/// Hard safety caps for PA-355 native `PDFView` + `PencilKit` annotation layer
/// and Apple Pencil Pro gesture handoff.
public enum PdfInkLimits {
    public static let maxRequestIDLength = 128
    public static let maxTitleLength = 160
    public static let maxURLLength = 4096
    public static let maxFilenameLength = 200
    public static let maxVaultPathLength = 1024
    public static let maxOpaqueIDLength = 128
    /// Matches `MAX_INK_NOTEBOOK_PDF_BYTES` (50 MiB) in `packages/protocol/src/ink-notebook.ts`.
    public static let maxPdfBytes = 50 * 1024 * 1024
    public static let maxPages = 2_000
    public static let maxSeedPagesInBridge = 32
    public static let maxStrokesPerPage = NativeInkLimits.maxStrokes
    public static let maxPointsPerStroke = NativeInkLimits.maxPointsPerStroke
    public static let maxCropPngBytes = 4 * 1024 * 1024
    public static let maxCropPixelDimension = 2_048
    public static let maxExcerptChars = 4_000
    public static let maxRemarkChars = 4_000
    public static let minZoomScale = 0.25
    public static let maxZoomScale = 16.0
    public static let tempDirectoryName = "PocketAgentPdfInk"
    public static let orphanAgeSeconds: TimeInterval = 3600
}

// MARK: - Coordinate Geometry & Page Rotation / Zoom Transforms

/// A 2D point in either PDF user space (bottom-left origin, unrotated) or
/// displayed overlay/notebook point space (top-left origin, rotated/scaled).
public struct PdfPoint: Codable, Equatable, Hashable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}

/// A 2D point normalized to `[0, 1] × [0, 1]` relative to the displayed upright
/// page bounds (top-left origin: `(0, 0)` top-left, `(1, 1)` bottom-right).
public struct PdfNormalizedPoint: Codable, Equatable, Hashable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}

/// Pure, Foundation-only description of a `PDFPage`'s coordinate frame.
///
/// - `cropBox`: The page's unrotated PDF crop box in PDF user-space points
///   (bottom-left origin; `origin` may be non-zero on cropped PDFs such as arXiv papers).
/// - `rotationDegrees`: Clockwise display rotation from PDF `/Rotate`, normalized
///   to `0`, `90`, `180`, or `270`.
/// - `zoomScale`: Effective scale ratio between the overlay canvas points and
///   unscaled displayed PDF points (`1.0` when overlay bounds match displayed PDF points).
public struct PdfPageGeometry: Codable, Equatable, Hashable, Sendable {
    public let cropBox: NativeInkRect
    public let rotationDegrees: Int
    public let zoomScale: Double

    public init(
        cropBox: NativeInkRect,
        rotationDegrees: Int = 0,
        zoomScale: Double = 1.0
    ) {
        self.cropBox = cropBox
        self.rotationDegrees = Self.normalizeRotation(rotationDegrees)
        let clampedZoom = zoomScale.isFinite && zoomScale > 0
            ? min(max(zoomScale, PdfInkLimits.minZoomScale), PdfInkLimits.maxZoomScale)
            : 1.0
        self.zoomScale = clampedZoom
    }

    /// Normalizes an arbitrary degree angle into `{0, 90, 180, 270}` clockwise.
    public static func normalizeRotation(_ rawDegrees: Int) -> Int {
        let mod = ((rawDegrees % 360) + 360) % 360
        switch mod {
        case 45..<135: return 90
        case 135..<225: return 180
        case 225..<315: return 270
        default: return 0
        }
    }

    public var isValid: Bool {
        !cropBox.isEmpty && zoomScale.isFinite && zoomScale > 0
    }

    /// Upright displayed page dimensions in PDF points (1/72 in) after `/Rotate`,
    /// matching `pdf.js` `page.getViewport({ scale: 1 })` and `InkNotebookPageData`.
    public var displayedSizePt: NativeInkSize {
        switch rotationDegrees {
        case 90, 270:
            return NativeInkSize(width: cropBox.height, height: cropBox.width)
        default:
            return NativeInkSize(width: cropBox.width, height: cropBox.height)
        }
    }

    /// Overlay `PKCanvasView` size in UIKit points at the active `zoomScale`.
    public var overlayCanvasSizePt: NativeInkSize {
        let disp = displayedSizePt
        return NativeInkSize(
            width: disp.width * zoomScale,
            height: disp.height * zoomScale
        )
    }
}

/// Pure bidirectional coordinate conversions between:
/// 1. `PDFPage` raw user space (bottom-left origin, unrotated `cropBox`)
/// 2. PocketAgent normalized page space (`[0, 1] × [0, 1]`, top-left upright origin)
/// 3. `InkNotebookView` Schema v2 displayed PDF points (`[0, displayedW] × [0, displayedH]`, top-left upright)
/// 4. Per-page `PKCanvasView` overlay points (`[0, displayedW * zoom] × [0, displayedH * zoom]`, top-left upright)
public enum PdfInkCoordinateTransform {
    /// Converts a point in unrotated `PDFPage` user space (bottom-left origin)
    /// into upright displayed normalized `[0, 1]` coordinates (top-left origin).
    public static func pdfPointToNormalized(
        _ point: PdfPoint,
        geometry: PdfPageGeometry,
        clampToUnit: Bool = false
    ) -> PdfNormalizedPoint {
        guard geometry.isValid, point.x.isFinite, point.y.isFinite else {
            return PdfNormalizedPoint(x: 0, y: 0)
        }
        let u = (point.x - geometry.cropBox.x) / geometry.cropBox.width
        let v = (point.y - geometry.cropBox.y) / geometry.cropBox.height

        let nx: Double
        let ny: Double
        switch geometry.rotationDegrees {
        case 90:
            // Clockwise 90°: raw SW (0,0) -> NW (0,0); raw NW (0,1) -> NE (1,0).
            nx = v
            ny = u
        case 180:
            // Clockwise 180°: raw SE (1,0) -> NW (0,0); raw SW (0,0) -> NE (1,0).
            nx = 1.0 - u
            ny = v
        case 270:
            // Clockwise 270° (CCW 90°): raw NE (1,1) -> NW (0,0); raw SE (1,0) -> NE (1,0).
            nx = 1.0 - v
            ny = 1.0 - u
        default:
            // 0°: raw NW (0,1) -> NW (0,0); raw NE (1,1) -> NE (1,0).
            nx = u
            ny = 1.0 - v
        }

        if clampToUnit {
            return PdfNormalizedPoint(
                x: clamp(nx, min: 0, max: 1),
                y: clamp(ny, min: 0, max: 1)
            )
        }
        return PdfNormalizedPoint(
            x: clamp(nx, min: -1, max: 2),
            y: clamp(ny, min: -1, max: 2)
        )
    }

    /// Converts upright displayed normalized `[0, 1]` coordinates (top-left origin)
    /// back into unrotated `PDFPage` user space (bottom-left origin).
    public static func normalizedToPdfPoint(
        _ norm: PdfNormalizedPoint,
        geometry: PdfPageGeometry
    ) -> PdfPoint {
        guard geometry.isValid, norm.x.isFinite, norm.y.isFinite else {
            return PdfPoint(x: geometry.cropBox.x, y: geometry.cropBox.y)
        }
        let u: Double
        let v: Double
        switch geometry.rotationDegrees {
        case 90:
            u = norm.y
            v = norm.x
        case 180:
            u = 1.0 - norm.x
            v = norm.y
        case 270:
            u = 1.0 - norm.y
            v = 1.0 - norm.x
        default:
            u = norm.x
            v = 1.0 - norm.y
        }
        return PdfPoint(
            x: geometry.cropBox.x + u * geometry.cropBox.width,
            y: geometry.cropBox.y + v * geometry.cropBox.height
        )
    }

    /// Converts a point in the per-page overlay `PKCanvasView` (top-left upright
    /// coordinates at `geometry.zoomScale`) into normalized `[0, 1]` page space.
    public static func overlayPointToNormalized(
        _ point: PdfPoint,
        geometry: PdfPageGeometry,
        clampToUnit: Bool = true
    ) -> PdfNormalizedPoint {
        guard geometry.isValid, point.x.isFinite, point.y.isFinite else {
            return PdfNormalizedPoint(x: 0, y: 0)
        }
        let canvas = geometry.overlayCanvasSizePt
        guard canvas.isValid else { return PdfNormalizedPoint(x: 0, y: 0) }
        let nx = point.x / canvas.width
        let ny = point.y / canvas.height
        if clampToUnit {
            return PdfNormalizedPoint(x: clamp(nx, min: 0, max: 1), y: clamp(ny, min: 0, max: 1))
        }
        return PdfNormalizedPoint(x: clamp(nx, min: -1, max: 2), y: clamp(ny, min: -1, max: 2))
    }

    /// Converts normalized `[0, 1]` page coordinates into overlay `PKCanvasView`
    /// points at `geometry.zoomScale`.
    public static func normalizedToOverlayPoint(
        _ norm: PdfNormalizedPoint,
        geometry: PdfPageGeometry
    ) -> PdfPoint {
        guard geometry.isValid, norm.x.isFinite, norm.y.isFinite else {
            return PdfPoint(x: 0, y: 0)
        }
        let canvas = geometry.overlayCanvasSizePt
        return PdfPoint(x: norm.x * canvas.width, y: norm.y * canvas.height)
    }

    /// Converts an overlay `PKCanvasView` point directly into raw `PDFPage` user space.
    public static func overlayPointToPdfPoint(
        _ point: PdfPoint,
        geometry: PdfPageGeometry
    ) -> PdfPoint {
        let norm = overlayPointToNormalized(point, geometry: geometry, clampToUnit: false)
        return normalizedToPdfPoint(norm, geometry: geometry)
    }

    /// Converts a raw `PDFPage` user-space point directly into overlay `PKCanvasView` space.
    public static func pdfPointToOverlayPoint(
        _ point: PdfPoint,
        geometry: PdfPageGeometry
    ) -> PdfPoint {
        let norm = pdfPointToNormalized(point, geometry: geometry, clampToUnit: false)
        return normalizedToOverlayPoint(norm, geometry: geometry)
    }

    /// Converts normalized `[0, 1]` page space into `InkNotebookView` Schema v2
    /// displayed PDF points (`[0, displayedWidthPt] × [0, displayedHeightPt]`, top-left origin).
    public static func normalizedToInkNotebookPoint(
        _ norm: PdfNormalizedPoint,
        geometry: PdfPageGeometry
    ) -> PdfPoint {
        guard geometry.isValid, norm.x.isFinite, norm.y.isFinite else {
            return PdfPoint(x: 0, y: 0)
        }
        let disp = geometry.displayedSizePt
        return PdfPoint(
            x: NativeInkNormalizer.round(norm.x * disp.width, places: 2),
            y: NativeInkNormalizer.round(norm.y * disp.height, places: 2)
        )
    }

    /// Converts `InkNotebookView` Schema v2 displayed PDF points into normalized `[0, 1]` space.
    public static func inkNotebookPointToNormalized(
        _ point: PdfPoint,
        geometry: PdfPageGeometry,
        clampToUnit: Bool = true
    ) -> PdfNormalizedPoint {
        guard geometry.isValid, point.x.isFinite, point.y.isFinite else {
            return PdfNormalizedPoint(x: 0, y: 0)
        }
        let disp = geometry.displayedSizePt
        let nx = point.x / disp.width
        let ny = point.y / disp.height
        if clampToUnit {
            return PdfNormalizedPoint(x: clamp(nx, min: 0, max: 1), y: clamp(ny, min: 0, max: 1))
        }
        return PdfNormalizedPoint(x: clamp(nx, min: -1, max: 2), y: clamp(ny, min: -1, max: 2))
    }

    /// Converts an overlay-canvas stroke width (at `zoomScale`) into zoom-invariant PDF page points.
    public static func overlayStrokeWidthToPagePt(_ overlayWidthPt: Double, zoomScale: Double) -> Double {
        guard overlayWidthPt.isFinite, overlayWidthPt > 0 else { return 2.0 }
        let safeZoom = zoomScale.isFinite && zoomScale > 0 ? zoomScale : 1.0
        return NativeInkNormalizer.round(clamp(overlayWidthPt / safeZoom, min: 0.5, max: 256), places: 2)
    }

    /// Converts a zoom-invariant PDF page stroke width into overlay-canvas points at `zoomScale`.
    public static func pageStrokeWidthToOverlayPt(_ pageWidthPt: Double, zoomScale: Double) -> Double {
        guard pageWidthPt.isFinite, pageWidthPt > 0 else { return 2.0 }
        let safeZoom = zoomScale.isFinite && zoomScale > 0 ? zoomScale : 1.0
        return NativeInkNormalizer.round(clamp(pageWidthPt * safeZoom, min: 0.5, max: 512), places: 2)
    }

    /// Converts a normalized `[0, 1]` rectangle (top-left upright) into an axis-aligned
    /// rectangle in raw `PDFPage` user space (bottom-left, unrotated) for `PDFPage.selection(for:)`.
    public static func normalizedRectToPdfRect(
        _ rect: NativeInkRect,
        geometry: PdfPageGeometry
    ) -> NativeInkRect {
        guard geometry.isValid, !rect.isEmpty else {
            return NativeInkRect(x: geometry.cropBox.x, y: geometry.cropBox.y, width: 0, height: 0)
        }
        let corners = [
            PdfNormalizedPoint(x: rect.x, y: rect.y),
            PdfNormalizedPoint(x: rect.maxX, y: rect.y),
            PdfNormalizedPoint(x: rect.x, y: rect.maxY),
            PdfNormalizedPoint(x: rect.maxX, y: rect.maxY),
        ].map { normalizedToPdfPoint($0, geometry: geometry) }

        let minX = corners.map(\.x).min() ?? geometry.cropBox.x
        let maxX = corners.map(\.x).max() ?? geometry.cropBox.x
        let minY = corners.map(\.y).min() ?? geometry.cropBox.y
        let maxY = corners.map(\.y).max() ?? geometry.cropBox.y
        return NativeInkRect(
            x: NativeInkNormalizer.round(minX, places: 3),
            y: NativeInkNormalizer.round(minY, places: 3),
            width: NativeInkNormalizer.round(max(0, maxX - minX), places: 3),
            height: NativeInkNormalizer.round(max(0, maxY - minY), places: 3)
        )
    }

    /// Converts a raw `PDFPage` user-space rectangle (bottom-left, unrotated) into
    /// an upright normalized `[0, 1]` rectangle (top-left origin).
    public static func pdfRectToNormalizedRect(
        _ rect: NativeInkRect,
        geometry: PdfPageGeometry
    ) -> NativeInkRect {
        guard geometry.isValid, !rect.isEmpty else {
            return NativeInkRect(x: 0, y: 0, width: 0, height: 0)
        }
        let corners = [
            PdfPoint(x: rect.x, y: rect.y),
            PdfPoint(x: rect.maxX, y: rect.y),
            PdfPoint(x: rect.x, y: rect.maxY),
            PdfPoint(x: rect.maxX, y: rect.maxY),
        ].map { pdfPointToNormalized($0, geometry: geometry, clampToUnit: true) }

        let minX = corners.map(\.x).min() ?? 0
        let maxX = corners.map(\.x).max() ?? 0
        let minY = corners.map(\.y).min() ?? 0
        let maxY = corners.map(\.y).max() ?? 0
        return NativeInkRect(
            x: NativeInkNormalizer.round(minX, places: 5),
            y: NativeInkNormalizer.round(minY, places: 5),
            width: NativeInkNormalizer.round(max(0, maxX - minX), places: 5),
            height: NativeInkNormalizer.round(max(0, maxY - minY), places: 5)
        )
    }

    /// Expands a normalized region rectangle by `paddingNormalized` (clamped inside `[0, 1]`)
    /// so circled-region crops include readable margin context around formulas or diagrams.
    public static func expandNormalizedRegion(
        _ rect: NativeInkRect,
        paddingNormalized: Double = 0.03,
        minEdgeNormalized: Double = 0.08
    ) -> NativeInkRect {
        let pad = paddingNormalized.isFinite && paddingNormalized >= 0 ? paddingNormalized : 0
        let minEdge = minEdgeNormalized.isFinite && minEdgeNormalized > 0 ? min(minEdgeNormalized, 1) : 0.04
        var x = rect.x - pad
        var y = rect.y - pad
        var w = rect.width + pad * 2
        var h = rect.height + pad * 2
        if w < minEdge {
            let delta = (minEdge - w) / 2
            x -= delta
            w = minEdge
        }
        if h < minEdge {
            let delta = (minEdge - h) / 2
            y -= delta
            h = minEdge
        }
        let clampedX = clamp(x, min: 0, max: max(0, 1 - w))
        let clampedY = clamp(y, min: 0, max: max(0, 1 - h))
        let clampedW = clamp(w, min: 0.01, max: 1 - clampedX)
        let clampedH = clamp(h, min: 0.01, max: 1 - clampedY)
        return NativeInkRect(
            x: NativeInkNormalizer.round(clampedX, places: 5),
            y: NativeInkNormalizer.round(clampedY, places: 5),
            width: NativeInkNormalizer.round(clampedW, places: 5),
            height: NativeInkNormalizer.round(clampedH, places: 5)
        )
    }

    /// Exact inverse of `NativeInkNormalizer.altitudeAzimuthToTiltDegrees(altitudeRad:azimuthRad:)`,
    /// converting W3C Pointer Events `tiltX`/`tiltY` degrees back into UIKit/PencilKit
    /// `(altitudeRad in [0, pi/2], azimuthRad in [-pi, pi])`.
    public static func tiltDegreesToAltitudeAzimuth(
        tiltX: Double,
        tiltY: Double
    ) -> (altitudeRad: Double, azimuthRad: Double) {
        let halfPi = Double.pi / 2.0
        guard tiltX.isFinite, tiltY.isFinite else { return (halfPi, 0) }
        let clampedX = clamp(tiltX, min: -89.9, max: 89.9)
        let clampedY = clamp(tiltY, min: -89.9, max: 89.9)
        if abs(clampedX) < 1e-4 && abs(clampedY) < 1e-4 {
            return (halfPi, 0)
        }
        let degToRad = Double.pi / 180.0
        let tx = tan(clampedX * degToRad)
        let ty = tan(clampedY * degToRad)
        let r = hypot(tx, ty)
        guard r.isFinite, r > 1e-6 else { return (halfPi, 0) }
        let altitude = atan(1.0 / r)
        let azimuth = atan2(ty, tx)
        return (
            NativeInkNormalizer.round(clamp(altitude, min: 0, max: halfPi), places: 4),
            NativeInkNormalizer.round(azimuth, places: 4)
        )
    }

    private static func clamp(_ value: Double, min lo: Double, max hi: Double) -> Double {
        guard value.isFinite else { return lo }
        return Swift.min(hi, Swift.max(lo, value))
    }
}

// MARK: - Normalized Vector Stroke Round-Trip & Sidecar Schema Models

/// Single stroke sample carrying both normalized `[0, 1]` coordinates (compatible with
/// `.annotations/` Schema v1) and displayed PDF page points + stylus metadata (compatible
/// with `InkNotebookView` Schema v2).
public struct NativePdfInkPoint: Codable, Equatable, Hashable, Sendable {
    public let x: Double
    public let y: Double
    public let xPt: Double
    public let yPt: Double
    public let pressure: Double
    public let tiltX: Double
    public let tiltY: Double
    public let tOffsetMs: Double

    public init(
        x: Double,
        y: Double,
        xPt: Double,
        yPt: Double,
        pressure: Double = 0.5,
        tiltX: Double = 0,
        tiltY: Double = 0,
        tOffsetMs: Double = 0
    ) {
        self.x = x
        self.y = y
        self.xPt = xPt
        self.yPt = yPt
        self.pressure = pressure
        self.tiltX = tiltX
        self.tiltY = tiltY
        self.tOffsetMs = tOffsetMs
    }
}

/// Round-trippable stroke bound to a single PDF page.
public struct NativePdfInkStroke: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let inkType: String
    public let mappedTool: String
    public let color: String
    public let opacity: Double
    public let widthPt: Double
    public let createdAt: String
    public let updatedAt: String
    public let points: [NativePdfInkPoint]

    public init(
        id: String,
        inkType: String = "pen",
        mappedTool: String = "pen",
        color: String = "#0b0b0d",
        opacity: Double = 1.0,
        widthPt: Double = 2.0,
        createdAt: String,
        updatedAt: String,
        points: [NativePdfInkPoint]
    ) {
        self.id = id
        self.inkType = inkType
        self.mappedTool = mappedTool
        self.color = color
        self.opacity = opacity
        self.widthPt = widthPt
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.points = points
    }
}

/// Existing strokes pre-seeded onto one PDF page (1-based) when opening `NativePdfInkView`.
public struct NativePdfInkPageSeed: Codable, Equatable, Hashable, Sendable {
    public let page: Int
    public let widthPt: Double
    public let heightPt: Double
    public let strokes: [NativePdfInkStroke]

    public init(
        page: Int,
        widthPt: Double,
        heightPt: Double,
        strokes: [NativePdfInkStroke]
    ) {
        self.page = page
        self.widthPt = widthPt
        self.heightPt = heightPt
        self.strokes = strokes
    }
}

/// Exported stroke delta for one modified PDF page returned to the web app.
public struct NativePdfInkPageResult: Codable, Equatable, Hashable, Sendable {
    public let page: Int
    public let widthPt: Double
    public let heightPt: Double
    public let rotationDegrees: Int
    public let truncated: Bool
    /// `true` when this page's existing server strokes were successfully loaded (or the page
    /// belongs to a brand-new notebook without remote seeds), so `deletedStrokeIds` is authoritative.
    /// `false` when remote seed loading failed/was skipped — consumers must merge strokes additively
    /// by ID and never treat omitted IDs as deletions.
    public let seedComplete: Bool
    public let strokes: [NativePdfInkStroke]
    public let deletedStrokeIds: [String]

    public init(
        page: Int,
        widthPt: Double,
        heightPt: Double,
        rotationDegrees: Int = 0,
        truncated: Bool = false,
        seedComplete: Bool = true,
        strokes: [NativePdfInkStroke],
        deletedStrokeIds: [String] = []
    ) {
        self.page = page
        self.widthPt = widthPt
        self.heightPt = heightPt
        self.rotationDegrees = PdfPageGeometry.normalizeRotation(rotationDegrees)
        self.truncated = truncated
        self.seedComplete = seedComplete
        self.strokes = strokes
        self.deletedStrokeIds = seedComplete ? deletedStrokeIds : []
    }

    private enum CodingKeys: String, CodingKey {
        case page
        case widthPt
        case heightPt
        case rotationDegrees
        case truncated
        case seedComplete
        case strokes
        case deletedStrokeIds
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.page = try container.decode(Int.self, forKey: .page)
        self.widthPt = try container.decode(Double.self, forKey: .widthPt)
        self.heightPt = try container.decode(Double.self, forKey: .heightPt)
        let rawRotation = try container.decodeIfPresent(Int.self, forKey: .rotationDegrees) ?? 0
        self.rotationDegrees = PdfPageGeometry.normalizeRotation(rawRotation)
        self.truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
        let decodedSeedComplete = try container.decodeIfPresent(Bool.self, forKey: .seedComplete) ?? true
        self.seedComplete = decodedSeedComplete
        self.strokes = try container.decode([NativePdfInkStroke].self, forKey: .strokes)
        let decodedDeleted = try container.decodeIfPresent([String].self, forKey: .deletedStrokeIds) ?? []
        self.deletedStrokeIds = decodedSeedComplete ? decodedDeleted : []
    }
}

/// Foundation-only mirror of PocketAgent's `.annotations/<note>.ink/<id>.json` Schema v1
/// (`NoteAnnotationInkData` in `packages/protocol/src/note-annotations.ts`).
public struct NoteAnnotationInkV1Stroke: Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let tool: String
    public let color: String
    public let width: Double
    public let opacity: Double
    /// `[normX, normY, pressure]`
    public let points: [[Double]]

    public init(
        id: String,
        tool: String,
        color: String,
        width: Double,
        opacity: Double,
        points: [[Double]]
    ) {
        self.id = id
        self.tool = tool
        self.color = color
        self.width = width
        self.opacity = opacity
        self.points = points
    }
}

public struct NoteAnnotationInkV1Data: Codable, Equatable, Hashable, Sendable {
    public let version: Int
    public let mode: String
    public let refWidth: Double
    public let refHeight: Double
    public let strokes: [NoteAnnotationInkV1Stroke]
    public let updatedAt: String?

    public init(
        version: Int = 1,
        mode: String = "prose_overlay",
        refWidth: Double,
        refHeight: Double,
        strokes: [NoteAnnotationInkV1Stroke],
        updatedAt: String? = nil
    ) {
        self.version = version
        self.mode = mode
        self.refWidth = refWidth
        self.refHeight = refHeight
        self.strokes = strokes
        self.updatedAt = updatedAt
    }
}

/// Reuses PA-336's `NativeInkNormalizer` alongside `PdfInkCoordinateTransform` to
/// round-trip strokes between `PKCanvasView` raw strokes, `NativePdfInkPageResult`,
/// `InkNotebookView` Schema v2, and `.annotations/` Schema v1.
public enum PdfInkVectorCodec {
    /// Converts raw `PKCanvasView` overlay strokes on one page into `NativePdfInkPageResult`,
    /// reconciling against `initialSeeds` so untouched strokes keep their original IDs and
    /// erased initial strokes appear in `deletedStrokeIds`.
    public static func encodePage(
        page: Int,
        rawStrokes: [NativeInkRawStroke],
        geometry: PdfPageGeometry,
        initialSeeds: [NativePdfInkStroke] = [],
        seedComplete: Bool = true,
        idFactory: () -> String = { "pk_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())" },
        nowIso: String = NativeInkNormalizer.formatISO8601(Date()),
        maxStrokes: Int = PdfInkLimits.maxStrokesPerPage,
        maxPointsPerStroke: Int = PdfInkLimits.maxPointsPerStroke
    ) -> NativePdfInkPageResult {
        let overlaySize = geometry.overlayCanvasSizePt
        let dispSize = geometry.displayedSizePt
        let bounds = NativeInkRect(x: 0, y: 0, width: overlaySize.width, height: overlaySize.height)

        // Reuse PA-336's normalized vector stroke exporter (`NativeInkNormalizer`).
        let (normalizedPayload, _) = NativeInkNormalizer.normalize(
            strokes: rawStrokes,
            canvasSize: overlaySize,
            boundsPt: bounds,
            maxStrokes: maxStrokes,
            maxPointsPerStroke: maxPointsPerStroke
        )

        var availableSeeds = initialSeeds
        var matchedSeedIDs = Set<String>()
        var exported: [NativePdfInkStroke] = []
        exported.reserveCapacity(normalizedPayload.strokes.count)

        for stroke in normalizedPayload.strokes {
            var pts: [NativePdfInkPoint] = []
            pts.reserveCapacity(stroke.points.count)
            for pt in stroke.points {
                let norm = PdfNormalizedPoint(x: pt.x, y: pt.y)
                let nbPt = PdfInkCoordinateTransform.normalizedToInkNotebookPoint(norm, geometry: geometry)
                pts.append(NativePdfInkPoint(
                    x: pt.x,
                    y: pt.y,
                    xPt: nbPt.x,
                    yPt: nbPt.y,
                    pressure: pt.pressure,
                    tiltX: pt.tiltX,
                    tiltY: pt.tiltY,
                    tOffsetMs: pt.tOffsetMs
                ))
            }
            guard !pts.isEmpty else { continue }
            let pageWidthPt = PdfInkCoordinateTransform.overlayStrokeWidthToPagePt(
                stroke.baseWidthPt,
                zoomScale: geometry.zoomScale
            )

            if let matchIdx = findMatchingSeedIndex(
                tool: stroke.mappedTool,
                color: stroke.color,
                points: pts,
                in: availableSeeds
            ) {
                let seed = availableSeeds.remove(at: matchIdx)
                matchedSeedIDs.insert(seed.id)
                exported.append(NativePdfInkStroke(
                    id: seed.id,
                    inkType: stroke.inkType,
                    mappedTool: stroke.mappedTool,
                    color: stroke.color,
                    opacity: stroke.opacity,
                    widthPt: pageWidthPt,
                    createdAt: seed.createdAt,
                    updatedAt: seed.updatedAt,
                    points: pts
                ))
            } else {
                let createdAt = stroke.createdAt.isEmpty ? nowIso : stroke.createdAt
                exported.append(NativePdfInkStroke(
                    id: sanitizeStrokeID(idFactory()),
                    inkType: stroke.inkType,
                    mappedTool: stroke.mappedTool,
                    color: stroke.color,
                    opacity: stroke.opacity,
                    widthPt: pageWidthPt,
                    createdAt: createdAt,
                    updatedAt: createdAt,
                    points: pts
                ))
            }
        }

        let deletedIDs: [String] = seedComplete
            ? initialSeeds.map(\.id).filter { !matchedSeedIDs.contains($0) }
            : []

        return NativePdfInkPageResult(
            page: page,
            widthPt: NativeInkNormalizer.round(dispSize.width, places: 2),
            heightPt: NativeInkNormalizer.round(dispSize.height, places: 2),
            rotationDegrees: geometry.rotationDegrees,
            truncated: normalizedPayload.truncated,
            seedComplete: seedComplete,
            strokes: exported,
            deletedStrokeIds: deletedIDs
        )
    }

    /// Converts seeded `NativePdfInkStroke` records into `NativeInkRawStroke` overlay
    /// coordinates ready to construct `PKStroke`s on any page rotation & zoom scale.
    public static func decodeToOverlayRawStrokes(
        _ strokes: [NativePdfInkStroke],
        geometry: PdfPageGeometry
    ) -> [NativeInkRawStroke] {
        guard geometry.isValid else { return [] }
        let isoParser = ISO8601DateFormatter()
        isoParser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let fallbackParser = ISO8601DateFormatter()

        var out: [NativeInkRawStroke] = []
        out.reserveCapacity(strokes.count)
        for stroke in strokes.prefix(PdfInkLimits.maxStrokesPerPage) {
            guard !stroke.points.isEmpty else { continue }
            let (r, g, b) = parseHexRGB(stroke.color)
            let alpha = min(max(stroke.opacity.isFinite ? stroke.opacity : 1.0, 0.05), 1.0)
            let overlayWidth = PdfInkCoordinateTransform.pageStrokeWidthToOverlayPt(
                stroke.widthPt,
                zoomScale: geometry.zoomScale
            )
            let createdDate = isoParser.date(from: stroke.createdAt)
                ?? fallbackParser.date(from: stroke.createdAt)
                ?? Date()
            let inkType = stroke.mappedTool == "highlighter" ? "marker" : (stroke.inkType.isEmpty ? "pen" : stroke.inkType)

            var rawPts: [NativeInkRawPoint] = []
            rawPts.reserveCapacity(stroke.points.count)
            for pt in stroke.points.prefix(PdfInkLimits.maxPointsPerStroke) {
                let norm = PdfNormalizedPoint(x: pt.x, y: pt.y)
                let overlayPt = PdfInkCoordinateTransform.normalizedToOverlayPoint(norm, geometry: geometry)
                let (alt, az) = PdfInkCoordinateTransform.tiltDegreesToAltitudeAzimuth(
                    tiltX: pt.tiltX,
                    tiltY: pt.tiltY
                )
                rawPts.append(NativeInkRawPoint(
                    xPt: overlayPt.x,
                    yPt: overlayPt.y,
                    force: min(max(pt.pressure.isFinite ? pt.pressure : 0.5, 0), NativeInkLimits.maxPressure),
                    altitudeRad: alt,
                    azimuthRad: az,
                    widthPt: overlayWidth,
                    opacity: alpha,
                    timeOffsetSec: max(0, pt.tOffsetMs.isFinite ? pt.tOffsetMs / 1000.0 : 0)
                ))
            }
            guard !rawPts.isEmpty else { continue }
            out.append(NativeInkRawStroke(
                inkType: inkType,
                red: r,
                green: g,
                blue: b,
                alpha: alpha,
                creationDate: createdDate,
                points: rawPts
            ))
        }
        return out
    }

    /// Exports one page's normalized strokes into PocketAgent's `.annotations/<note>.ink/<id>.json`
    /// Schema v1 (`NoteAnnotationInkData`, `mode: "prose_overlay"`, normalized `[0, 1]` tuples).
    public static func toAnnotationInkV1(
        pageResult: NativePdfInkPageResult,
        updatedAt: String? = nil
    ) -> NoteAnnotationInkV1Data {
        let v1Strokes: [NoteAnnotationInkV1Stroke] = pageResult.strokes.prefix(500).compactMap { stroke in
            let pts = stroke.points.prefix(PdfInkLimits.maxPointsPerStroke).map { pt in
                [
                    NativeInkNormalizer.round(min(max(pt.x, -1), 2), places: 5),
                    NativeInkNormalizer.round(min(max(pt.y, -1), 2), places: 5),
                    NativeInkNormalizer.round(min(max(pt.pressure, 0), 2), places: 3),
                ]
            }
            guard !pts.isEmpty else { return nil }
            return NoteAnnotationInkV1Stroke(
                id: sanitizeStrokeID(stroke.id),
                tool: stroke.mappedTool == "highlighter" ? "highlighter" : "pen",
                color: normalizeColorHex(stroke.color),
                width: NativeInkNormalizer.round(min(max(stroke.widthPt, 0.5), 128), places: 2),
                opacity: NativeInkNormalizer.round(min(max(stroke.opacity, 0.05), 1), places: 3),
                points: pts
            )
        }
        return NoteAnnotationInkV1Data(
            version: 1,
            mode: "prose_overlay",
            refWidth: max(1, NativeInkNormalizer.round(pageResult.widthPt, places: 2)),
            refHeight: max(1, NativeInkNormalizer.round(pageResult.heightPt, places: 2)),
            strokes: v1Strokes,
            updatedAt: updatedAt
        )
    }

    /// Reconstructs a `NativePdfInkPageSeed` from a `.annotations/<note>.ink/<id>.json` v1 payload.
    public static func fromAnnotationInkV1(
        page: Int,
        inkData: NoteAnnotationInkV1Data,
        fallbackTimestamp: String = "2026-01-01T00:00:00.000Z"
    ) -> NativePdfInkPageSeed {
        let widthPt = max(1, inkData.refWidth.isFinite ? inkData.refWidth : 612)
        let heightPt = max(1, inkData.refHeight.isFinite ? inkData.refHeight : 792)
        let ts = inkData.updatedAt ?? fallbackTimestamp
        let strokes: [NativePdfInkStroke] = inkData.strokes.compactMap { s in
            let pts: [NativePdfInkPoint] = s.points.compactMap { tuple in
                guard tuple.count >= 2, tuple[0].isFinite, tuple[1].isFinite else { return nil }
                let nx = min(max(tuple[0], 0), 1)
                let ny = min(max(tuple[1], 0), 1)
                let pressure = tuple.count >= 3 && tuple[2].isFinite ? min(max(tuple[2], 0), 2) : 0.5
                return NativePdfInkPoint(
                    x: NativeInkNormalizer.round(nx, places: 5),
                    y: NativeInkNormalizer.round(ny, places: 5),
                    xPt: NativeInkNormalizer.round(nx * widthPt, places: 2),
                    yPt: NativeInkNormalizer.round(ny * heightPt, places: 2),
                    pressure: NativeInkNormalizer.round(pressure, places: 3),
                    tiltX: 0,
                    tiltY: 0,
                    tOffsetMs: 0
                )
            }
            guard !pts.isEmpty else { return nil }
            let tool = s.tool == "highlighter" ? "highlighter" : "pen"
            return NativePdfInkStroke(
                id: sanitizeStrokeID(s.id),
                inkType: tool == "highlighter" ? "marker" : "pen",
                mappedTool: tool,
                color: normalizeColorHex(s.color),
                opacity: min(max(s.opacity, 0.05), 1.0),
                widthPt: min(max(s.width, 0.5), 128.0),
                createdAt: ts,
                updatedAt: ts,
                points: pts
            )
        }
        return NativePdfInkPageSeed(
            page: max(1, page),
            widthPt: widthPt,
            heightPt: heightPt,
            strokes: strokes
        )
    }

    private static func findMatchingSeedIndex(
        tool: String,
        color: String,
        points: [NativePdfInkPoint],
        in seeds: [NativePdfInkStroke]
    ) -> Int? {
        guard let first = points.first, let last = points.last else { return nil }
        let mid = points[points.count / 2]
        let normColor = color.lowercased()
        let tolerance = 0.008

        for (index, seed) in seeds.enumerated() {
            guard seed.mappedTool == tool,
                  seed.color.lowercased() == normColor,
                  let sFirst = seed.points.first,
                  let sLast = seed.points.last else {
                continue
            }
            let sMid = seed.points[seed.points.count / 2]
            if abs(first.x - sFirst.x) <= tolerance,
               abs(first.y - sFirst.y) <= tolerance,
               abs(mid.x - sMid.x) <= tolerance,
               abs(mid.y - sMid.y) <= tolerance,
               abs(last.x - sLast.x) <= tolerance,
               abs(last.y - sLast.y) <= tolerance {
                return index
            }
        }
        return nil
    }

    private static func sanitizeStrokeID(_ raw: String) -> String {
        let filtered = raw.unicodeScalars.filter { scalar in
            (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "_" || scalar == "." || scalar == ":" || scalar == "-"
        }
        let str = String(String.UnicodeScalarView(filtered))
        guard !str.isEmpty else {
            return "pk_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())"
        }
        return String(str.prefix(80))
    }

    public static func parseHexRGB(_ hex: String) -> (Double, Double, Double) {
        let cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        let expanded: String
        if cleaned.count == 3 {
            expanded = cleaned.map { "\($0)\($0)" }.joined()
        } else if cleaned.count >= 6 {
            expanded = String(cleaned.prefix(6))
        } else {
            return (0x0B / 255.0, 0x0B / 255.0, 0x0D / 255.0)
        }
        guard let value = UInt32(expanded, radix: 16) else {
            return (0x0B / 255.0, 0x0B / 255.0, 0x0D / 255.0)
        }
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        return (r, g, b)
    }

    public static func normalizeColorHex(_ raw: String) -> String {
        let (r, g, b) = parseHexRGB(raw)
        return NativeInkNormalizer.normalizeHexColor(red: r, green: g, blue: b, alpha: 1.0).hex
    }
}

// MARK: - Apple Pencil Pro Gestures & Squeeze Action Palette State Machine

/// Closed set of actions in PocketAgent's compact Apple Pencil Pro squeeze palette.
public enum PencilProSqueezeAction: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case highlightAnnotate = "highlight-annotate"
    case askAiRegion = "ask-ai-region"
    case fastTranslate = "fast-translate"
    case toolPicker = "tool-picker"

    public var title: String {
        switch self {
        case .highlightAnnotate: return "Highlight → Annotate"
        case .askAiRegion: return "Ask AI about circled region"
        case .fastTranslate: return "Fast AI Translate"
        case .toolPicker: return "Tool Picker"
        }
    }

    public var systemImage: String {
        switch self {
        case .highlightAnnotate: return "highlighter"
        case .askAiRegion: return "sparkles"
        case .fastTranslate: return "character.book.closed"
        case .toolPicker: return "pencil.tip.crop.circle"
        }
    }
}

/// Phase mirrored from `UIPencilInteraction.Phase` (iPadOS 17.5+) for Foundation-only testing.
public enum PencilProGesturePhase: String, Equatable, Hashable, Sendable {
    case began
    case changed
    case ended
    case cancelled
}

/// Preferred double-tap action mirrored from `UIPencilInteraction.preferredTapAction`.
public enum PencilProPreferredTapAction: String, Equatable, Hashable, Sendable {
    case ignore
    case switchEraser
    case switchPrevious
    case showColorPalette
    case showInkAttributes
}

/// Active PencilKit tool family tracked across double-tap toggles.
public enum PencilProActiveTool: String, Equatable, Hashable, Sendable {
    case pen
    case highlighter
    case eraser
}

/// Hover preview pose tracked passively via `UIHoverGestureRecognizer` / `UIPencilHoverPose`.
public struct PencilProHoverPose: Equatable, Hashable, Sendable {
    public let location: PdfPoint
    public let zOffset: Double?
    public let isHovering: Bool

    public init(location: PdfPoint, zOffset: Double? = nil, isHovering: Bool = true) {
        self.location = location
        self.zOffset = zOffset
        self.isHovering = isHovering
    }
}

/// Outcome returned by `PencilProGestureStateMachine` after evaluating a squeeze or double-tap.
public enum PencilProGestureEffect: Equatable, Sendable {
    case ignored
    case deniedWhileLocked
    case showPalette(anchor: PdfPoint?)
    case hidePalette
    case switchTool(PencilProActiveTool)
    case toggleToolPicker
}

/// Foundation-only state machine for Apple Pencil Pro squeeze, hover tracking, and
/// double-tap eraser preservation, strictly enforcing `AppLockPolicy`.
public struct PencilProGestureStateMachine: Equatable, Sendable {
    public private(set) var isPaletteVisible: Bool = false
    public private(set) var paletteAnchor: PdfPoint?
    public private(set) var activeTool: PencilProActiveTool = .pen
    public private(set) var previousInkingTool: PencilProActiveTool = .pen
    public private(set) var isToolPickerVisible: Bool = true
    public private(set) var hoverPose: PencilProHoverPose?
    private var lastDoubleTapEpochMs: Int64?

    public init(
        activeTool: PencilProActiveTool = .pen,
        isToolPickerVisible: Bool = true
    ) {
        self.activeTool = activeTool
        self.previousInkingTool = activeTool == .eraser ? .pen : activeTool
        self.isToolPickerVisible = isToolPickerVisible
    }

    public mutating func selectTool(_ tool: PencilProActiveTool) {
        if tool != .eraser {
            previousInkingTool = tool
        }
        activeTool = tool
    }

    public mutating func setToolPickerVisible(_ visible: Bool) {
        isToolPickerVisible = visible
    }

    public mutating func updateHover(_ pose: PencilProHoverPose?) {
        hoverPose = pose
    }

    /// Dismisses any visible squeeze palette and clears hover pose when App Lock engages.
    public mutating func handleLockEngaged() {
        isPaletteVisible = false
        paletteAnchor = nil
        hoverPose = nil
    }

    public mutating func dismissPalette() {
        isPaletteVisible = false
        paletteAnchor = nil
    }

    /// Processes an Apple Pencil Pro squeeze interaction (`UIPencilInteraction.Squeeze`, iPadOS 17.5+).
    @discardableResult
    public mutating func handleSqueeze(
        phase: PencilProGesturePhase,
        hoverLocation: PdfPoint? = nil,
        isLocked: Bool
    ) -> PencilProGestureEffect {
        guard AppLockPolicy.allowsPencilProSqueezeAction(isLocked: isLocked) else {
            handleLockEngaged()
            return .deniedWhileLocked
        }
        if let hoverLocation {
            hoverPose = PencilProHoverPose(location: hoverLocation, isHovering: true)
        }
        switch phase {
        case .began, .changed:
            return .ignored
        case .cancelled:
            if isPaletteVisible {
                dismissPalette()
                return .hidePalette
            }
            return .ignored
        case .ended:
            if isPaletteVisible {
                dismissPalette()
                return .hidePalette
            }
            let anchor = hoverLocation ?? hoverPose?.location
            isPaletteVisible = true
            paletteAnchor = anchor
            return .showPalette(anchor: anchor)
        }
    }

    /// Preserves Apple Pencil double-tap eraser toggle while denying execution under App Lock
    /// and deduplicating dual iOS 17.0 / 17.5 delegate callbacks within 120 ms.
    @discardableResult
    public mutating func handleDoubleTap(
        preferredAction: PencilProPreferredTapAction,
        nowEpochMs: Int64,
        isLocked: Bool
    ) -> PencilProGestureEffect {
        guard AppLockPolicy.allowsPencilProSqueezeAction(isLocked: isLocked) else {
            handleLockEngaged()
            return .deniedWhileLocked
        }
        if let prev = lastDoubleTapEpochMs, nowEpochMs - prev >= 0 && nowEpochMs - prev < 120 {
            return .ignored
        }
        lastDoubleTapEpochMs = nowEpochMs

        switch preferredAction {
        case .ignore:
            return .ignored
        case .switchEraser:
            if activeTool == .eraser {
                activeTool = previousInkingTool
            } else {
                previousInkingTool = activeTool
                activeTool = .eraser
            }
            return .switchTool(activeTool)
        case .switchPrevious:
            let next: PencilProActiveTool = (activeTool == .pen) ? .highlighter : .pen
            selectTool(next)
            return .switchTool(next)
        case .showColorPalette, .showInkAttributes:
            isToolPickerVisible.toggle()
            return .toggleToolPicker
        }
    }
}

/// Pure viewport clamping helper placing the compact squeeze palette beside the Pencil
/// hover location without ever clipping off the screen edge.
public enum PdfSqueezePaletteLayout {
    public static func anchorCenter(
        preferredPoint: PdfPoint?,
        paletteSize: NativeInkSize,
        viewportSize: NativeInkSize,
        margin: Double = 16,
        topBarHeight: Double = 56
    ) -> PdfPoint {
        guard viewportSize.isValid else { return PdfPoint(x: 0, y: 0) }
        let halfW = paletteSize.width / 2
        let halfH = paletteSize.height / 2
        let minX = min(viewportSize.width / 2, margin + halfW)
        let maxX = max(minX, viewportSize.width - margin - halfW)
        let minY = min(viewportSize.height / 2, topBarHeight + margin + halfH)
        let maxY = max(minY, viewportSize.height - margin - halfH)

        guard let pt = preferredPoint, pt.x.isFinite, pt.y.isFinite else {
            return PdfPoint(
                x: NativeInkNormalizer.round(viewportSize.width / 2, places: 1),
                y: NativeInkNormalizer.round(min(maxY, topBarHeight + margin + halfH + 12), places: 1)
            )
        }
        let clampedX = min(max(pt.x, minX), maxX)
        // Prefer slightly above the Pencil tip so the hand doesn't occlude the palette.
        let desiredY = pt.y - halfH - 20
        let fallbackY = pt.y + halfH + 20
        let chosenY = desiredY >= minY ? desiredY : min(max(fallbackY, minY), maxY)
        return PdfPoint(
            x: NativeInkNormalizer.round(clampedX, places: 1),
            y: NativeInkNormalizer.round(min(max(chosenY, minY), maxY), places: 1)
        )
    }
}

/// Tracks per-page seed loading state so `NativePdfInkView` never treats an in-flight
/// or failed remote seed fetch as an empty page that deletes existing server strokes.
public enum PdfPageSeedState: Equatable, Hashable, Sendable {
    /// No remote fetch needed or remote fetch succeeded (`state == "ok"`).
    case seeded
    /// Remote seed fetch is currently in flight; drawing is temporarily paused on this page.
    case loading
    /// Remote seed fetch failed (network/HTTP/redirect error). Drawing may proceed in
    /// additive-only merge mode (`seedComplete == false`, never emitting deletions).
    case failed
    /// Server reported `state == "invalid"` for this page's JSON; drawing is blocked so
    /// the corrupt file is never overwritten.
    case invalid
}

/// Pure, Foundation-only coordinator of per-page seed states across a PDF session.
public struct PdfPageSeedTracker: Equatable, Sendable {
    public let hasRemoteNotebook: Bool
    private var states: [Int: PdfPageSeedState] = [:]

    public init(hasRemoteNotebook: Bool, inlineSeededPages: Set<Int> = []) {
        self.hasRemoteNotebook = hasRemoteNotebook
        for page in inlineSeededPages where page >= 1 {
            states[page] = .seeded
        }
    }

    public func state(for page: Int) -> PdfPageSeedState {
        if let existing = states[page] {
            return existing
        }
        return hasRemoteNotebook ? .loading : .seeded
    }

    public func needsRemoteFetch(for page: Int) -> Bool {
        guard hasRemoteNotebook else { return false }
        return states[page] == nil
    }

    public func allowsDrawing(on page: Int) -> Bool {
        switch state(for: page) {
        case .seeded, .failed:
            return true
        case .loading, .invalid:
            return false
        }
    }

    public func isSeedComplete(for page: Int) -> Bool {
        state(for: page) == .seeded
    }

    public mutating func markLoading(_ page: Int) {
        guard hasRemoteNotebook, states[page] == nil else { return }
        states[page] = .loading
    }

    public mutating func markSucceeded(_ page: Int) {
        states[page] = .seeded
    }

    public mutating func markFailed(_ page: Int) {
        if states[page] != .seeded {
            states[page] = .failed
        }
    }

    public mutating func markInvalid(_ page: Int) {
        states[page] = .invalid
    }

    public mutating func reset() {
        states.removeAll()
    }
}

/// Pure single-shot completion gate mirroring `NativeInkSheetView`'s `CompletionBox`.
/// Marking `beginFinish()` before UIKit dismissal guarantees `viewDidDisappear`'s
/// unexpected-dismiss hook cannot pre-empt and discard a real save/action payload.
public struct NativePdfInkCompletionGate: Equatable, Sendable {
    public private(set) var isFinishing: Bool = false
    public private(set) var hasDelivered: Bool = false

    public init() {}

    public mutating func beginFinish() {
        isFinishing = true
    }

    public mutating func claimDelivery() -> Bool {
        isFinishing = true
        guard !hasDelivered else { return false }
        hasDelivered = true
        return true
    }

    public mutating func claimUnexpectedDismiss() -> Bool {
        guard !isFinishing, !hasDelivered else { return false }
        isFinishing = true
        hasDelivered = true
        return true
    }
}

// MARK: - Bridge Request / Result Contracts & Strict Validator

/// Validated `openNativePdfInk` bridge request payload sent from JS to Swift.
public struct NativePdfInkRequest: Codable, Equatable, Hashable, Sendable {
    public let requestId: String
    public let pdfUrl: String
    public let title: String?
    public let initialPage: Int
    public let drawingPolicy: NativeInkDrawingPolicy
    public let allowAnnotations: Bool
    public let vaultId: String?
    public let hostId: String?
    public let notebookPath: String?
    public let notePath: String?
    public let pages: [NativePdfInkPageSeed]

    public init(
        requestId: String,
        pdfUrl: String,
        title: String? = nil,
        initialPage: Int = 1,
        drawingPolicy: NativeInkDrawingPolicy = .pencilOnly,
        allowAnnotations: Bool = true,
        vaultId: String? = nil,
        hostId: String? = nil,
        notebookPath: String? = nil,
        notePath: String? = nil,
        pages: [NativePdfInkPageSeed] = []
    ) {
        self.requestId = requestId
        self.pdfUrl = pdfUrl
        self.title = title
        self.initialPage = max(1, min(initialPage, PdfInkLimits.maxPages))
        self.drawingPolicy = drawingPolicy
        self.allowAnnotations = allowAnnotations
        self.vaultId = vaultId
        self.hostId = hostId
        self.notebookPath = notebookPath
        self.notePath = notePath
        self.pages = pages
    }
}

/// Reason a native PDF + PencilKit session ended without saving strokes or an action.
public enum NativePdfInkCancelReason: String, Codable, Equatable, Hashable, Sendable {
    case user
    case locked
    case unavailable
    case busy
    case dismissed
    case tooLarge = "too_large"
    case fetchFailed = "fetch_failed"
    case invalidPdf = "invalid_pdf"
    case unauthorizedOrigin = "unauthorized_origin"
    case failed
}

/// Payload describing an Apple Pencil Pro squeeze palette action triggered inside
/// `NativePdfInkView` (returned alongside any modified page strokes).
public struct NativePdfInkActionPayload: Codable, Equatable, Hashable, Sendable {
    public let kind: PencilProSqueezeAction
    public let page: Int
    public let regionNorm: NativeInkRect?
    public let selectedText: String?
    public let remark: String?
    public let color: String?
    public let cropPngBase64: String?
    public let cropWidthPx: Int?
    public let cropHeightPx: Int?
    public let createdAt: String

    public init(
        kind: PencilProSqueezeAction,
        page: Int,
        regionNorm: NativeInkRect? = nil,
        selectedText: String? = nil,
        remark: String? = nil,
        color: String? = nil,
        cropPngBase64: String? = nil,
        cropWidthPx: Int? = nil,
        cropHeightPx: Int? = nil,
        createdAt: String
    ) {
        self.kind = kind
        self.page = max(1, page)
        self.regionNorm = regionNorm
        self.selectedText = selectedText
        self.remark = remark
        self.color = color
        self.cropPngBase64 = cropPngBase64
        self.cropWidthPx = cropWidthPx
        self.cropHeightPx = cropHeightPx
        self.createdAt = createdAt
    }
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-pdf-ink-result')`.
public struct NativePdfInkResultPayload: Codable, Equatable, Sendable {
    public let requestId: String
    public let status: String
    public let reason: NativePdfInkCancelReason?
    public let currentPage: Int?
    public let pageCount: Int?
    public let pages: [NativePdfInkPageResult]
    public let action: NativePdfInkActionPayload?
    public let exportDurationMs: Double?
    public let createdAt: String?

    public init(
        requestId: String,
        status: String,
        reason: NativePdfInkCancelReason?,
        currentPage: Int?,
        pageCount: Int?,
        pages: [NativePdfInkPageResult],
        action: NativePdfInkActionPayload?,
        exportDurationMs: Double?,
        createdAt: String?
    ) {
        self.requestId = requestId
        self.status = status
        self.reason = reason
        self.currentPage = currentPage
        self.pageCount = pageCount
        self.pages = pages
        self.action = action
        self.exportDurationMs = exportDurationMs
        self.createdAt = createdAt
    }

    public static func cancelled(
        requestId: String,
        reason: NativePdfInkCancelReason
    ) -> NativePdfInkResultPayload {
        NativePdfInkResultPayload(
            requestId: requestId,
            status: "cancelled",
            reason: reason,
            currentPage: nil,
            pageCount: nil,
            pages: [],
            action: nil,
            exportDurationMs: nil,
            createdAt: nil
        )
    }

    public static func done(
        requestId: String,
        currentPage: Int,
        pageCount: Int,
        pages: [NativePdfInkPageResult],
        action: NativePdfInkActionPayload? = nil,
        exportDurationMs: Double,
        createdAt: String
    ) -> NativePdfInkResultPayload {
        NativePdfInkResultPayload(
            requestId: requestId,
            status: "done",
            reason: nil,
            currentPage: max(1, currentPage),
            pageCount: max(1, pageCount),
            pages: pages,
            action: action,
            exportDurationMs: exportDurationMs,
            createdAt: createdAt
        )
    }
}

/// Strict allowlist validator for incoming `openNativePdfInk` bridge messages.
public enum NativePdfInkRequestValidator {
    public static let allowedTopLevelKeys: Set<String> = [
        "type",
        "requestId",
        "pdfUrl",
        "title",
        "initialPage",
        "drawingPolicy",
        "allowAnnotations",
        "vaultId",
        "hostId",
        "notebookPath",
        "notePath",
        "pages",
    ]

    public static func decode(
        from rawDict: [String: Any],
        originGuard: OriginGuard?
    ) throws -> NativePdfInkRequest {
        for key in rawDict.keys.sorted() where !allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        guard let rawRequestID = rawDict["requestId"] as? String else {
            throw BridgeMessageError.invalidField("requestId")
        }
        let requestID = rawRequestID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard NativeInkRequestValidator.isValidRequestID(requestID) else {
            throw BridgeMessageError.invalidField("requestId")
        }

        guard let rawURL = rawDict["pdfUrl"] as? String else {
            throw BridgeMessageError.invalidField("pdfUrl")
        }
        let validatedURL = try QuickLookRequestValidator.validateSameOriginURL(
            rawURL,
            originGuard: originGuard
        )

        let title: String?
        if let rawTitle = rawDict["title"], !(rawTitle is NSNull) {
            guard let titleStr = rawTitle as? String else {
                throw BridgeMessageError.invalidField("title")
            }
            title = try NativeInkRequestValidator.normalizeTitle(titleStr)
        } else {
            title = nil
        }

        let initialPage: Int
        if let rawPage = rawDict["initialPage"], !(rawPage is NSNull) {
            guard !Self.isJSONBoolean(rawPage),
                  let num = rawPage as? NSNumber else {
                throw BridgeMessageError.invalidField("initialPage")
            }
            let d = num.doubleValue
            guard d.isFinite, d.rounded(.towardZero) == d, d >= 1, d <= Double(PdfInkLimits.maxPages) else {
                throw BridgeMessageError.invalidField("initialPage")
            }
            initialPage = Int(d)
        } else {
            initialPage = 1
        }

        let drawingPolicy: NativeInkDrawingPolicy
        if let rawPolicy = rawDict["drawingPolicy"], !(rawPolicy is NSNull) {
            guard let policyStr = rawPolicy as? String,
                  let parsed = NativeInkDrawingPolicy(rawValue: policyStr) else {
                throw BridgeMessageError.invalidField("drawingPolicy")
            }
            drawingPolicy = parsed
        } else {
            drawingPolicy = .pencilOnly
        }

        let allowAnnotations: Bool
        if let rawAllow = rawDict["allowAnnotations"], !(rawAllow is NSNull) {
            guard let parsedBool = Self.decodeStrictBool(rawAllow) else {
                throw BridgeMessageError.invalidField("allowAnnotations")
            }
            allowAnnotations = parsedBool
        } else {
            allowAnnotations = true
        }

        let vaultId = try decodeOptionalOpaqueID(rawDict["vaultId"], field: "vaultId")
        let hostId = try decodeOptionalOpaqueID(rawDict["hostId"], field: "hostId")
        let notebookPath = try decodeOptionalVaultRelPath(rawDict["notebookPath"], field: "notebookPath")
        let notePath = try decodeOptionalVaultRelPath(rawDict["notePath"], field: "notePath")

        var pages: [NativePdfInkPageSeed] = []
        if let rawPages = rawDict["pages"], !(rawPages is NSNull) {
            guard let rawArray = rawPages as? [Any],
                  rawArray.count <= PdfInkLimits.maxSeedPagesInBridge else {
                throw BridgeMessageError.invalidField("pages")
            }
            let jsonData = try JSONSerialization.data(withJSONObject: rawArray, options: [])
            let decodedPages = try JSONDecoder().decode([NativePdfInkPageSeed].self, from: jsonData)
            for pageSeed in decodedPages {
                guard pageSeed.page >= 1,
                      pageSeed.page <= PdfInkLimits.maxPages,
                      pageSeed.widthPt.isFinite, pageSeed.widthPt > 0, pageSeed.widthPt <= NativeInkLimits.maxCanvasDimensionPt,
                      pageSeed.heightPt.isFinite, pageSeed.heightPt > 0, pageSeed.heightPt <= NativeInkLimits.maxCanvasDimensionPt,
                      pageSeed.strokes.count <= PdfInkLimits.maxStrokesPerPage else {
                    throw BridgeMessageError.invalidField("pages")
                }
            }
            pages = decodedPages
        }

        return NativePdfInkRequest(
            requestId: requestID,
            pdfUrl: validatedURL,
            title: title,
            initialPage: initialPage,
            drawingPolicy: drawingPolicy,
            allowAnnotations: allowAnnotations,
            vaultId: vaultId,
            hostId: hostId,
            notebookPath: notebookPath,
            notePath: notePath,
            pages: pages
        )
    }

    private static func isJSONBoolean(_ raw: Any) -> Bool {
        #if canImport(CoreFoundation)
        if let num = raw as? NSNumber {
            return CFGetTypeID(num) == CFBooleanGetTypeID()
        }
        return false
        #else
        return raw is Bool
        #endif
    }

    private static func decodeStrictBool(_ raw: Any) -> Bool? {
        #if canImport(CoreFoundation)
        guard let num = raw as? NSNumber,
              CFGetTypeID(num) == CFBooleanGetTypeID() else {
            return nil
        }
        return num.boolValue
        #else
        return raw as? Bool
        #endif
    }

    private static func decodeOptionalOpaqueID(_ raw: Any?, field: String) throws -> String? {
        guard let raw, !(raw is NSNull) else { return nil }
        guard let str = raw as? String else {
            throw BridgeMessageError.invalidField(field)
        }
        let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard trimmed.utf8.count <= PdfInkLimits.maxOpaqueIDLength,
              !trimmed.contains(".."),
              trimmed.unicodeScalars.allSatisfy({ scalar in
                  (scalar >= "A" && scalar <= "Z")
                      || (scalar >= "a" && scalar <= "z")
                      || (scalar >= "0" && scalar <= "9")
                      || scalar == "_" || scalar == "." || scalar == ":" || scalar == "-"
              }) else {
            throw BridgeMessageError.invalidField(field)
        }
        return trimmed
    }

    private static func decodeOptionalVaultRelPath(_ raw: Any?, field: String) throws -> String? {
        guard let raw, !(raw is NSNull) else { return nil }
        guard let str = raw as? String else {
            throw BridgeMessageError.invalidField(field)
        }
        let normalized = str.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\\", with: "/")
        guard !normalized.isEmpty else { return nil }
        guard normalized.utf8.count <= PdfInkLimits.maxVaultPathLength,
              !normalized.hasPrefix("/"),
              !normalized.hasSuffix("/"),
              normalized.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw BridgeMessageError.invalidField(field)
        }
        let protected: Set<String> = [".obsidian", ".git", ".worktrees", ".annotations"]
        for seg in normalized.split(separator: "/", omittingEmptySubsequences: false) {
            let s = String(seg)
            if s.isEmpty || s == "." || s == ".." || protected.contains(s.lowercased()) {
                throw BridgeMessageError.invalidField(field)
            }
        }
        return normalized
    }
}

// MARK: - Transient PDF Temporary File Staging (Immediate Cleanup on Close / Lock)

public enum PdfInkStagingError: Error, Equatable, Sendable {
    case tooLarge
    case invalidPdfHeader
    case unsafePath
}

/// Manages strictly temporary, isolated per-session PDF files under
/// `<tmp>/PocketAgentPdfInk/<UUID>/` so authenticated vault PDFs are never written
/// permanently outside temporary preview scope and are wiped immediately on close,
/// cancel, App Lock, logout, or server switch.
public struct PdfInkTempStaging: Sendable {
    public let baseDirectoryURL: URL

    public init(baseDirectoryURL: URL = FileManager.default.temporaryDirectory
        .appendingPathComponent(PdfInkLimits.tempDirectoryName, isDirectory: true)) {
        self.baseDirectoryURL = baseDirectoryURL.standardizedFileURL
    }

    public static func hasValidPdfHeader(_ data: Data) -> Bool {
        guard data.count >= 5 else { return false }
        let prefix = data.prefix(1024)
        guard let header = String(data: prefix, encoding: .isoLatin1) else { return false }
        return header.contains("%PDF-")
    }

    public func stage(pdfData: Data, filename: String = "document.pdf") throws -> (directoryURL: URL, fileURL: URL) {
        guard !pdfData.isEmpty, pdfData.count <= PdfInkLimits.maxPdfBytes else {
            throw PdfInkStagingError.tooLarge
        }
        guard Self.hasValidPdfHeader(pdfData) else {
            throw PdfInkStagingError.invalidPdfHeader
        }
        let safeName = (try? QuickLookRequestValidator.sanitizeFilename(
            filename,
            mimeType: "application/pdf"
        )) ?? "document.pdf"
        let dirURL = baseDirectoryURL
            .appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
            .standardizedFileURL
        let fileURL = dirURL.appendingPathComponent(safeName, isDirectory: false).standardizedFileURL
        guard fileURL.deletingLastPathComponent() == dirURL else {
            throw PdfInkStagingError.unsafePath
        }
        try MacFileProtection.createProtectedDirectory(at: baseDirectoryURL, fileManager: FileManager.default)
        try MacFileProtection.createProtectedDirectory(at: dirURL, fileManager: FileManager.default)
        #if os(iOS)
        let options: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        #else
        let options: Data.WritingOptions = [.atomic]
        #endif
        do {
            try pdfData.write(to: fileURL, options: options)
        } catch {
            cleanup(directoryURL: dirURL)
            throw error
        }
        MacFileProtection.protectFile(at: fileURL, fileManager: FileManager.default)
        return (dirURL, fileURL)
    }

    public func cleanup(directoryURL: URL) {
        let resolvedBase = baseDirectoryURL.resolvingSymlinksInPath().standardizedFileURL.path
        let resolvedDir = directoryURL.resolvingSymlinksInPath().standardizedFileURL.path
        guard resolvedDir.hasPrefix(resolvedBase + "/") else { return }
        try? FileManager.default.removeItem(at: directoryURL)
    }

    @discardableResult
    public func removeAll() -> Int {
        pruneStaleDirectories(maxAgeSeconds: 0)
    }

    @discardableResult
    public func pruneStaleDirectories(
        now: Date = Date(),
        maxAgeSeconds: TimeInterval = PdfInkLimits.orphanAgeSeconds
    ) -> Int {
        guard let entries = try? FileManager.default.contentsOfDirectory(
            at: baseDirectoryURL,
            includingPropertiesForKeys: [.contentModificationDateKey]
        ) else {
            return 0
        }
        let grace = max(0, maxAgeSeconds)
        var removed = 0
        for entry in entries {
            if grace > 0 {
                guard let values = try? entry.resourceValues(forKeys: [.contentModificationDateKey]),
                      let modified = values.contentModificationDate,
                      now.timeIntervalSince(modified) >= grace else {
                    continue
                }
            }
            if (try? FileManager.default.removeItem(at: entry)) != nil {
                removed += 1
            }
        }
        return removed
    }
}
