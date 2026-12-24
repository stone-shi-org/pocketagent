#if canImport(UIKit) && canImport(PencilKit)
import CoreGraphics
import Foundation
import PencilKit
import PocketAgentCore
import UIKit

/// Purely in-memory exporter turning a `PKDrawing` into a high-DPI PNG (base64)
/// and optional normalized vector stroke JSON. Never writes raw drawings to disk.
@MainActor
enum NativeInkExporter {
    private static let lightTraits = UITraitCollection(userInterfaceStyle: .light)
    private static let sRGBSpace = CGColorSpace(name: CGColorSpace.sRGB)

    static func export(
        drawing: PKDrawing,
        canvasSize: CGSize,
        request: NativeInkRequest,
        displayScale: CGFloat
    ) -> NativeInkResultPayload {
        let startTime = CFAbsoluteTimeGetCurrent()
        let rawBounds = drawing.bounds
        guard !drawing.strokes.isEmpty, !rawBounds.isEmpty, !rawBounds.isNull else {
            return .cancelled(requestId: request.requestId, reason: .empty)
        }

        let boundsRect = NativeInkRect(
            x: Double(rawBounds.origin.x),
            y: Double(rawBounds.origin.y),
            width: Double(rawBounds.size.width),
            height: Double(rawBounds.size.height)
        )
        let effectiveCanvasWidth = canvasSize.width > 0
            ? Double(canvasSize.width)
            : (request.canvasWidthPt ?? max(boundsRect.maxX, 1))
        let effectiveCanvasHeight = canvasSize.height > 0
            ? Double(canvasSize.height)
            : (request.canvasHeightPt ?? max(boundsRect.maxY, 1))
        let inkCanvasSize = NativeInkSize(width: effectiveCanvasWidth, height: effectiveCanvasHeight)

        guard let initialPlan = NativeInkExportGeometry.computeExportPlan(
            drawingBounds: boundsRect,
            canvasSize: inkCanvasSize,
            requestedScale: request.scale,
            displayScale: Double(displayScale > 0 ? displayScale : 2.0)
        ) else {
            return .cancelled(requestId: request.requestId, reason: .empty)
        }

        let cropCGRect = CGRect(
            x: initialPlan.cropRect.x,
            y: initialPlan.cropRect.y,
            width: initialPlan.cropRect.width,
            height: initialPlan.cropRect.height
        )

        var chosenScale = initialPlan.scale
        var pngData: Data?
        let candidateScales = buildScaleFallbacks(startingAt: initialPlan.scale)
        for scale in candidateScales {
            if let rendered = renderPNG(
                drawing: drawing,
                cropRect: cropCGRect,
                scale: scale,
                background: request.background
            ) {
                pngData = rendered
                chosenScale = scale
                if rendered.count <= NativeInkLimits.maxPngBytes {
                    break
                }
            }
        }

        guard let finalPNG = pngData, !finalPNG.isEmpty else {
            return .cancelled(requestId: request.requestId, reason: .failed)
        }

        let widthPx = min(
            NativeInkLimits.maxPixelDimension,
            max(1, Int((initialPlan.cropRect.width * chosenScale).rounded()))
        )
        let heightPx = min(
            NativeInkLimits.maxPixelDimension,
            max(1, Int((initialPlan.cropRect.height * chosenScale).rounded()))
        )

        let strokeCount = drawing.strokes.count
        var totalPoints = 0
        var vectorPayload: NativeInkVectorPayload?

        if request.includeVectorStrokes {
            let rawStrokes = extractRawStrokes(from: drawing)
            let normalized = NativeInkNormalizer.normalize(
                strokes: rawStrokes,
                canvasSize: inkCanvasSize,
                boundsPt: initialPlan.cropRect
            )
            vectorPayload = normalized.vector
            totalPoints = normalized.totalPoints
        } else {
            for stroke in drawing.strokes {
                totalPoints += stroke.path.count
            }
        }

        let elapsedMs = NativeInkNormalizer.round(
            max(0, (CFAbsoluteTimeGetCurrent() - startTime) * 1000.0),
            places: 2
        )

        return .done(
            requestId: request.requestId,
            pngBase64: finalPNG.base64EncodedString(),
            widthPx: widthPx,
            heightPx: heightPx,
            scale: NativeInkNormalizer.round(chosenScale, places: 3),
            canvasWidthPt: NativeInkNormalizer.round(effectiveCanvasWidth, places: 2),
            canvasHeightPt: NativeInkNormalizer.round(effectiveCanvasHeight, places: 2),
            boundsPt: initialPlan.cropRect,
            strokeCount: strokeCount,
            pointCount: totalPoints,
            exportDurationMs: elapsedMs,
            background: request.background,
            createdAt: NativeInkNormalizer.formatISO8601(Date()),
            vector: vectorPayload
        )
    }

    private static func buildScaleFallbacks(startingAt initial: Double) -> [Double] {
        var scales: [Double] = [initial]
        for fallback in [1.5, 1.0] where fallback < initial - 0.05 {
            scales.append(fallback)
        }
        return scales
    }

    private static func renderPNG(
        drawing: PKDrawing,
        cropRect: CGRect,
        scale: Double,
        background: NativeInkBackground
    ) -> Data? {
        let cgScale = CGFloat(scale)
        let format = UIGraphicsImageRendererFormat(for: lightTraits)
        format.scale = cgScale
        format.opaque = (background == .white)
        // Pin standard 8-bit sRGB range so wide-gamut P3 iPads produce compact,
        // universally readable PNGs.
        format.preferredRange = .standard

        let renderer = UIGraphicsImageRenderer(size: cropRect.size, format: format)
        let image = renderer.image { context in
            let drawRect = CGRect(origin: .zero, size: cropRect.size)
            if background == .white {
                UIColor.white.setFill()
                context.fill(drawRect)
            }
            lightTraits.performAsCurrent {
                let inkImage = drawing.image(from: cropRect, scale: cgScale)
                inkImage.draw(in: drawRect)
            }
        }
        return image.pngData()
    }

    private static func extractRawStrokes(from drawing: PKDrawing) -> [NativeInkRawStroke] {
        var result: [NativeInkRawStroke] = []
        result.reserveCapacity(drawing.strokes.count)
        for stroke in drawing.strokes {
            let (r, g, b, a) = resolveSRGB(stroke.ink.color)
            let inkTypeName = inkTypeIdentifier(stroke.ink.inkType)
            let path = stroke.path
            let transform = stroke.transform
            var points: [NativeInkRawPoint] = []
            points.reserveCapacity(path.count)
            for point in path {
                let transformed = point.location.applying(transform)
                let width = max(Double(point.size.width), Double(point.size.height))
                points.append(NativeInkRawPoint(
                    xPt: Double(transformed.x),
                    yPt: Double(transformed.y),
                    force: Double(point.force),
                    altitudeRad: Double(point.altitude),
                    azimuthRad: Double(point.azimuth),
                    widthPt: width,
                    opacity: Double(point.opacity),
                    timeOffsetSec: point.timeOffset
                ))
            }
            result.append(NativeInkRawStroke(
                inkType: inkTypeName,
                red: r,
                green: g,
                blue: b,
                alpha: a,
                creationDate: path.creationDate,
                points: points
            ))
        }
        return result
    }

    private static func resolveSRGB(_ color: UIColor) -> (Double, Double, Double, Double) {
        let resolved = color.resolvedColor(with: lightTraits)
        if let sRGBSpace,
           let converted = resolved.cgColor.converted(
               to: sRGBSpace,
               intent: .defaultIntent,
               options: nil
           ),
           let components = converted.components {
            if components.count >= 4 {
                return (
                    Double(components[0]),
                    Double(components[1]),
                    Double(components[2]),
                    Double(components[3])
                )
            }
            if components.count == 2 {
                let gray = Double(components[0])
                return (gray, gray, gray, Double(components[1]))
            }
        }
        var r: CGFloat = 0
        var g: CGFloat = 0
        var b: CGFloat = 0
        var a: CGFloat = 1
        if resolved.getRed(&r, green: &g, blue: &b, alpha: &a) {
            return (Double(r), Double(g), Double(b), Double(a))
        }
        return (0x0B / 255.0, 0x0B / 255.0, 0x0D / 255.0, 1.0)
    }

    private static func inkTypeIdentifier(_ type: PKInk.InkType) -> String {
        switch type {
        case .pen:
            return "pen"
        case .pencil:
            return "pencil"
        case .marker:
            return "marker"
        case .monoline:
            return "monoline"
        case .fountainPen:
            return "fountainPen"
        case .watercolor:
            return "watercolor"
        case .crayon:
            return "crayon"
        default:
            // Avoid referencing SDK-specific newer cases (e.g. `.reed` in iOS 26+) so
            // Xcode 16 / iOS 18 SDK on macOS and iOS 27 SDK on x86sim both compile cleanly.
            return type.rawValue.split(separator: ".").last.map(String.init) ?? type.rawValue
        }
    }
}
#endif
