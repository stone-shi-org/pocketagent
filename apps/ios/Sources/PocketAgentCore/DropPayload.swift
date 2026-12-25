import Foundation

/// Hard safety caps for native iPad Split-View drag-and-drop (`PA-352`).
public enum DropPayloadLimits {
    public static let maxItems = 5
    /// Matches server `MAX_ATTACHMENT_BYTES` (20 MiB per dropped file).
    public static let maxFileBytes = 20 * 1024 * 1024
    /// Total raw byte ceiling across a single drop handoff into `WKWebView`
    /// so in-memory base64 transfer stays bounded and never blows WebKit IPC / RAM.
    public static let maxTotalBytes = 20 * 1024 * 1024
    public static let maxTextScalars = 64 * 1024
    public static let maxURLLength = 2048
    public static let maxFilenameScalars = 200
}

/// Closed set of item kinds accepted by `UIDropInteraction` and handed off over
/// `pocketagent:native-drop`.
public enum DropPayloadItemKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case image
    case pdf
    case text
    case url
}

/// Raw unvalidated candidate extracted from a `UIDragItem` / `NSItemProvider`.
public struct RawDropCandidate: Equatable, Sendable {
    public let kind: DropPayloadItemKind
    public let filename: String?
    public let mimeType: String?
    public let data: Data?
    public let text: String?
    public let urlString: String?

    public init(
        kind: DropPayloadItemKind,
        filename: String? = nil,
        mimeType: String? = nil,
        data: Data? = nil,
        text: String? = nil,
        urlString: String? = nil
    ) {
        self.kind = kind
        self.filename = filename
        self.mimeType = mimeType
        self.data = data
        self.text = text
        self.urlString = urlString
    }
}

/// Single validated, sanitized item inside `pocketagent:native-drop`.
public struct DropPayloadItem: Codable, Equatable, Hashable, Sendable {
    public let kind: DropPayloadItemKind
    public let filename: String?
    public let mimeType: String
    public let byteLength: Int
    public let dataBase64: String?
    public let text: String?
    public let url: String?

    public init(
        kind: DropPayloadItemKind,
        filename: String? = nil,
        mimeType: String,
        byteLength: Int,
        dataBase64: String? = nil,
        text: String? = nil,
        url: String? = nil
    ) {
        self.kind = kind
        self.filename = filename
        self.mimeType = mimeType
        self.byteLength = byteLength
        self.dataBase64 = dataBase64
        self.text = text
        self.url = url
    }
}

/// Rejection detail for an individual dropped item that failed validation.
public enum DropPayloadRejection: Equatable, Hashable, Sendable {
    case itemLimitExceeded(maxItems: Int)
    case disallowedMimeType(String)
    case emptyPayload
    case fileTooLarge(filename: String, byteCount: Int, maxBytes: Int)
    case totalBudgetExceeded(filename: String, maxTotalBytes: Int)
    case unsafeURL
}

/// Result of validating a batch of dropped candidates.
public struct ValidatedDropBatch: Equatable, Sendable {
    public let items: [DropPayloadItem]
    public let rejections: [DropPayloadRejection]
    public let totalRawBytes: Int

    public init(
        items: [DropPayloadItem],
        rejections: [DropPayloadRejection],
        totalRawBytes: Int
    ) {
        self.items = items
        self.rejections = rejections
        self.totalRawBytes = totalRawBytes
    }

    public var isEmpty: Bool {
        items.isEmpty
    }

    public var eventPayload: NativeDropEventPayload {
        NativeDropEventPayload(
            items: items,
            skippedCount: rejections.count
        )
    }

    /// Short user-facing warning when one or more items were skipped (never logs raw contents).
    public var warningMessage: String? {
        guard !rejections.isEmpty else { return nil }
        let limitMB = max(1, DropPayloadLimits.maxFileBytes / (1024 * 1024))
        for rejection in rejections {
            switch rejection {
            case .itemLimitExceeded(let maxItems):
                return "Only the first \(maxItems) dropped items were attached."
            case .fileTooLarge(_, _, _):
                return "Skipped a dropped file larger than \(limitMB) MB."
            case .totalBudgetExceeded(_, _):
                return "Skipped extra files to stay within the \(limitMB) MB drop limit."
            case .unsafeURL:
                return "Ignored unsupported link (only http:// and https:// URLs are allowed)."
            case .disallowedMimeType:
                return "Skipped an unsupported dropped file type."
            case .emptyPayload:
                continue
            }
        }
        return nil
    }
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-drop')`.
public struct NativeDropEventPayload: Codable, Equatable, Sendable {
    public let items: [DropPayloadItem]
    public let skippedCount: Int

    public init(items: [DropPayloadItem], skippedCount: Int = 0) {
        self.items = items
        self.skippedCount = max(0, skippedCount)
    }
}

/// Pure, Foundation-only validator enforcing MIME allowlist, size/count/total-byte
/// limits, URL safety, and filename sanitization for iPad Split-View drag-and-drop.
public enum DropPayloadValidator {
    /// Strict raster image MIME allowlist (deliberately excludes `image/svg+xml`).
    public static let allowedImageMimeTypes: Set<String> = [
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
        "image/heic",
        "image/heif",
        "image/tiff",
        "image/bmp",
    ]

    public static let allowedPDFMimeType = "application/pdf"
    public static let allowedTextMimeType = "text/plain"
    public static let allowedURLMimeType = "text/uri-list"

    public static let acceptedUTTypeIdentifiers: [String] = [
        "public.image",
        "com.adobe.pdf",
        "public.url",
        "public.plain-text",
    ]

    public static func normalizeImageMimeType(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let base = raw
            .split(separator: ";", maxSplits: 1)
            .first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        if base == "image/jpg" {
            return "image/jpeg"
        }
        return allowedImageMimeTypes.contains(base) ? base : nil
    }

    public static func normalizeMimeType(_ raw: String?, for kind: DropPayloadItemKind) -> String? {
        switch kind {
        case .image:
            return normalizeImageMimeType(raw)
        case .pdf:
            guard let raw else { return allowedPDFMimeType }
            let base = raw
                .split(separator: ";", maxSplits: 1)
                .first?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased() ?? ""
            return base == allowedPDFMimeType ? allowedPDFMimeType : nil
        case .text:
            guard let raw else { return allowedTextMimeType }
            let base = raw
                .split(separator: ";", maxSplits: 1)
                .first?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased() ?? ""
            return (base.isEmpty || base == allowedTextMimeType) ? allowedTextMimeType : nil
        case .url:
            return allowedURLMimeType
        }
    }

    public static func preferredExtension(for mimeType: String) -> String {
        switch mimeType.lowercased() {
        case "application/pdf": return "pdf"
        case "image/png": return "png"
        case "image/jpeg": return "jpg"
        case "image/webp": return "webp"
        case "image/gif": return "gif"
        case "image/heic": return "heic"
        case "image/heif": return "heif"
        case "image/tiff": return "tiff"
        case "image/bmp": return "bmp"
        case "text/plain": return "txt"
        default: return "bin"
        }
    }

    /// Produces a safe basename with zero path separators, zero control/bidi
    /// characters, bounded scalar count, and a MIME-consistent extension.
    public static func sanitizeFilename(
        _ raw: String?,
        mimeType: String,
        fallbackStem: String = "dropped-file"
    ) -> String {
        let preferredExt = preferredExtension(for: mimeType)
        let candidate = raw ?? ""
        let normalizedSlashes = candidate.replacingOccurrences(of: "\\", with: "/")
        let lastSeg = (normalizedSlashes as NSString).lastPathComponent

        let filtered = lastSeg.unicodeScalars.filter { scalar in
            if CharacterSet.controlCharacters.contains(scalar) { return false }
            let v = scalar.value
            if v == 0x00 || v == 0x7F || (v >= 0x80 && v <= 0x9F) { return false }
            if (v >= 0x200B && v <= 0x200F)
                || v == 0xFEFF
                || (v >= 0x202A && v <= 0x202E)
                || (v >= 0x2066 && v <= 0x2069) {
                return false
            }
            if scalar == "/" || scalar == "\\" || scalar == ":" { return false }
            return true
        }
        let cleaned = String(String.UnicodeScalarView(filtered))
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))

        if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
            return "\(fallbackStem).\(preferredExt)"
        }

        let currentExt = (cleaned as NSString).pathExtension.lowercased()
        let allowedExts = allowedExtensions(for: mimeType)
        let useExistingExt = !currentExt.isEmpty && allowedExts.contains(currentExt)

        let extWithDot = useExistingExt ? ".\(currentExt)" : ".\(preferredExt)"
        let rawStem = useExistingExt
            ? (cleaned as NSString).deletingPathExtension
            : cleaned
        let trimmedStem = rawStem
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        let maxStemScalars = max(1, DropPayloadLimits.maxFilenameScalars - extWithDot.count)
        let safeStem = truncateScalars(
            trimmedStem.isEmpty ? fallbackStem : trimmedStem,
            maxScalars: maxStemScalars
        ).trimmingCharacters(in: .whitespacesAndNewlines)

        let finalStem = safeStem.isEmpty ? fallbackStem : safeStem
        return "\(finalStem)\(extWithDot)"
    }

    /// Validates a batch of dropped candidates, skipping invalid or over-cap items
    /// per-entry rather than failing the whole drop.
    public static func validate(
        candidates: [RawDropCandidate],
        maxItems: Int = DropPayloadLimits.maxItems,
        maxFileBytes: Int = DropPayloadLimits.maxFileBytes,
        maxTotalBytes: Int = DropPayloadLimits.maxTotalBytes
    ) -> ValidatedDropBatch {
        var accepted: [DropPayloadItem] = []
        var rejections: [DropPayloadRejection] = []
        var totalBytes = 0
        var recordedItemCapRejection = false

        for candidate in candidates {
            if accepted.count >= maxItems {
                if !recordedItemCapRejection {
                    rejections.append(.itemLimitExceeded(maxItems: maxItems))
                    recordedItemCapRejection = true
                }
                continue
            }

            switch candidate.kind {
            case .image, .pdf:
                guard let mime = normalizeMimeType(candidate.mimeType, for: candidate.kind) else {
                    rejections.append(.disallowedMimeType(candidate.mimeType ?? ""))
                    continue
                }
                guard let data = candidate.data, !data.isEmpty else {
                    rejections.append(.emptyPayload)
                    continue
                }
                let fallback = candidate.kind == .pdf ? "document" : "image"
                let safeName = sanitizeFilename(candidate.filename, mimeType: mime, fallbackStem: fallback)
                if data.count > maxFileBytes {
                    rejections.append(.fileTooLarge(filename: safeName, byteCount: data.count, maxBytes: maxFileBytes))
                    continue
                }
                if totalBytes + data.count > maxTotalBytes {
                    rejections.append(.totalBudgetExceeded(filename: safeName, maxTotalBytes: maxTotalBytes))
                    continue
                }
                totalBytes += data.count
                accepted.append(DropPayloadItem(
                    kind: candidate.kind,
                    filename: safeName,
                    mimeType: mime,
                    byteLength: data.count,
                    dataBase64: data.base64EncodedString(),
                    text: nil,
                    url: nil
                ))

            case .url:
                guard let rawURL = candidate.urlString,
                      rawURL.count <= DropPayloadLimits.maxURLLength,
                      let safeURL = SharePayloadExtractor.sanitizeHTTPURL(rawURL) else {
                    rejections.append(.unsafeURL)
                    continue
                }
                let byteLen = safeURL.utf8.count
                if totalBytes + byteLen > maxTotalBytes {
                    rejections.append(.totalBudgetExceeded(filename: "link", maxTotalBytes: maxTotalBytes))
                    continue
                }
                totalBytes += byteLen
                accepted.append(DropPayloadItem(
                    kind: .url,
                    filename: nil,
                    mimeType: allowedURLMimeType,
                    byteLength: byteLen,
                    dataBase64: nil,
                    text: nil,
                    url: safeURL
                ))

            case .text:
                guard normalizeMimeType(candidate.mimeType, for: .text) != nil else {
                    rejections.append(.disallowedMimeType(candidate.mimeType ?? ""))
                    continue
                }
                let rawText = (candidate.text ?? "")
                    .replacingOccurrences(of: "\0", with: "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                guard !rawText.isEmpty else {
                    rejections.append(.emptyPayload)
                    continue
                }
                // If a third-party app dropped a standalone http(s) URL as plain text,
                // preserve it as a clean `.url` item so Notes clips it properly.
                if let standaloneURL = SharePayloadExtractor.sanitizeHTTPURL(rawText),
                   rawText.count <= DropPayloadLimits.maxURLLength {
                    let byteLen = standaloneURL.utf8.count
                    if totalBytes + byteLen > maxTotalBytes {
                        rejections.append(.totalBudgetExceeded(filename: "link", maxTotalBytes: maxTotalBytes))
                        continue
                    }
                    totalBytes += byteLen
                    accepted.append(DropPayloadItem(
                        kind: .url,
                        filename: nil,
                        mimeType: allowedURLMimeType,
                        byteLength: byteLen,
                        dataBase64: nil,
                        text: nil,
                        url: standaloneURL
                    ))
                    continue
                }
                let bounded = truncateScalars(rawText, maxScalars: DropPayloadLimits.maxTextScalars)
                let byteLen = bounded.utf8.count
                if totalBytes + byteLen > maxTotalBytes {
                    rejections.append(.totalBudgetExceeded(filename: "text", maxTotalBytes: maxTotalBytes))
                    continue
                }
                totalBytes += byteLen
                accepted.append(DropPayloadItem(
                    kind: .text,
                    filename: nil,
                    mimeType: allowedTextMimeType,
                    byteLength: byteLen,
                    dataBase64: nil,
                    text: bounded,
                    url: nil
                ))
            }
        }

        return ValidatedDropBatch(
            items: accepted,
            rejections: rejections,
            totalRawBytes: totalBytes
        )
    }

    private static func allowedExtensions(for mimeType: String) -> Set<String> {
        switch mimeType.lowercased() {
        case "application/pdf": return ["pdf"]
        case "image/png": return ["png"]
        case "image/jpeg": return ["jpg", "jpeg"]
        case "image/webp": return ["webp"]
        case "image/gif": return ["gif"]
        case "image/heic": return ["heic"]
        case "image/heif": return ["heif"]
        case "image/tiff": return ["tif", "tiff"]
        case "image/bmp": return ["bmp"]
        case "text/plain": return ["txt"]
        default: return []
        }
    }

    private static func truncateScalars(_ value: String, maxScalars: Int) -> String {
        guard maxScalars > 0 else { return "" }
        var scalars = String.UnicodeScalarView()
        var count = 0
        for scalar in value.unicodeScalars {
            if count >= maxScalars { break }
            scalars.append(scalar)
            count += 1
        }
        return String(scalars)
    }
}
