import Foundation
import PocketAgentCore
import SwiftUI
import UniformTypeIdentifiers
#if os(iOS)
import PhotosUI
import UIKit
#elseif os(macOS)
import AppKit
#endif

// MARK: - In-Memory Vault Attachment Payload & Drop / Picker Support (PA-456)

/// Strictly in-memory picked or dropped file payload ready to stream to
/// `POST [/h/<hostId>]/api/notes/vaults/:id/attachments`.
///
/// Privacy invariant: never persists copies to disk; any temporary URL provided by
/// system drop providers or file pickers is read strictly into RAM and immediately
/// cleaned up before returning.
public struct SharedNotesPickedAttachment: Sendable {
    public let fileName: String
    public let mimeType: String
    public let data: Data

    public init(fileName: String, mimeType: String, data: Data) {
        self.fileName = fileName
        self.mimeType = mimeType
        self.data = data
    }
}

private final class LockedAttachmentCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [SharedNotesPickedAttachment] = []

    func append(_ item: SharedNotesPickedAttachment) {
        lock.lock()
        items.append(item)
        lock.unlock()
    }

    func snapshot() -> [SharedNotesPickedAttachment] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }
}

public enum SharedNotesAttachmentLoader {
    public static let acceptedDropTypes: [UTType] = [.image, .pdf, .fileURL, .data]

    public static func mimeType(for url: URL) -> String {
        if let type = UTType(filenameExtension: url.pathExtension),
           let mime = type.preferredMIMEType {
            return mime
        }
        return "application/octet-stream"
    }

    /// Reads a local/security-scoped URL strictly into RAM while respecting the
    /// 20 MiB attachment limit, releasing security-scoped access immediately.
    public static func readFileURLIntoRAM(_ url: URL) throws -> SharedNotesPickedAttachment {
        let accessed = url.startAccessingSecurityScopedResource()
        defer {
            if accessed {
                url.stopAccessingSecurityScopedResource()
            }
        }
        if let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
           let size = values.fileSize,
           size > NativeNotesPathPolicy.maxAttachmentUploadBytes {
            throw NativeNotesError.serverError(
                statusCode: 413,
                message: "Selected file exceeds the 20 MB attachment upload limit."
            )
        }
        let data = try Data(contentsOf: url, options: [.mappedIfSafe])
        guard !data.isEmpty else {
            throw NativeNotesError.serverError(statusCode: 400, message: "Selected file is empty.")
        }
        guard data.count <= NativeNotesPathPolicy.maxAttachmentUploadBytes else {
            throw NativeNotesError.serverError(
                statusCode: 413,
                message: "Selected file exceeds the 20 MB attachment upload limit."
            )
        }
        let name = NativeNotesPathPolicy.sanitizeAttachmentFileName(url.lastPathComponent)
        return SharedNotesPickedAttachment(
            fileName: name,
            mimeType: mimeType(for: url),
            data: data
        )
    }

    /// Loads dropped `NSItemProvider`s into RAM, wiping any temporary file-representation
    /// copies created by `loadFileRepresentation` immediately in a `defer` block.
    public static func loadDroppedProviders(
        _ providers: [NSItemProvider],
        completion: @escaping @MainActor ([SharedNotesPickedAttachment]) -> Void
    ) {
        let capped = Array(providers.prefix(5))
        guard !capped.isEmpty else {
            Task { @MainActor in completion([]) }
            return
        }
        let group = DispatchGroup()
        let collector = LockedAttachmentCollector()

        for (index, provider) in capped.enumerated() {
            if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                group.enter()
                provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                    defer { group.leave() }
                    let url: URL?
                    if let u = item as? URL {
                        url = u
                    } else if let data = item as? Data {
                        url = URL(dataRepresentation: data, relativeTo: nil)
                    } else {
                        url = nil
                    }
                    guard let fileURL = url, fileURL.isFileURL,
                          let loaded = try? Self.readFileURLIntoRAM(fileURL) else {
                        return
                    }
                    collector.append(loaded)
                }
            } else if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                group.enter()
                let suggestedRaw = provider.suggestedName
                provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                    defer { group.leave() }
                    guard let data, !data.isEmpty, data.count <= NativeNotesPathPolicy.maxAttachmentUploadBytes else {
                        return
                    }
                    let isPNG = data.prefix(4) == Data([0x89, 0x50, 0x4E, 0x47])
                    let ext = isPNG ? "png" : "jpg"
                    let mime = isPNG ? "image/png" : "image/jpeg"
                    let suggested = suggestedRaw.map {
                        NativeNotesPathPolicy.sanitizeAttachmentFileName($0, fallbackExtension: ext)
                    } ?? "dropped-image-\(index + 1).\(ext)"
                    let finalName = NativeNotesPathPolicy.fileExtension(of: suggested).isEmpty
                        ? "\(suggested).\(ext)"
                        : suggested
                    collector.append(SharedNotesPickedAttachment(fileName: finalName, mimeType: mime, data: data))
                }
            } else if provider.hasItemConformingToTypeIdentifier(UTType.pdf.identifier) {
                group.enter()
                let suggestedRaw = provider.suggestedName
                provider.loadDataRepresentation(forTypeIdentifier: UTType.pdf.identifier) { data, _ in
                    defer { group.leave() }
                    guard let data, !data.isEmpty, data.count <= NativeNotesPathPolicy.maxAttachmentUploadBytes else {
                        return
                    }
                    let suggested = suggestedRaw.map {
                        NativeNotesPathPolicy.sanitizeAttachmentFileName($0, fallbackExtension: "pdf")
                    } ?? "dropped-\(index + 1).pdf"
                    let finalName = suggested.lowercased().hasSuffix(".pdf") ? suggested : "\(suggested).pdf"
                    collector.append(SharedNotesPickedAttachment(fileName: finalName, mimeType: "application/pdf", data: data))
                }
            }
        }

        group.notify(queue: .main) {
            let snapshot = collector.snapshot()
            Task { @MainActor in
                completion(snapshot)
            }
        }
    }
}

#if os(iOS)
/// Zero-temp-file camera capture sheet returning JPEG `Data` strictly in RAM.
public struct SharedNotesIOSCameraPicker: UIViewControllerRepresentable {
    public let onCaptured: @MainActor (SharedNotesPickedAttachment) -> Void
    public let onCancel: @MainActor () -> Void

    public init(
        onCaptured: @escaping @MainActor (SharedNotesPickedAttachment) -> Void,
        onCancel: @escaping @MainActor () -> Void
    ) {
        self.onCaptured = onCaptured
        self.onCancel = onCancel
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(onCaptured: onCaptured, onCancel: onCancel)
    }

    public func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    public func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    @MainActor
    public final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onCaptured: @MainActor (SharedNotesPickedAttachment) -> Void
        let onCancel: @MainActor () -> Void

        init(
            onCaptured: @escaping @MainActor (SharedNotesPickedAttachment) -> Void,
            onCancel: @escaping @MainActor () -> Void
        ) {
            self.onCaptured = onCaptured
            self.onCancel = onCancel
        }

        public func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCancel()
        }

        public func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            guard let image = info[.originalImage] as? UIImage,
                  let data = image.jpegData(compressionQuality: 0.85),
                  !data.isEmpty,
                  data.count <= NativeNotesPathPolicy.maxAttachmentUploadBytes else {
                onCancel()
                return
            }
            let stamp = Int(Date().timeIntervalSince1970)
            onCaptured(SharedNotesPickedAttachment(
                fileName: "camera-\(stamp).jpg",
                mimeType: "image/jpeg",
                data: data
            ))
        }
    }
}
#endif

#if os(macOS)
@MainActor
public enum SharedNotesMacAttachmentPanel {
    /// Opens an AppKit `NSOpenPanel` and streams selected files strictly into RAM.
    public static func pickFilesIntoRAM(isLocked: Bool) -> [SharedNotesPickedAttachment] {
        guard !isLocked else { return [] }
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = true
        panel.allowedContentTypes = [.image, .pdf, .item]
        panel.prompt = "Upload to Vault"
        guard panel.runModal() == .OK else { return [] }
        var loaded: [SharedNotesPickedAttachment] = []
        for url in panel.urls.prefix(5) {
            if let item = try? SharedNotesAttachmentLoader.readFileURLIntoRAM(url) {
                loaded.append(item)
            }
        }
        return loaded
    }
}
#endif
