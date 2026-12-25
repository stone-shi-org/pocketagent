#if canImport(UIKit)
import Foundation
import ObjectiveC
import PocketAgentCore
import SwiftUI
import UIKit
#if canImport(VisionKit)
import VisionKit
#endif

/// Presents Apple's native VisionKit document & whiteboard scanner (`VNDocumentCameraViewController`)
/// and converts scanned pages strictly in memory to a multi-page PDF or JPEG page array.
///
/// Zero paid entitlements (reuses `NSCameraUsageDescription`) and never writes raw
/// scans to disk. Compiles cleanly when `VisionKit` is unavailable.
@MainActor
public enum DocumentScannerPresenter {
    private static var coordinatorAssociationKey: UInt8 = 0

    public static var isSupportedOnCurrentDevice: Bool {
        #if canImport(VisionKit)
        return VNDocumentCameraViewController.isSupported
        #else
        return false
        #endif
    }

    @discardableResult
    public static func present(
        request: DocumentScanRequest,
        from presenter: UIViewController,
        onComplete: @escaping @MainActor (DocumentScanResultPayload) -> Void
    ) -> UIViewController? {
        #if canImport(VisionKit)
        guard isSupportedOnCurrentDevice else {
            onComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
            return nil
        }

        let coordinator = DocumentScannerCoordinator(request: request, onComplete: onComplete)
        let scanner = VNDocumentCameraViewController()
        scanner.delegate = coordinator
        scanner.modalPresentationStyle = .fullScreen
        coordinator.attach(scanner: scanner)
        objc_setAssociatedObject(
            scanner,
            &coordinatorAssociationKey,
            coordinator,
            .OBJC_ASSOCIATION_RETAIN_NONATOMIC
        )

        presenter.present(scanner, animated: true)
        return scanner
        #else
        onComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
        return nil
        #endif
    }
}

#if canImport(VisionKit)

/// SwiftUI `UIViewControllerRepresentable` wrapper around `VNDocumentCameraViewController`
/// converting scanned pages strictly in memory (never persisting raw scans on disk).
public struct DocumentScannerView: UIViewControllerRepresentable {
    public let request: DocumentScanRequest
    public let onComplete: @MainActor (DocumentScanResultPayload) -> Void

    public init(
        request: DocumentScanRequest,
        onComplete: @escaping @MainActor (DocumentScanResultPayload) -> Void
    ) {
        self.request = request
        self.onComplete = onComplete
    }

    public func makeCoordinator() -> DocumentScannerCoordinator {
        DocumentScannerCoordinator(request: request, onComplete: onComplete)
    }

    public func makeUIViewController(context: Context) -> VNDocumentCameraViewController {
        let controller = VNDocumentCameraViewController()
        controller.delegate = context.coordinator
        context.coordinator.attach(scanner: controller)
        return controller
    }

    public func updateUIViewController(_ uiViewController: VNDocumentCameraViewController, context: Context) {}
}

@MainActor
public final class DocumentScannerCoordinator: NSObject, VNDocumentCameraViewControllerDelegate {
    private let request: DocumentScanRequest
    private var onComplete: (@MainActor (DocumentScanResultPayload) -> Void)?
    private weak var scannerController: UIViewController?
    private var isFinishing = false

    public init(
        request: DocumentScanRequest,
        onComplete: @escaping @MainActor (DocumentScanResultPayload) -> Void
    ) {
        self.request = request
        self.onComplete = onComplete
        super.init()
    }

    func attach(scanner: UIViewController) {
        self.scannerController = scanner
    }

    func handleUnexpectedDismiss() {
        guard !isFinishing else { return }
        fire(.cancelled(requestId: request.requestId, reason: .dismissed))
    }

    public nonisolated func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
        MainActor.assumeIsolated {
            dismissAndFinish(controller, payload: .cancelled(requestId: request.requestId, reason: .user))
        }
    }

    public nonisolated func documentCameraViewController(
        _ controller: VNDocumentCameraViewController,
        didFailWithError error: Error
    ) {
        MainActor.assumeIsolated {
            dismissAndFinish(controller, payload: .cancelled(requestId: request.requestId, reason: .failed))
        }
    }

    public nonisolated func documentCameraViewController(
        _ controller: VNDocumentCameraViewController,
        didFinishWith scan: VNDocumentCameraScan
    ) {
        let totalScanned = scan.pageCount
        let maxPages = request.maxPages
        let exportedCount = min(totalScanned, maxPages)
        var images: [UIImage] = []
        images.reserveCapacity(max(0, exportedCount))
        for idx in 0..<exportedCount {
            images.append(scan.imageOfPage(at: idx))
        }
        let truncated = totalScanned > maxPages
        MainActor.assumeIsolated {
            guard totalScanned > 0 else {
                dismissAndFinish(controller, payload: .cancelled(requestId: request.requestId, reason: .empty))
                return
            }
            let payload = DocumentScanInMemoryConverter.convert(
                images: images,
                request: request,
                scannedPageCount: totalScanned,
                truncated: truncated
            )
            dismissAndFinish(controller, payload: payload)
        }
    }

    private func dismissAndFinish(
        _ controller: UIViewController,
        payload: DocumentScanResultPayload
    ) {
        guard !isFinishing else { return }
        isFinishing = true
        if controller.presentingViewController != nil && !controller.isBeingDismissed {
            controller.dismiss(animated: true) { [weak self] in
                Task { @MainActor in
                    self?.fire(payload)
                }
            }
        } else {
            fire(payload)
        }
    }

    private func fire(_ payload: DocumentScanResultPayload) {
        isFinishing = true
        guard let handler = onComplete else { return }
        onComplete = nil
        handler(payload)
    }
}
#endif

/// Converts scanned `UIImage` pages strictly in RAM to multi-page PDF or JPEG page
/// payloads within `DocumentScanLimits.maxTotalBytes`. Never writes to disk.
@MainActor
public enum DocumentScanInMemoryConverter {
    private static let qualitySteps: [CGFloat] = [
        CGFloat(DocumentScanLimits.defaultJPEGQuality),
        0.68,
        0.56,
        CGFloat(DocumentScanLimits.minJPEGQuality),
    ]

    public static func convert(
        images: [UIImage],
        request: DocumentScanRequest,
        scannedPageCount: Int,
        truncated: Bool,
        now: Date = Date()
    ) -> DocumentScanResultPayload {
        guard !images.isEmpty else {
            return .cancelled(requestId: request.requestId, reason: .empty)
        }

        let normalized = images.compactMap(normalizeImage)
        guard !normalized.isEmpty else {
            return .cancelled(requestId: request.requestId, reason: .failed)
        }

        let createdAt = Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(now)

        switch request.outputFormat {
        case .pdf:
            return convertToPDF(
                images: normalized,
                request: request,
                scannedPageCount: scannedPageCount,
                truncated: truncated,
                createdAt: createdAt
            )
        case .jpeg:
            return convertToJPEGs(
                images: normalized,
                request: request,
                scannedPageCount: scannedPageCount,
                truncated: truncated,
                createdAt: createdAt
            )
        }
    }

    private static func convertToPDF(
        images: [UIImage],
        request: DocumentScanRequest,
        scannedPageCount: Int,
        truncated: Bool,
        createdAt: String
    ) -> DocumentScanResultPayload {
        for quality in qualitySteps {
            let compressedPages = images.compactMap { image -> UIImage? in
                guard let jpeg = image.jpegData(compressionQuality: quality) else { return nil }
                return UIImage(data: jpeg)
            }
            guard compressedPages.count == images.count else {
                return .cancelled(requestId: request.requestId, reason: .failed)
            }

            let pdfData = renderMultiPagePDF(pages: compressedPages)
            if pdfData.count <= DocumentScanLimits.maxTotalBytes {
                return .donePDF(
                    requestId: request.requestId,
                    pdfBase64: pdfData.base64EncodedString(),
                    byteLength: pdfData.count,
                    pageCount: compressedPages.count,
                    scannedPageCount: scannedPageCount,
                    truncated: truncated,
                    createdAt: createdAt
                )
            }
        }
        return .cancelled(requestId: request.requestId, reason: .tooLarge)
    }

    private static func convertToJPEGs(
        images: [UIImage],
        request: DocumentScanRequest,
        scannedPageCount: Int,
        truncated: Bool,
        createdAt: String
    ) -> DocumentScanResultPayload {
        for quality in qualitySteps {
            var pages: [DocumentScanJPEGPage] = []
            pages.reserveCapacity(images.count)
            var totalBytes = 0
            var failedEncoding = false

            for (index, image) in images.enumerated() {
                guard let data = image.jpegData(compressionQuality: quality) else {
                    failedEncoding = true
                    break
                }
                totalBytes += data.count
                let widthPx = max(1, Int((image.size.width * image.scale).rounded()))
                let heightPx = max(1, Int((image.size.height * image.scale).rounded()))
                pages.append(DocumentScanJPEGPage(
                    index: index,
                    mimeType: "image/jpeg",
                    jpegBase64: data.base64EncodedString(),
                    widthPx: widthPx,
                    heightPx: heightPx,
                    byteLength: data.count
                ))
            }

            if failedEncoding {
                return .cancelled(requestId: request.requestId, reason: .failed)
            }
            if totalBytes <= DocumentScanLimits.maxTotalBytes {
                return .doneJPEG(
                    requestId: request.requestId,
                    pages: pages,
                    byteLength: totalBytes,
                    scannedPageCount: scannedPageCount,
                    truncated: truncated,
                    createdAt: createdAt
                )
            }
        }
        return .cancelled(requestId: request.requestId, reason: .tooLarge)
    }

    private static func normalizeImage(_ image: UIImage) -> UIImage? {
        let rawWidth = Double(image.size.width * image.scale)
        let rawHeight = Double(image.size.height * image.scale)
        guard let bounded = DocumentScanRequestValidator.boundedPixelSize(
            widthPx: rawWidth,
            heightPx: rawHeight,
            maxDimension: DocumentScanLimits.maxPagePixelDimension
        ) else {
            return nil
        }

        let targetSize = CGSize(width: bounded.widthPx, height: bounded.heightPx)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        return renderer.image { _ in
            UIColor.white.setFill()
            UIRectFill(CGRect(origin: .zero, size: targetSize))
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
    }

    private static func renderMultiPagePDF(pages: [UIImage]) -> Data {
        let renderer = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792))
        return renderer.pdfData { context in
            for page in pages {
                let widthPt = max(1, page.size.width)
                let heightPt = max(1, page.size.height)
                // Fit into standard 72-dpi page bounds preserving exact scanned aspect ratio.
                let maxEdgePt: CGFloat = 792
                let scale = max(widthPt, heightPt) > maxEdgePt ? (maxEdgePt / max(widthPt, heightPt)) : 1.0
                let bounds = CGRect(
                    x: 0,
                    y: 0,
                    width: max(1, (widthPt * scale).rounded()),
                    height: max(1, (heightPt * scale).rounded())
                )
                context.beginPage(withBounds: bounds, pageInfo: [:])
                page.draw(in: bounds)
            }
        }
    }
}
#endif
