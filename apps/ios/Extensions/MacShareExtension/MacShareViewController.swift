#if os(macOS) && canImport(AppKit) && canImport(UniformTypeIdentifiers)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI
import UniformTypeIdentifiers

/// Entry point for the `PaidRelease`-only macOS Share Extension
/// (`com.shifamily.pocketagent.macos.share`, PA-428), embedded strictly inside
/// `PocketAgentMacPaid`.
///
/// Extracts text, URLs, images, PDFs, and Finder files from `NSExtensionContext`,
/// hands them to `MacShareComposeViewModel`, and either sends directly over same-origin
/// HTTPS/HTTP, persists into `OfflineCaptureQueueStore`, or hands off to the main app.
///
/// Fail-closed invariant: checks `SharedAppLockStateChecker` BEFORE reading shared
/// attachments or Keychain cookies so a locked app never exposes metadata or buffers content.
@objc(MacShareViewController)
@MainActor
final class MacShareViewController: NSViewController {
    private let viewModel = MacShareComposeViewModel()
    private var hostingView: NSHostingView<MacShareComposeRootView>?

    override func loadView() {
        let initialSize = NSSize(width: 460, height: 520)
        self.preferredContentSize = initialSize
        let containerView = NSView(frame: NSRect(origin: .zero, size: initialSize))

        let rootView = MacShareComposeRootView(
            viewModel: viewModel,
            onCancel: { [weak self] in
                self?.extensionContext?.cancelRequest(withError: MacShareExtensionError.cancelled)
            },
            onComplete: { [weak self] in
                self?.extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
            },
            onOpenMainApp: { [weak self] url in
                guard let self else { return }
                let ctx = self.extensionContext
                ctx?.open(url) { [weak self] _ in
                    Task { @MainActor [weak self] in
                        self?.extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
                    }
                }
            }
        )
        let host = NSHostingView(rootView: rootView)
        host.translatesAutoresizingMaskIntoConstraints = false
        containerView.addSubview(host)
        NSLayoutConstraint.activate([
            host.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            host.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            host.topAnchor.constraint(equalTo: containerView.topAnchor),
            host.bottomAnchor.constraint(equalTo: containerView.bottomAnchor),
        ])
        self.hostingView = host
        self.view = containerView
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        // Fail closed before extracting shared items from Safari/Finder while App Lock is active.
        let container = AppGroupContainerResolver.resolve()
        if MacSharedAppLockStateChecker(paths: container.paths).isLockedForHeadlessExecution() {
            viewModel.loadLocked()
            return
        }

        let inputItems = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        Task { @MainActor [weak self] in
            let loaded = await Self.extractItems(from: inputItems)
            await self?.viewModel.load(
                payload: loaded.payload,
                attachmentPayloads: loaded.attachments
            )
        }
    }

    private struct LoadedAttachment: Sendable {
        let meta: ShareAttachmentInput?
        let payload: CaptureAttachmentPayload?
        let warning: String?
    }

    private struct LoadedShare: Sendable {
        let payload: ExtractedSharePayload
        let attachments: [CaptureAttachmentPayload]
    }

    private static func recordAttachment(
        _ loaded: LoadedAttachment,
        meta: inout [ShareAttachmentInput],
        payloads: inout [CaptureAttachmentPayload],
        warnings: inout [String]
    ) {
        if let warning = loaded.warning {
            warnings.append(warning)
        }
        if let inputMeta = loaded.meta {
            meta.append(inputMeta)
        }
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
        var extraWarnings: [String] = []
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
                    recordAttachment(att, meta: &attachmentMeta, payloads: &attachmentPayloads, warnings: &extraWarnings)
                    continue
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier),
                   let att = await loadImageAttachment(provider: provider) {
                    recordAttachment(att, meta: &attachmentMeta, payloads: &attachmentPayloads, warnings: &extraWarnings)
                    continue
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier),
                   let url = await loadURL(provider: provider, typeIdentifier: UTType.fileURL.identifier),
                   url.isFileURL {
                    if let att = loadLocalFile(url: url, suggestedName: provider.suggestedName) {
                        recordAttachment(att, meta: &attachmentMeta, payloads: &attachmentPayloads, warnings: &extraWarnings)
                    }
                    continue
                }
                if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let url = await loadURL(provider: provider, typeIdentifier: UTType.url.identifier) {
                    if url.isFileURL {
                        if let att = loadLocalFile(url: url, suggestedName: provider.suggestedName) {
                            recordAttachment(att, meta: &attachmentMeta, payloads: &attachmentPayloads, warnings: &extraWarnings)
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
                if provider.hasItemConformingToTypeIdentifier(UTType.data.identifier),
                   let att = await loadFileAttachment(provider: provider, type: .data, defaultName: "shared-file") {
                    recordAttachment(att, meta: &attachmentMeta, payloads: &attachmentPayloads, warnings: &extraWarnings)
                }
            }
        }

        let extracted = SharePayloadExtractor.extract(
            urls: urls,
            texts: texts,
            attachments: attachmentMeta,
            suggestedTitle: suggestedTitle
        )
        let mergedWarnings = extracted.warnings + extraWarnings.filter { !extracted.warnings.contains($0) }
        let finalPayload = ExtractedSharePayload(
            kind: extracted.kind,
            urlString: extracted.urlString,
            text: extracted.text,
            title: extracted.title,
            attachments: extracted.attachments,
            suggestedDestination: extracted.suggestedDestination,
            warnings: mergedWarnings
        )
        return LoadedShare(payload: finalPayload, attachments: attachmentPayloads)
    }

    private static func loadURL(provider: NSItemProvider, typeIdentifier: String) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, _ in
                if let url = item as? URL {
                    continuation.resume(returning: url)
                } else if let nsURL = item as? NSURL, let url = nsURL as URL? {
                    continuation.resume(returning: url)
                } else if let data = item as? Data,
                          let str = String(data: data, encoding: .utf8),
                          let url = URL(string: str.trimmingCharacters(in: .whitespacesAndNewlines)) {
                    continuation.resume(returning: url)
                } else if let str = item as? String,
                          let url = URL(string: str.trimmingCharacters(in: .whitespacesAndNewlines)) {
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
                if let image = item as? NSImage,
                   let tiff = image.tiffRepresentation,
                   let rep = NSBitmapImageRep(data: tiff),
                   let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.9]) {
                    let name = FilenameSanitizer.sanitize(suggested ?? "image.jpg", fallback: "image.jpg")
                    let finalName = name.contains(".") ? name : "\(name).jpg"
                    let validation = MacShareExtensionPolicy.validateLocalFile(
                        fileName: finalName,
                        byteCount: data.count,
                        isDirectory: false,
                        mimeType: "image/jpeg"
                    )
                    continuation.resume(returning: makeLoadedAttachment(from: validation, data: data))
                } else if let data = item as? Data {
                    let finalName = FilenameSanitizer.sanitize(suggested ?? "image.png", fallback: "image.png")
                    let validation = MacShareExtensionPolicy.validateLocalFile(
                        fileName: finalName,
                        byteCount: data.count,
                        isDirectory: false,
                        mimeType: "image/png"
                    )
                    continuation.resume(returning: makeLoadedAttachment(from: validation, data: data))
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
        var isDir: ObjCBool = false
        let exists = FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir)
        let candidateName = suggestedName ?? url.lastPathComponent
        if exists && isDir.boolValue {
            let validation = MacShareExtensionPolicy.validateLocalFile(
                fileName: candidateName,
                byteCount: nil,
                isDirectory: true,
                mimeType: nil
            )
            return makeLoadedAttachment(from: validation, data: nil)
        }
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        let byteCount = (attrs?[.size] as? NSNumber)?.intValue
        let safeName = FilenameSanitizer.sanitize(candidateName, fallback: "shared-file")
        let extType = UTType(filenameExtension: (safeName as NSString).pathExtension) ?? fallbackType
        let mime = extType?.preferredMIMEType ?? "application/octet-stream"

        let validation = MacShareExtensionPolicy.validateLocalFile(
            fileName: safeName,
            byteCount: byteCount,
            isDirectory: false,
            mimeType: mime
        )
        guard case .accepted = validation else {
            return makeLoadedAttachment(from: validation, data: nil)
        }
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else {
            return LoadedAttachment(
                meta: nil,
                payload: nil,
                warning: "\"\(safeName)\" could not be read."
            )
        }
        return makeLoadedAttachment(from: validation, data: data)
    }

    private nonisolated static func makeLoadedAttachment(
        from validation: MacShareFileValidationResult,
        data: Data?
    ) -> LoadedAttachment {
        switch validation {
        case .accepted(let input):
            let payload = data.map {
                CaptureAttachmentPayload(fileName: input.fileName, mimeType: input.mimeType, data: $0)
            }
            return LoadedAttachment(meta: input, payload: payload, warning: nil)
        case .rejectedDirectory(_, let warning),
             .rejectedTooLarge(_, let warning),
             .rejectedUnreadable(_, let warning):
            return LoadedAttachment(meta: nil, payload: nil, warning: warning)
        }
    }
}

private enum MacShareExtensionError: Error {
    case cancelled
}
#endif
