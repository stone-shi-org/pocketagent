#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UIKit
import UniformTypeIdentifiers

extension IPadSessionTabDragPayload {
    public static let utType: UTType = UTType(
        exportedAs: typeIdentifier,
        conformingTo: .item
    )
}

/// Native iPad Split-View / Slide Over drag-and-drop controller (`PA-352`) attached
/// to `PocketWebViewController`.
///
/// Accepts images (`public.image`), PDFs (`com.adobe.pdf`), plain text
/// (`public.plain-text`), and URLs (`public.url`) from Photos, Files, Safari, and
/// Mail; displays a crisp translucent native drop-zone overlay while hovering;
/// strictly denies drops while App Lock is active or off-origin; loads payloads
/// strictly in memory (checking byte size before reading and deleting any temp
/// copies immediately); and hands validated batches to `pocketagent:native-drop`.
@MainActor
public final class DropTargetController: NSObject, UIDropInteractionDelegate {
    private let isAllowedProvider: () -> Bool
    private let onDropValidated: (ValidatedDropBatch) -> Void

    private weak var hostView: UIView?
    private var dropInteraction: UIDropInteraction?
    private lazy var overlayView = DropZoneHighlightView()
    private var activeLoadTask: Task<Void, Never>?

    public init(
        isAllowedProvider: @escaping () -> Bool,
        onDropValidated: @escaping (ValidatedDropBatch) -> Void
    ) {
        self.isAllowedProvider = isAllowedProvider
        self.onDropValidated = onDropValidated
        super.init()
    }

    public func install(on view: UIView) {
        uninstall()
        hostView = view

        let interaction = UIDropInteraction(delegate: self)
        view.addInteraction(interaction)
        dropInteraction = interaction

        overlayView.translatesAutoresizingMaskIntoConstraints = false
        overlayView.isHidden = true
        view.addSubview(overlayView)
        NSLayoutConstraint.activate([
            overlayView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            overlayView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            overlayView.topAnchor.constraint(equalTo: view.topAnchor),
            overlayView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
    }

    public func uninstall() {
        cancelActiveDrop()
        if let interaction = dropInteraction, let hostView {
            hostView.removeInteraction(interaction)
        }
        dropInteraction = nil
        overlayView.removeFromSuperview()
        hostView = nil
    }

    /// Immediately hides the hover highlight and cancels any in-flight extraction
    /// when App Lock engages, on logout, or during controller teardown.
    public func cancelActiveDrop() {
        activeLoadTask?.cancel()
        activeLoadTask = nil
        overlayView.setVisible(false, animated: false)
    }

    // MARK: - UIDropInteractionDelegate

    public func dropInteraction(
        _ interaction: UIDropInteraction,
        canHandle session: UIDropSession
    ) -> Bool {
        guard isAllowedProvider() else { return false }
        if session.hasItemsConforming(toTypeIdentifiers: [IPadSessionTabDragPayload.typeIdentifier]) {
            return false
        }
        return session.hasItemsConforming(toTypeIdentifiers: DropPayloadValidator.acceptedUTTypeIdentifiers)
    }

    public func dropInteraction(
        _ interaction: UIDropInteraction,
        sessionDidEnter session: UIDropSession
    ) {
        guard isAllowedProvider() else {
            overlayView.setVisible(false, animated: false)
            return
        }
        if let hostView {
            hostView.bringSubviewToFront(overlayView)
        }
        overlayView.updateItemCount(min(session.items.count, DropPayloadLimits.maxItems))
        overlayView.setVisible(true, animated: !UIAccessibility.isReduceMotionEnabled)
    }

    public func dropInteraction(
        _ interaction: UIDropInteraction,
        sessionDidUpdate session: UIDropSession
    ) -> UIDropProposal {
        guard isAllowedProvider() else {
            overlayView.setVisible(false, animated: false)
            return UIDropProposal(operation: .cancel)
        }
        return UIDropProposal(operation: .copy)
    }

    public func dropInteraction(
        _ interaction: UIDropInteraction,
        sessionDidExit session: UIDropSession
    ) {
        overlayView.setVisible(false, animated: !UIAccessibility.isReduceMotionEnabled)
    }

    public func dropInteraction(
        _ interaction: UIDropInteraction,
        sessionDidEnd session: UIDropSession
    ) {
        overlayView.setVisible(false, animated: !UIAccessibility.isReduceMotionEnabled)
    }

    public func dropInteraction(
        _ interaction: UIDropInteraction,
        performDrop session: UIDropSession
    ) {
        overlayView.setVisible(false, animated: !UIAccessibility.isReduceMotionEnabled)
        guard isAllowedProvider() else { return }

        // Keep at most `maxItems + 1` providers so `DropPayloadValidator` can emit
        // a single bounded cap warning without loading huge multi-selection drags.
        let cappedItems = Array(session.items.prefix(DropPayloadLimits.maxItems + 1))
        let providers = cappedItems.map(\.itemProvider)
        guard !providers.isEmpty else { return }

        activeLoadTask?.cancel()
        activeLoadTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.activeLoadTask = nil }
            guard let validated = await Self.extractValidatedBatch(
                from: providers,
                isAllowed: { [weak self] in self?.isAllowedProvider() ?? false }
            ) else {
                return
            }
            self.onDropValidated(validated)
        }
    }

    /// Extracts and validates up to `DropPayloadLimits.maxItems + 1` dropped `NSItemProvider`s
    /// strictly in memory (UIKit removes `loadFileRepresentation` temp copies immediately upon
    /// callback return). Shared between `DropTargetController` (`WKWebView`) and SwiftUI
    /// `.onDrop` (`ChatPlatformDropContainer` on iPad).
    public static func extractValidatedBatch(
        from providers: [NSItemProvider],
        isAllowed: @escaping @MainActor () -> Bool
    ) async -> ValidatedDropBatch? {
        guard isAllowed(), !providers.isEmpty else { return nil }
        let capped = Array(providers.prefix(DropPayloadLimits.maxItems + 1))
        var candidates: [RawDropCandidate] = []
        candidates.reserveCapacity(capped.count)

        for provider in capped {
            if Task.isCancelled || !isAllowed() {
                return nil
            }
            if let candidate = await extractCandidate(from: provider) {
                candidates.append(candidate)
            }
        }

        guard !Task.isCancelled, isAllowed() else { return nil }
        return DropPayloadValidator.validate(candidates: candidates)
    }

    // MARK: - In-memory NSItemProvider extraction

    private static func extractCandidate(from provider: NSItemProvider) async -> RawDropCandidate? {
        let suggestedName = provider.suggestedName
        let registeredTypeIDs = provider.registeredTypeIdentifiers
        if provider.hasItemConformingToTypeIdentifier(IPadSessionTabDragPayload.typeIdentifier)
            || DropPayloadValidator.isInternalTabReorderPayload(registeredTypeIdentifiers: registeredTypeIDs) {
            return nil
        }

        // 1. PDF (`com.adobe.pdf`)
        if provider.hasItemConformingToTypeIdentifier(UTType.pdf.identifier) {
            return await loadFileAsCandidate(
                from: provider,
                typeIdentifier: UTType.pdf.identifier,
                kind: .pdf,
                mimeType: DropPayloadValidator.allowedPDFMimeType,
                registeredTypeIdentifiers: registeredTypeIDs,
                suggestedName: suggestedName
            )
        }

        // 2. Raster images (`public.image`) — strictly resolve a concrete allowlisted UTI
        // via Foundation-only `DropPayloadValidator`. Never default to `image/jpeg` and
        // never fall back to `UIImage` for SVGs, unknown formats, or mismatched extensions.
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            guard let resolved = DropPayloadValidator.resolveAllowedImageType(
                registeredTypeIdentifiers: registeredTypeIDs,
                filename: suggestedName
            ) else {
                return RawDropCandidate(
                    kind: .image,
                    filename: suggestedName,
                    mimeType: nil,
                    registeredTypeIdentifiers: registeredTypeIDs,
                    data: nil
                )
            }

            if let fileCandidate = await loadFileAsCandidate(
                from: provider,
                typeIdentifier: resolved.typeIdentifier,
                kind: .image,
                mimeType: resolved.mimeType,
                registeredTypeIdentifiers: registeredTypeIDs,
                suggestedName: suggestedName
            ) {
                return fileCandidate
            }

            // Only fall back to in-memory `UIImage` when the provider ALREADY declared
            // a concrete allowlisted raster UTI + valid filename and simply lacks a file
            // representation (e.g. direct UIImage drag).
            if provider.canLoadObject(ofClass: UIImage.self),
               let imageCandidate = await loadUIImageAsCandidate(
                   from: provider,
                   resolvedType: resolved,
                   suggestedName: suggestedName
               ) {
                return imageCandidate
            }

            return nil
        }

        // 3. Web URLs (`public.url`) — only http:// or https:// links (rejects file:// / javascript:).
        if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
            if let urlCandidate = await loadURLAsCandidate(from: provider) {
                return urlCandidate
            }
        }

        // 4. Plain text (`public.plain-text`)
        if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
            if let textCandidate = await loadTextAsCandidate(from: provider) {
                return textCandidate
            }
        }

        return nil
    }

    private static func loadFileAsCandidate(
        from provider: NSItemProvider,
        typeIdentifier: String,
        kind: DropPayloadItemKind,
        mimeType: String,
        registeredTypeIdentifiers: [String],
        suggestedName: String?
    ) async -> RawDropCandidate? {
        await withCheckedContinuation { continuation in
            let guardOnce = ResumeOnceBox()
            _ = provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, _ in
                guard guardOnce.claim() else { return }
                let candidate = Self.readFileRepresentation(
                    at: url,
                    kind: kind,
                    mimeType: mimeType,
                    registeredTypeIdentifiers: registeredTypeIdentifiers,
                    suggestedName: suggestedName,
                    maxBytes: DropPayloadLimits.maxFileBytes
                )
                continuation.resume(returning: candidate)
            }
        }
    }

    private static func loadUIImageAsCandidate(
        from provider: NSItemProvider,
        resolvedType: ResolvedImageType,
        suggestedName: String?
    ) async -> RawDropCandidate? {
        await withCheckedContinuation { continuation in
            let guardOnce = ResumeOnceBox()
            _ = provider.loadObject(ofClass: UIImage.self) { object, _ in
                guard guardOnce.claim() else { return }
                guard let image = object as? UIImage else {
                    continuation.resume(returning: nil)
                    return
                }
                let encoded: (data: Data, mimeType: String, uti: String)?
                if resolvedType.mimeType == "image/png", let png = image.pngData(), !png.isEmpty {
                    encoded = (png, "image/png", "public.png")
                } else if let jpeg = image.jpegData(compressionQuality: 0.90), !jpeg.isEmpty {
                    encoded = (jpeg, "image/jpeg", "public.jpeg")
                } else if let png = image.pngData(), !png.isEmpty {
                    encoded = (png, "image/png", "public.png")
                } else {
                    encoded = nil
                }
                guard let encoded else {
                    continuation.resume(returning: nil)
                    return
                }
                let stem = suggestedName.flatMap { name -> String? in
                    let ext = (name as NSString).pathExtension
                    let candidate = (!ext.isEmpty && DropPayloadValidator.mimeType(forImageExtension: ext) != nil)
                        ? (name as NSString).deletingPathExtension
                        : name
                    return candidate.isEmpty ? nil : candidate
                }
                let filename = DropPayloadValidator.sanitizeFilename(
                    stem,
                    mimeType: encoded.mimeType,
                    fallbackStem: "image"
                )
                continuation.resume(returning: RawDropCandidate(
                    kind: .image,
                    filename: filename,
                    mimeType: encoded.mimeType,
                    registeredTypeIdentifiers: [encoded.uti],
                    fileExtension: DropPayloadValidator.preferredExtension(for: encoded.mimeType),
                    data: encoded.data
                ))
            }
        }
    }

    private static func loadURLAsCandidate(from provider: NSItemProvider) async -> RawDropCandidate? {
        await withCheckedContinuation { continuation in
            let guardOnce = ResumeOnceBox()
            provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
                guard guardOnce.claim() else { return }
                let rawURLString: String?
                if let url = item as? URL {
                    rawURLString = url.absoluteString
                } else if let nsURL = item as? NSURL {
                    rawURLString = nsURL.absoluteString
                } else if let data = item as? Data {
                    rawURLString = String(data: data, encoding: .utf8)
                } else if let text = item as? String {
                    rawURLString = text
                } else {
                    rawURLString = nil
                }
                guard let rawURLString else {
                    continuation.resume(returning: nil)
                    return
                }
                // Let `DropPayloadValidator` validate/reject unsafe schemes cleanly,
                // while skipping `file://` URLs that belong to dragged documents.
                let trimmed = rawURLString.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.lowercased().hasPrefix("file://") {
                    continuation.resume(returning: nil)
                    return
                }
                continuation.resume(returning: RawDropCandidate(
                    kind: .url,
                    mimeType: DropPayloadValidator.allowedURLMimeType,
                    urlString: trimmed
                ))
            }
        }
    }

    private static func loadTextAsCandidate(from provider: NSItemProvider) async -> RawDropCandidate? {
        let fromData: RawDropCandidate? = await withCheckedContinuation { continuation in
            let guardOnce = ResumeOnceBox()
            _ = provider.loadDataRepresentation(forTypeIdentifier: UTType.plainText.identifier) { data, _ in
                guard guardOnce.claim() else { return }
                guard let data,
                      let decoded = DropPayloadValidator.decodeAndTruncateUTF8Text(data) else {
                    continuation.resume(returning: nil)
                    return
                }
                continuation.resume(returning: RawDropCandidate(
                    kind: .text,
                    mimeType: DropPayloadValidator.allowedTextMimeType,
                    text: decoded.text,
                    textWasTruncated: decoded.wasTruncated
                ))
            }
        }
        if let fromData {
            return fromData
        }
        return await withCheckedContinuation { (continuation: CheckedContinuation<RawDropCandidate?, Never>) in
            let guardOnce = ResumeOnceBox()
            _ = provider.loadFileRepresentation(forTypeIdentifier: UTType.plainText.identifier) { url, _ in
                guard guardOnce.claim() else { return }
                guard let url,
                      let handle = try? FileHandle(forReadingFrom: url) else {
                    continuation.resume(returning: nil)
                    return
                }
                defer { try? handle.close() }
                let maxRead = DropPayloadLimits.maxTextScalars * 4 + 4
                guard let data = (try? handle.read(upToCount: maxRead)) ?? nil,
                      let decoded = DropPayloadValidator.decodeAndTruncateUTF8Text(data) else {
                    continuation.resume(returning: nil)
                    return
                }
                continuation.resume(returning: RawDropCandidate(
                    kind: .text,
                    mimeType: DropPayloadValidator.allowedTextMimeType,
                    text: decoded.text,
                    textWasTruncated: decoded.wasTruncated
                ))
            }
        }
    }

    /// Reads a temporary `NSItemProvider` file representation strictly within `maxBytes`
    /// (checking `fileSize` before loading bytes into RAM so huge drops never cause OOM).
    /// UIKit removes its temporary file immediately upon return from the provider closure.
    private nonisolated static func readFileRepresentation(
        at url: URL?,
        kind: DropPayloadItemKind,
        mimeType: String,
        registeredTypeIdentifiers: [String],
        suggestedName: String?,
        maxBytes: Int
    ) -> RawDropCandidate? {
        guard let url else { return nil }
        let fileName = (suggestedName?.isEmpty == false ? suggestedName : nil) ?? url.lastPathComponent
        let fileExt = url.pathExtension.isEmpty ? nil : url.pathExtension

        if let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
           let fileSize = values.fileSize,
           fileSize > maxBytes {
            // Sample only the first 64 header bytes (never allocating `maxBytes` in RAM)
            // so `DropPayloadValidator` still rejects oversized disallowed/spoofed files
            // as `.disallowedMimeType` and valid oversized files as `.fileTooLarge`.
            let headerData: Data?
            if let handle = try? FileHandle(forReadingFrom: url) {
                defer { try? handle.close() }
                headerData = (try? handle.read(upToCount: 64)) ?? nil
            } else {
                headerData = nil
            }
            return RawDropCandidate(
                kind: kind,
                filename: fileName,
                mimeType: mimeType,
                registeredTypeIdentifiers: kind == .image ? registeredTypeIdentifiers : nil,
                fileExtension: fileExt,
                data: headerData,
                reportedByteCount: fileSize
            )
        }

        guard let handle = try? FileHandle(forReadingFrom: url) else {
            return nil
        }
        defer { try? handle.close() }
        guard let data = (try? handle.read(upToCount: maxBytes + 1)) ?? nil, !data.isEmpty else {
            return nil
        }

        return RawDropCandidate(
            kind: kind,
            filename: fileName,
            mimeType: mimeType,
            registeredTypeIdentifiers: kind == .image ? registeredTypeIdentifiers : nil,
            fileExtension: fileExt,
            data: data
        )
    }
}

private final class ResumeOnceBox: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false

    func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if claimed { return false }
        claimed = true
        return true
    }
}

/// Crisp native translucent drop-zone highlight overlay shown while dragging files,
/// images, PDFs, text, or URLs over PocketAgent in iPad Split View / Slide Over.
@MainActor
private final class DropZoneHighlightView: UIView {
    private let blurView = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterialLight))
    private let solidFallbackView = UIView()
    private let borderLayer = CAShapeLayer()
    private let badgeContainer = UIView()
    private let badgeIcon = UIImageView()
    private let badgeLabel = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        alpha = 0

        blurView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(blurView)

        solidFallbackView.translatesAutoresizingMaskIntoConstraints = false
        solidFallbackView.backgroundColor = UIColor.white.withAlphaComponent(0.90)
        solidFallbackView.isHidden = true
        addSubview(solidFallbackView)

        borderLayer.fillColor = UIColor.clear.cgColor
        borderLayer.strokeColor = UIColor(red: 0x0A / 255.0, green: 0x66 / 255.0, blue: 0xFF / 255.0, alpha: 0.78).cgColor
        borderLayer.lineWidth = 2.5
        borderLayer.lineDashPattern = [8, 6]
        layer.addSublayer(borderLayer)

        badgeContainer.translatesAutoresizingMaskIntoConstraints = false
        badgeContainer.backgroundColor = UIColor(red: 0x0A / 255.0, green: 0x66 / 255.0, blue: 0xFF / 255.0, alpha: 0.96)
        badgeContainer.layer.cornerRadius = 22
        badgeContainer.layer.shadowColor = UIColor.black.cgColor
        badgeContainer.layer.shadowOpacity = 0.16
        badgeContainer.layer.shadowRadius = 14
        badgeContainer.layer.shadowOffset = CGSize(width: 0, height: 6)
        addSubview(badgeContainer)

        let stack = UIStackView(arrangedSubviews: [badgeIcon, badgeLabel])
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .horizontal
        stack.alignment = .center
        stack.spacing = 10
        badgeContainer.addSubview(stack)

        badgeIcon.image = UIImage(systemName: "arrow.down.doc.fill")
        badgeIcon.tintColor = .white
        badgeIcon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 18, weight: .semibold)

        badgeLabel.text = "Drop to attach or clip"
        badgeLabel.textColor = .white
        badgeLabel.font = .systemFont(ofSize: 16, weight: .semibold)

        NSLayoutConstraint.activate([
            blurView.leadingAnchor.constraint(equalTo: leadingAnchor),
            blurView.trailingAnchor.constraint(equalTo: trailingAnchor),
            blurView.topAnchor.constraint(equalTo: topAnchor),
            blurView.bottomAnchor.constraint(equalTo: bottomAnchor),

            solidFallbackView.leadingAnchor.constraint(equalTo: leadingAnchor),
            solidFallbackView.trailingAnchor.constraint(equalTo: trailingAnchor),
            solidFallbackView.topAnchor.constraint(equalTo: topAnchor),
            solidFallbackView.bottomAnchor.constraint(equalTo: bottomAnchor),

            badgeContainer.centerXAnchor.constraint(equalTo: centerXAnchor),
            badgeContainer.centerYAnchor.constraint(equalTo: centerYAnchor),

            stack.leadingAnchor.constraint(equalTo: badgeContainer.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: badgeContainer.trailingAnchor, constant: -20),
            stack.topAnchor.constraint(equalTo: badgeContainer.topAnchor, constant: 12),
            stack.bottomAnchor.constraint(equalTo: badgeContainer.bottomAnchor, constant: -12),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let insetRect = bounds.insetBy(dx: 16, dy: 16)
        borderLayer.frame = bounds
        borderLayer.path = UIBezierPath(roundedRect: insetRect, cornerRadius: 20).cgPath
        let reduceTransparency = UIAccessibility.isReduceTransparencyEnabled
        blurView.isHidden = reduceTransparency
        solidFallbackView.isHidden = !reduceTransparency
    }

    func updateItemCount(_ count: Int) {
        if count > 1 {
            badgeLabel.text = "Drop \(count) items to attach or clip"
        } else {
            badgeLabel.text = "Drop to attach or clip"
        }
    }

    func setVisible(_ visible: Bool, animated: Bool) {
        if visible {
            isHidden = false
        }
        let apply: () -> Void = { [weak self] in
            self?.alpha = visible ? 1.0 : 0.0
        }
        let finish: (Bool) -> Void = { [weak self] _ in
            if !visible {
                self?.isHidden = true
            }
        }
        if animated {
            UIView.animate(withDuration: 0.16, delay: 0, options: [.beginFromCurrentState, .curveEaseOut], animations: apply, completion: finish)
        } else {
            apply()
            finish(true)
        }
    }
}
#endif
