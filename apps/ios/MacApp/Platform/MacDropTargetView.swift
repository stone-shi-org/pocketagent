#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI
import UniformTypeIdentifiers
import WebKit

/// `WKWebView` subclass intercepting macOS drag-and-drop so payloads pass through
/// `DropPayloadValidator` (max 5 items / 20 MiB cap, allowlisted raster images /
/// PDFs / plain text / HTTP(S) URLs) and are strictly denied while App Lock is
/// active or off-origin (PA-417).
@MainActor
final class PocketAgentMacWebView: WKWebView {
    var isDropAllowed: (() -> Bool)?
    var onDropValidated: ((ValidatedDropBatch) -> Void)?

    private let dropOverlay = MacDropZoneOverlayView()
    private var activeLoadTask: Task<Void, Never>?

    static let acceptedPasteboardTypes: [NSPasteboard.PasteboardType] = [
        .fileURL,
        .URL,
        .pdf,
        .png,
        .tiff,
        .string,
    ]

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        registerForDraggedTypes(Self.acceptedPasteboardTypes)
        installOverlay()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        registerForDraggedTypes(Self.acceptedPasteboardTypes)
        installOverlay()
    }

    private func installOverlay() {
        dropOverlay.translatesAutoresizingMaskIntoConstraints = false
        dropOverlay.isHidden = true
        addSubview(dropOverlay)
        NSLayoutConstraint.activate([
            dropOverlay.leadingAnchor.constraint(equalTo: leadingAnchor),
            dropOverlay.trailingAnchor.constraint(equalTo: trailingAnchor),
            dropOverlay.topAnchor.constraint(equalTo: topAnchor),
            dropOverlay.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    /// Cancels any in-flight extraction and hides the hover overlay (e.g. on App Lock or teardown).
    func cancelActiveDrop() {
        activeLoadTask?.cancel()
        activeLoadTask = nil
        dropOverlay.setVisible(false)
    }

    private func canAccept(_ sender: NSDraggingInfo) -> Bool {
        guard isDropAllowed?() == true else { return false }
        let pb = sender.draggingPasteboard
        guard let types = pb.types else { return false }
        return Self.acceptedPasteboardTypes.contains(where: { types.contains($0) })
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard canAccept(sender) else {
            dropOverlay.setVisible(false)
            return []
        }
        let count = sender.draggingPasteboard.pasteboardItems?.count ?? 1
        dropOverlay.updateItemCount(min(max(1, count), DropPayloadLimits.maxItems))
        addSubview(dropOverlay, positioned: .above, relativeTo: nil)
        dropOverlay.setVisible(true)
        return .copy
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard canAccept(sender) else {
            dropOverlay.setVisible(false)
            return []
        }
        return .copy
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        dropOverlay.setVisible(false)
    }

    override func draggingEnded(_ sender: NSDraggingInfo) {
        dropOverlay.setVisible(false)
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let allowed = canAccept(sender)
        if !allowed {
            dropOverlay.setVisible(false)
        }
        return allowed
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        dropOverlay.setVisible(false)
        guard isDropAllowed?() == true else { return false }

        let snapshots = Self.snapshotPasteboard(sender.draggingPasteboard)
        guard !snapshots.isEmpty else { return false }

        activeLoadTask?.cancel()
        activeLoadTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.activeLoadTask = nil }

            let candidates = await Task.detached(priority: .userInitiated) {
                snapshots.compactMap { Self.buildCandidate(from: $0) }
            }.value

            guard !Task.isCancelled, self.isDropAllowed?() == true else { return }
            let batch = DropPayloadValidator.validate(candidates: candidates)
            self.onDropValidated?(batch)
        }
        return true
    }

    // MARK: - Pasteboard Snapshot & Bounded Reading

    enum PasteboardSnapshot: Sendable {
        case fileURL(URL)
        case webURL(String)
        case pdfData(Data)
        case pngData(Data)
        case tiffData(Data)
        case plainText(String)
    }

    static func snapshotPasteboard(_ pb: NSPasteboard) -> [PasteboardSnapshot] {
        guard let items = pb.pasteboardItems, !items.isEmpty else { return [] }
        var out: [PasteboardSnapshot] = []
        let cap = DropPayloadLimits.maxItems + 1

        for item in items.prefix(cap) {
            if let urlStr = item.string(forType: .fileURL),
               let url = URL(string: urlStr),
               url.isFileURL {
                out.append(.fileURL(url))
                continue
            }
            if let pdfData = item.data(forType: .pdf), !pdfData.isEmpty {
                out.append(.pdfData(pdfData))
                continue
            }
            if let pngData = item.data(forType: .png), !pngData.isEmpty {
                out.append(.pngData(pngData))
                continue
            }
            if let tiffData = item.data(forType: .tiff), !tiffData.isEmpty {
                out.append(.tiffData(tiffData))
                continue
            }
            if let urlStr = item.string(forType: .URL) {
                let trimmed = urlStr.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty, !trimmed.lowercased().hasPrefix("file://") {
                    out.append(.webURL(trimmed))
                    continue
                }
            }
            if let text = item.string(forType: .string), !text.isEmpty {
                out.append(.plainText(text))
                continue
            }
        }
        return out
    }

    nonisolated static func buildCandidate(from snapshot: PasteboardSnapshot) -> RawDropCandidate? {
        let maxBytes = DropPayloadLimits.maxFileBytes
        switch snapshot {
        case .fileURL(let url):
            return readFileURLCandidate(url, maxBytes: maxBytes)
        case .webURL(let rawURL):
            return RawDropCandidate(
                kind: .url,
                mimeType: DropPayloadValidator.allowedURLMimeType,
                urlString: rawURL
            )
        case .pdfData(let data):
            return RawDropCandidate(
                kind: .pdf,
                filename: "document.pdf",
                mimeType: DropPayloadValidator.allowedPDFMimeType,
                fileExtension: "pdf",
                data: data.count > maxBytes ? Data(data.prefix(64)) : data,
                reportedByteCount: data.count > maxBytes ? data.count : nil
            )
        case .pngData(let data):
            return RawDropCandidate(
                kind: .image,
                filename: "image.png",
                mimeType: "image/png",
                registeredTypeIdentifiers: ["public.png"],
                fileExtension: "png",
                data: data.count > maxBytes ? Data(data.prefix(64)) : data,
                reportedByteCount: data.count > maxBytes ? data.count : nil
            )
        case .tiffData(let data):
            if data.count > maxBytes {
                return RawDropCandidate(
                    kind: .image,
                    filename: "image.tiff",
                    mimeType: "image/tiff",
                    registeredTypeIdentifiers: ["public.tiff"],
                    fileExtension: "tiff",
                    data: Data(data.prefix(64)),
                    reportedByteCount: data.count
                )
            }
            if let rep = NSBitmapImageRep(data: data),
               let png = rep.representation(using: .png, properties: [:]),
               !png.isEmpty {
                return RawDropCandidate(
                    kind: .image,
                    filename: "image.png",
                    mimeType: "image/png",
                    registeredTypeIdentifiers: ["public.png"],
                    fileExtension: "png",
                    data: png
                )
            }
            return RawDropCandidate(
                kind: .image,
                filename: "image.tiff",
                mimeType: "image/tiff",
                registeredTypeIdentifiers: ["public.tiff"],
                fileExtension: "tiff",
                data: data
            )
        case .plainText(let text):
            let utf8 = Data(text.utf8)
            guard let decoded = DropPayloadValidator.decodeAndTruncateUTF8Text(utf8) else {
                return nil
            }
            return RawDropCandidate(
                kind: .text,
                mimeType: DropPayloadValidator.allowedTextMimeType,
                text: decoded.text,
                textWasTruncated: decoded.wasTruncated
            )
        }
    }

    nonisolated static func readFileURLCandidate(_ url: URL, maxBytes: Int = DropPayloadLimits.maxFileBytes) -> RawDropCandidate? {
        let resolved = url.standardizedFileURL
        guard let values = try? resolved.resourceValues(forKeys: [.isDirectoryKey, .contentTypeKey, .fileSizeKey]),
              values.isDirectory != true else {
            return nil
        }
        let fileName = resolved.lastPathComponent
        let fileExt = resolved.pathExtension.isEmpty ? nil : resolved.pathExtension
        let contentType = values.contentType ?? fileExt.flatMap { UTType(filenameExtension: $0) }
        let typeIDs = contentType.map { [$0.identifier] } ?? []

        if let contentType, contentType.conforms(to: .pdf) {
            return readBoundedBinary(
                url: resolved,
                kind: .pdf,
                filename: fileName,
                mimeType: DropPayloadValidator.allowedPDFMimeType,
                registeredTypeIdentifiers: nil,
                fileExtension: fileExt,
                fileSize: values.fileSize,
                maxBytes: maxBytes
            )
        }

        if let contentType, contentType.conforms(to: .image) {
            guard let resolvedImg = DropPayloadValidator.resolveAllowedImageType(
                registeredTypeIdentifiers: typeIDs,
                filename: fileName
            ) else {
                return RawDropCandidate(
                    kind: .image,
                    filename: fileName,
                    mimeType: nil,
                    registeredTypeIdentifiers: typeIDs,
                    fileExtension: fileExt,
                    data: nil
                )
            }
            return readBoundedBinary(
                url: resolved,
                kind: .image,
                filename: fileName,
                mimeType: resolvedImg.mimeType,
                registeredTypeIdentifiers: typeIDs,
                fileExtension: fileExt,
                fileSize: values.fileSize,
                maxBytes: maxBytes
            )
        }

        if let contentType, contentType.conforms(to: .plainText) || contentType.conforms(to: .utf8PlainText) {
            let maxTextBytes = DropPayloadLimits.maxTextScalars * 4 + 16
            guard let handle = try? FileHandle(forReadingFrom: resolved) else { return nil }
            defer { try? handle.close() }
            guard let data = (try? handle.read(upToCount: maxTextBytes)) ?? nil,
                  !data.isEmpty,
                  let decoded = DropPayloadValidator.decodeAndTruncateUTF8Text(data) else {
                return nil
            }
            let wasTruncated = decoded.wasTruncated || (values.fileSize ?? 0) > data.count
            return RawDropCandidate(
                kind: .text,
                filename: fileName,
                mimeType: DropPayloadValidator.allowedTextMimeType,
                text: decoded.text,
                textWasTruncated: wasTruncated
            )
        }

        // Unsupported file type — emit a candidate without loading contents so
        // `DropPayloadValidator` produces a clean `.disallowedMimeType` warning.
        return RawDropCandidate(
            kind: .image,
            filename: fileName,
            mimeType: contentType?.preferredMIMEType,
            registeredTypeIdentifiers: typeIDs,
            fileExtension: fileExt,
            data: nil
        )
    }

    private nonisolated static func readBoundedBinary(
        url: URL,
        kind: DropPayloadItemKind,
        filename: String,
        mimeType: String,
        registeredTypeIdentifiers: [String]?,
        fileExtension: String?,
        fileSize: Int?,
        maxBytes: Int
    ) -> RawDropCandidate? {
        if let fileSize, fileSize > maxBytes {
            let headerData: Data?
            if let handle = try? FileHandle(forReadingFrom: url) {
                defer { try? handle.close() }
                headerData = (try? handle.read(upToCount: 64)) ?? nil
            } else {
                headerData = nil
            }
            return RawDropCandidate(
                kind: kind,
                filename: filename,
                mimeType: mimeType,
                registeredTypeIdentifiers: registeredTypeIdentifiers,
                fileExtension: fileExtension,
                data: headerData,
                reportedByteCount: fileSize
            )
        }
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard let data = (try? handle.read(upToCount: maxBytes + 1)) ?? nil, !data.isEmpty else {
            return nil
        }
        return RawDropCandidate(
            kind: kind,
            filename: filename,
            mimeType: mimeType,
            registeredTypeIdentifiers: registeredTypeIdentifiers,
            fileExtension: fileExtension,
            data: data
        )
    }
}

/// Dispatches validated drag-and-drop batches into `WKWebView` using `callAsyncJavaScript`
/// and `BridgeJSON.safeAsyncDispatchScriptBody` (zero untrusted string interpolation).
@MainActor
enum MacNativeDropDispatcher {
    static let eventName = "pocketagent:native-drop"

    static func dispatch(
        _ payload: NativeDropEventPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        guard let originGuard,
              originGuard.isAllowed(url: webView.url, isMainFrame: true) else {
            return
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(payload),
              let payloadJSON = String(data: data, encoding: .utf8) else {
            return
        }
        let arguments: [String: Any] = [
            "eventName": eventName,
            "allowedOrigin": originGuard.allowedOrigin.serialized,
            "payloadJSON": payloadJSON,
        ]
        webView.callAsyncJavaScript(
            BridgeJSON.safeAsyncDispatchScriptBody,
            arguments: arguments,
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }
}

/// Subtle translucent drop-zone highlight overlay displayed while dragging accepted items.
@MainActor
private final class MacDropZoneOverlayView: NSView {
    private let effectView = NSVisualEffectView()
    private let labelField = NSTextField(labelWithString: "Drop to attach")
    private let borderLayer = CAShapeLayer()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true

        effectView.translatesAutoresizingMaskIntoConstraints = false
        effectView.material = .hudWindow
        effectView.blendingMode = .withinWindow
        effectView.state = .active
        effectView.alphaValue = 0.82
        addSubview(effectView)

        let pill = NSView()
        pill.translatesAutoresizingMaskIntoConstraints = false
        pill.wantsLayer = true
        pill.layer?.backgroundColor = NSColor.controlAccentColor.cgColor
        pill.layer?.cornerRadius = 18
        addSubview(pill)

        labelField.translatesAutoresizingMaskIntoConstraints = false
        labelField.font = .systemFont(ofSize: 13, weight: .semibold)
        labelField.textColor = .white
        labelField.alignment = .center
        pill.addSubview(labelField)

        borderLayer.fillColor = NSColor.clear.cgColor
        borderLayer.strokeColor = NSColor.controlAccentColor.withAlphaComponent(0.8).cgColor
        borderLayer.lineWidth = 2.5
        borderLayer.lineDashPattern = [8, 6]
        layer?.addSublayer(borderLayer)

        NSLayoutConstraint.activate([
            effectView.leadingAnchor.constraint(equalTo: leadingAnchor),
            effectView.trailingAnchor.constraint(equalTo: trailingAnchor),
            effectView.topAnchor.constraint(equalTo: topAnchor),
            effectView.bottomAnchor.constraint(equalTo: bottomAnchor),

            pill.centerXAnchor.constraint(equalTo: centerXAnchor),
            pill.centerYAnchor.constraint(equalTo: centerYAnchor),
            labelField.leadingAnchor.constraint(equalTo: pill.leadingAnchor, constant: 18),
            labelField.trailingAnchor.constraint(equalTo: pill.trailingAnchor, constant: -18),
            labelField.topAnchor.constraint(equalTo: pill.topAnchor, constant: 8),
            labelField.bottomAnchor.constraint(equalTo: pill.bottomAnchor, constant: -8),
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }

    override func layout() {
        super.layout()
        let inset = bounds.insetBy(dx: 12, dy: 12)
        borderLayer.path = CGPath(roundedRect: inset, cornerWidth: 14, cornerHeight: 14, transform: nil)
    }

    func updateItemCount(_ count: Int) {
        if count <= 1 {
            labelField.stringValue = "Drop to attach to PocketAgent"
        } else {
            labelField.stringValue = "Drop \(count) items to attach to PocketAgent"
        }
    }

    func setVisible(_ visible: Bool) {
        isHidden = !visible
    }
}

/// Reusable AppKit container wrapping a SwiftUI view with `DropPayloadValidator`-backed
/// drag-and-drop (max 5 items / 20 MiB cap, allowlisted images/PDFs/text/URLs) and the
/// shared `MacDropZoneOverlayView` highlight. Strictly denied when `isDropAllowed` is `false`
/// (e.g. App Lock active or non-live session) and reuses the exact pasteboard extraction
/// pipeline from `PocketAgentMacWebView` (PA-417 / PA-418).
@MainActor
final class MacDropContainerNSView<Content: View>: NSView {
    var isDropAllowed: (() -> Bool)?
    var onDropValidated: ((ValidatedDropBatch) -> Void)?

    private let hostingView: NSHostingView<Content>
    private let dropOverlay = MacDropZoneOverlayView()
    private var activeLoadTask: Task<Void, Never>?

    init(rootView: Content) {
        self.hostingView = NSHostingView(rootView: rootView)
        super.init(frame: .zero)
        registerForDraggedTypes(PocketAgentMacWebView.acceptedPasteboardTypes)

        hostingView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(hostingView)

        dropOverlay.translatesAutoresizingMaskIntoConstraints = false
        dropOverlay.isHidden = true
        addSubview(dropOverlay)

        NSLayoutConstraint.activate([
            hostingView.leadingAnchor.constraint(equalTo: leadingAnchor),
            hostingView.trailingAnchor.constraint(equalTo: trailingAnchor),
            hostingView.topAnchor.constraint(equalTo: topAnchor),
            hostingView.bottomAnchor.constraint(equalTo: bottomAnchor),

            dropOverlay.leadingAnchor.constraint(equalTo: leadingAnchor),
            dropOverlay.trailingAnchor.constraint(equalTo: trailingAnchor),
            dropOverlay.topAnchor.constraint(equalTo: topAnchor),
            dropOverlay.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func update(rootView: Content) {
        hostingView.rootView = rootView
    }

    func cancelActiveDrop() {
        activeLoadTask?.cancel()
        activeLoadTask = nil
        dropOverlay.setVisible(false)
    }

    private func canAccept(_ sender: NSDraggingInfo) -> Bool {
        guard isDropAllowed?() == true else { return false }
        let pb = sender.draggingPasteboard
        guard let types = pb.types else { return false }
        return PocketAgentMacWebView.acceptedPasteboardTypes.contains(where: { types.contains($0) })
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard canAccept(sender) else {
            dropOverlay.setVisible(false)
            return []
        }
        let count = sender.draggingPasteboard.pasteboardItems?.count ?? 1
        dropOverlay.updateItemCount(min(max(1, count), DropPayloadLimits.maxItems))
        addSubview(dropOverlay, positioned: .above, relativeTo: nil)
        dropOverlay.setVisible(true)
        return .copy
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard canAccept(sender) else {
            dropOverlay.setVisible(false)
            return []
        }
        return .copy
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        dropOverlay.setVisible(false)
    }

    override func draggingEnded(_ sender: NSDraggingInfo) {
        dropOverlay.setVisible(false)
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let allowed = canAccept(sender)
        if !allowed {
            dropOverlay.setVisible(false)
        }
        return allowed
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        dropOverlay.setVisible(false)
        guard isDropAllowed?() == true else { return false }

        let snapshots = PocketAgentMacWebView.snapshotPasteboard(sender.draggingPasteboard)
        guard !snapshots.isEmpty else { return false }

        activeLoadTask?.cancel()
        activeLoadTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.activeLoadTask = nil }

            let candidates = await Task.detached(priority: .userInitiated) {
                snapshots.compactMap { PocketAgentMacWebView.buildCandidate(from: $0) }
            }.value

            guard !Task.isCancelled, self.isDropAllowed?() == true else { return }
            let batch = DropPayloadValidator.validate(candidates: candidates)
            self.onDropValidated?(batch)
        }
        return true
    }
}

/// SwiftUI wrapper around `MacDropContainerNSView`. Keep `.sheet`, `.alert`, and
/// `.task` modifiers attached outside this view so SwiftUI presentation stays scoped
/// to the parent hierarchy.
struct MacDropHostingView<Content: View>: NSViewRepresentable {
    let isDropEnabled: Bool
    let onDropValidated: (ValidatedDropBatch) -> Void
    let content: () -> Content

    init(
        isDropEnabled: Bool,
        onDropValidated: @escaping (ValidatedDropBatch) -> Void,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.isDropEnabled = isDropEnabled
        self.onDropValidated = onDropValidated
        self.content = content
    }

    func makeNSView(context: Context) -> MacDropContainerNSView<Content> {
        let view = MacDropContainerNSView(rootView: content())
        let coordinator = context.coordinator
        view.isDropAllowed = { [weak coordinator] in
            coordinator?.isDropEnabled ?? false
        }
        view.onDropValidated = { [weak coordinator] batch in
            coordinator?.onDropValidated(batch)
        }
        return view
    }

    func updateNSView(_ nsView: MacDropContainerNSView<Content>, context: Context) {
        context.coordinator.isDropEnabled = isDropEnabled
        context.coordinator.onDropValidated = onDropValidated
        nsView.update(rootView: content())
        if !isDropEnabled {
            nsView.cancelActiveDrop()
        }
    }

    static func dismantleNSView(_ nsView: MacDropContainerNSView<Content>, coordinator: Coordinator) {
        nsView.cancelActiveDrop()
        nsView.isDropAllowed = nil
        nsView.onDropValidated = nil
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(isDropEnabled: isDropEnabled, onDropValidated: onDropValidated)
    }

    @MainActor
    final class Coordinator {
        var isDropEnabled: Bool
        var onDropValidated: (ValidatedDropBatch) -> Void

        init(isDropEnabled: Bool, onDropValidated: @escaping (ValidatedDropBatch) -> Void) {
            self.isDropEnabled = isDropEnabled
            self.onDropValidated = onDropValidated
        }
    }
}
#endif
