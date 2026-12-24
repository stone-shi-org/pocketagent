#if canImport(UIKit) && canImport(UniformTypeIdentifiers)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Entry point for the PocketAgent Share Sheet extension (`com.shifamily.pocketagent.share`).
///
/// Extracts URLs, plain text, images/screenshots, and PDFs/files from `NSExtensionContext`,
/// hands them to `ShareComposeView`, and either uploads immediately or persists into the
/// shared App Group offline capture queue when unreachable.
@objc(ShareViewController)
@MainActor
final class ShareViewController: UIViewController {
    private var hostingController: UIHostingController<ShareComposeRootView>?
    private let viewModel = ShareComposeViewModel()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemGroupedBackground

        let rootView = ShareComposeRootView(
            viewModel: viewModel,
            onCancel: { [weak self] in
                self?.extensionContext?.cancelRequest(withError: ShareExtensionError.cancelled)
            },
            onComplete: { [weak self] in
                self?.extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
            }
        )
        let host = UIHostingController(rootView: rootView)
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        host.view.backgroundColor = .clear
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        host.didMove(toParent: self)
        self.hostingController = host

        let inputItems = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        Task { @MainActor [weak self] in
            let loaded = await Self.extractItems(from: inputItems)
            await self?.viewModel.load(
                payload: loaded.payload,
                attachmentPayloads: loaded.attachments
            )
        }
    }

    private struct LoadedAttachment {
        let meta: ShareAttachmentInput
        let payload: CaptureAttachmentPayload?
    }

    private struct LoadedShare {
        let payload: ExtractedSharePayload
        let attachments: [CaptureAttachmentPayload]
    }

    private static func recordAttachment(
        _ loaded: LoadedAttachment,
        meta: inout [ShareAttachmentInput],
        payloads: inout [CaptureAttachmentPayload]
    ) {
        meta.append(loaded.meta)
        if let payload = loaded.payload,
           payloads.count < SharePayloadExtractor.maxAttachments,
           payload.data.count <= SharePayloadExtractor.maxAttachmentBytes {
            payloads.append(payload)
        }
    }

    private static func extractItems(from items: [NSExtensionItem]) async -> LoadedShare {
        var urls: [String] = []
        var texts: [String] = []
        var attachmentMeta: [ShareAttachmentInput] = []
        var attachmentPayloads: [CaptureAttachmentPayload] = []
        var suggestedTitle: String?

        for item in items {
            if suggestedTitle == nil, let title = item.attributedTitle?.string, !title.isEmpty {
                suggestedTitle = title
            }
            if let contentText = item.attributedContentText?.string,
               !contentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                texts.append(contentText)
            }
            for provider in item.attachments ?? [] {
                if provider.hasItemConformingToTypeIdentifier(UTType.pdf.identifier),
                   let att = await loadFileAttachment(provider: provider, type: .pdf, defaultName: "document.pdf") {
                    recordAttachment(att, meta: &attachmentMeta, payloads: &attachmentPayloads)
                    continue
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier),
                   let att = await loadImageAttachment(provider: provider) {
                    recordAttachment(att, meta: &attachmentMeta, payloads: &attachmentPayloads)
                    continue
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let url = await loadURL(provider: provider) {
                    if url.isFileURL {
                        if let att = loadLocalFile(url: url, suggestedName: provider.suggestedName) {
                            recordAttachment(att, meta: &attachmentMeta, payloads: &attachmentPayloads)
                        }
                    } else {
                        urls.append(url.absoluteString)
                        if suggestedTitle == nil, let name = provider.suggestedName, !name.isEmpty {
                            suggestedTitle = name
                        }
                    }
                    continue
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                   let text = await loadText(provider: provider) {
                    texts.append(text)
                    continue
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
                   let att = await loadFileAttachment(provider: provider, type: .data, defaultName: "shared-file") {
                    recordAttachment(att, meta: &attachmentMeta, payloads: &attachmentPayloads)
                }
            }
        }

        let extracted = SharePayloadExtractor.extract(
            urls: urls,
            texts: texts,
            attachments: attachmentMeta,
            suggestedTitle: suggestedTitle
        )
        return LoadedShare(payload: extracted, attachments: attachmentPayloads)
    }

    private static func loadURL(provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
                if let url = item as? URL {
                    continuation.resume(returning: url)
                } else if let data = item as? Data, let str = String(data: data, encoding: .utf8), let url = URL(string: str) {
                    continuation.resume(returning: url)
                } else if let str = item as? String, let url = URL(string: str) {
                    continuation.resume(returning: url)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    private static func loadText(provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
                if let str = item as? String {
                    continuation.resume(returning: str)
                } else if let data = item as? Data, let str = String(data: data, encoding: .utf8) {
                    continuation.resume(returning: str)
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    private static func loadImageAttachment(provider: NSItemProvider) async -> LoadedAttachment? {
        let suggested = provider.suggestedName
        if let fileAtt = await loadFileAttachment(provider: provider, type: .image, defaultName: "image.jpg") {
            return fileAtt
        }
        return await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.image.identifier, options: nil) { item, _ in
                if let image = item as? UIImage, let data = image.jpegData(compressionQuality: 0.9) {
                    let name = FilenameSanitizer.sanitize(suggested ?? "image.jpg", fallback: "image.jpg")
                    let finalName = name.contains(".") ? name : "\(name).jpg"
                    let meta = ShareAttachmentInput(fileName: finalName, mimeType: "image/jpeg", byteCount: data.count)
                    let payload = data.count <= SharePayloadExtractor.maxAttachmentBytes
                        ? CaptureAttachmentPayload(fileName: finalName, mimeType: "image/jpeg", data: data)
                        : nil
                    continuation.resume(returning: LoadedAttachment(meta: meta, payload: payload))
                } else if let data = item as? Data {
                    let finalName = FilenameSanitizer.sanitize(suggested ?? "image.png", fallback: "image.png")
                    let meta = ShareAttachmentInput(fileName: finalName, mimeType: "image/png", byteCount: data.count)
                    let payload = data.count <= SharePayloadExtractor.maxAttachmentBytes
                        ? CaptureAttachmentPayload(fileName: finalName, mimeType: "image/png", data: data)
                        : nil
                    continuation.resume(returning: LoadedAttachment(meta: meta, payload: payload))
                } else {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    private static func loadFileAttachment(
        provider: NSItemProvider,
        type: UTType,
        defaultName: String
    ) async -> LoadedAttachment? {
        let suggested = provider.suggestedName
        return await withCheckedContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                guard let url else {
                    continuation.resume(returning: nil)
                    return
                }
                continuation.resume(returning: loadLocalFile(url: url, suggestedName: suggested ?? defaultName, fallbackType: type))
            }
        }
    }

    private nonisolated static func loadLocalFile(
        url: URL,
        suggestedName: String?,
        fallbackType: UTType? = nil
    ) -> LoadedAttachment? {
        let accessing = url.startAccessingSecurityScopedResource()
        defer {
            if accessing { url.stopAccessingSecurityScopedResource() }
        }
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? NSNumber else {
            return nil
        }
        let fileName = FilenameSanitizer.sanitize(suggestedName ?? url.lastPathComponent, fallback: "attachment")
        let extType = UTType(filenameExtension: (fileName as NSString).pathExtension) ?? fallbackType
        let mime = extType?.preferredMIMEType ?? "application/octet-stream"
        let byteCount = max(0, size.intValue)
        let meta = ShareAttachmentInput(fileName: fileName, mimeType: mime, byteCount: byteCount)
        // Skip reading oversized files so we never blow the Share Extension's ~120 MB memory cap.
        if byteCount > SharePayloadExtractor.maxAttachmentBytes {
            return LoadedAttachment(meta: meta, payload: nil)
        }
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else {
            return nil
        }
        return LoadedAttachment(
            meta: meta,
            payload: CaptureAttachmentPayload(fileName: fileName, mimeType: mime, data: data)
        )
    }
}

private enum ShareExtensionError: Error {
    case cancelled
}
#endif
