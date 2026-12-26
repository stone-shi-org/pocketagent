#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UIKit
import WebKit

/// Handles `WKDownload` transfers (attachments, PDFs, JSONL exports) by writing
/// to a unique sanitized temp path and presenting the native iOS Share Sheet /
/// Save to Files (`UIActivityViewController`).
@MainActor
public final class DownloadHandler: NSObject, WKDownloadDelegate {
    private struct ActiveDownload {
        let download: WKDownload
        weak var presenter: UIViewController?
        var directoryURL: URL?
        var fileURL: URL?
    }

    private var active: [ObjectIdentifier: ActiveDownload] = [:]
    private let isLockedProvider: @MainActor () -> Bool

    public init(isLockedProvider: @escaping @MainActor () -> Bool = { false }) {
        self.isLockedProvider = isLockedProvider
        super.init()
    }

    public func attach(_ download: WKDownload, presenter: UIViewController) {
        download.delegate = self
        active[ObjectIdentifier(download)] = ActiveDownload(download: download, presenter: presenter)
    }

    public func cancelAll() {
        let entries = active.values
        active.removeAll()
        for entry in entries {
            entry.download.cancel(nil)
            cleanup(entry.directoryURL)
        }
    }

    public func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping @MainActor (URL?) -> Void
    ) {
        let key = ObjectIdentifier(download)
        let safeName = FilenameSanitizer.sanitize(suggestedFilename)
        let baseDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentDownloads", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)

        do {
            try FileManager.default.createDirectory(at: baseDir, withIntermediateDirectories: true)
            let destination = baseDir.appendingPathComponent(safeName, isDirectory: false)
            active[key]?.directoryURL = baseDir
            active[key]?.fileURL = destination
            completionHandler(destination)
        } catch {
            active.removeValue(forKey: key)
            completionHandler(nil)
        }
    }

    public func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        guard let entry = active.removeValue(forKey: key),
              let fileURL = entry.fileURL else {
            return
        }
        guard AppLockPolicy.allows(.modalPresentation, isLocked: isLockedProvider()),
              let presenter = entry.presenter?.topmostPresentedViewController else {
            cleanup(entry.directoryURL)
            return
        }

        let directoryURL = entry.directoryURL
        let sheet = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, _, _, _ in
            Task { @MainActor in
                if let directoryURL {
                    try? FileManager.default.removeItem(at: directoryURL)
                }
            }
        }

        if let popover = sheet.popoverPresentationController {
            let bounds = presenter.view.bounds
            let insets = presenter.view.safeAreaInsets
            let anchor = ExternalDisplayLayout.centeredPopoverAnchor(
                boundsWidth: Double(bounds.width),
                boundsHeight: Double(bounds.height),
                safeTop: Double(insets.top),
                safeBottom: Double(insets.bottom),
                safeLeading: Double(insets.left),
                safeTrailing: Double(insets.right)
            )
            popover.sourceView = presenter.view
            popover.sourceRect = CGRect(
                x: anchor.x,
                y: anchor.y,
                width: anchor.width,
                height: anchor.height
            )
            popover.permittedArrowDirections = []
        }

        presenter.present(sheet, animated: true)
    }

    public func download(
        _ download: WKDownload,
        didFailWithError error: Error,
        resumeData: Data?
    ) {
        let key = ObjectIdentifier(download)
        let entry = active.removeValue(forKey: key)
        cleanup(entry?.directoryURL)

        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }

        guard AppLockPolicy.allows(.modalPresentation, isLocked: isLockedProvider()),
              let presenter = entry?.presenter?.topmostPresentedViewController else { return }
        let alert = UIAlertController(
            title: "Download failed",
            message: error.localizedDescription,
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        presenter.present(alert, animated: true)
    }

    private func cleanup(_ directoryURL: URL?) {
        guard let directoryURL else { return }
        try? FileManager.default.removeItem(at: directoryURL)
    }
}
#endif
