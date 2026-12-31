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
    /// Concrete UTType identifiers reported by `NSItemProvider.registeredTypeIdentifiers`.
    /// When present for `.image`, `DropPayloadValidator` requires a concrete allowlisted
    /// raster type identifier (rejecting `public.svg-image`, generic `public.image`, etc.)
    /// plus extension and magic-byte consistency.
    public let registeredTypeIdentifiers: [String]?
    /// Explicit file extension (e.g. from the delivered file URL), checked strictly
    /// against the allowlist and resolved MIME.
    public let fileExtension: String?
    public let data: Data?
    /// Optional pre-checked byte count for oversized files whose full payload was not
    /// loaded into RAM (only header bytes were sampled for magic-byte validation).
    public let reportedByteCount: Int?
    public let text: String?
    public let urlString: String?
    /// True when the raw UTF-8 text exceeded the drop byte/scalar ceiling and was
    /// truncated cleanly on a Unicode scalar boundary before validation.
    public let textWasTruncated: Bool

    public init(
        kind: DropPayloadItemKind,
        filename: String? = nil,
        mimeType: String? = nil,
        registeredTypeIdentifiers: [String]? = nil,
        fileExtension: String? = nil,
        data: Data? = nil,
        reportedByteCount: Int? = nil,
        text: String? = nil,
        urlString: String? = nil,
        textWasTruncated: Bool = false
    ) {
        self.kind = kind
        self.filename = filename
        self.mimeType = mimeType
        self.registeredTypeIdentifiers = registeredTypeIdentifiers
        self.fileExtension = fileExtension
        self.data = data
        self.reportedByteCount = reportedByteCount
        self.text = text
        self.urlString = urlString
        self.textWasTruncated = textWasTruncated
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
    public let hasTruncatedText: Bool

    public init(
        items: [DropPayloadItem],
        rejections: [DropPayloadRejection],
        totalRawBytes: Int,
        hasTruncatedText: Bool = false
    ) {
        self.items = items
        self.rejections = rejections
        self.totalRawBytes = totalRawBytes
        self.hasTruncatedText = hasTruncatedText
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

    /// Short user-facing warning when one or more items were skipped or truncated
    /// (never logs raw contents).
    public var warningMessage: String? {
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
        if hasTruncatedText {
            return "Long dropped text was truncated to fit the attachment limit."
        }
        return nil
    }
}

/// Concrete allowlisted image UTI and MIME resolved from `NSItemProvider` metadata.
public struct ResolvedImageType: Equatable, Sendable {
    public let typeIdentifier: String
    public let mimeType: String

    public init(typeIdentifier: String, mimeType: String) {
        self.typeIdentifier = typeIdentifier
        self.mimeType = mimeType
    }
}

/// Result of safely decoding and scalar-truncating dropped UTF-8 plain text.
public struct DecodedDropText: Equatable, Sendable {
    public let text: String
    public let wasTruncated: Bool

    public init(text: String, wasTruncated: Bool) {
        self.text = text
        self.wasTruncated = wasTruncated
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

    /// Returns `true` when any declared UTI matches PocketAgent's private process-local
    /// tab-reorder payload, which must NEVER be accepted as chat/WebView drop content.
    public static func isInternalTabReorderPayload(registeredTypeIdentifiers: [String]) -> Bool {
        registeredTypeIdentifiers.contains(where: IPadSessionTabDragPayload.isTabReorderTypeIdentifier)
    }

    /// Strict concrete raster image UTType identifiers mapped to allowlisted MIMEs.
    /// Generic `public.image` and vector/disallowed formats (e.g. `public.svg-image`,
    /// `com.microsoft.ico`, `public.avif`, `com.adobe.photoshop-image`) are intentionally absent.
    public static let allowedImageTypeIdentifiers: [(typeIdentifier: String, mimeType: String)] = [
        ("public.png", "image/png"),
        ("public.jpeg", "image/jpeg"),
        ("org.webmproject.webp", "image/webp"),
        ("com.compuserve.gif", "image/gif"),
        ("public.heic", "image/heic"),
        ("public.heif", "image/heif"),
        ("public.tiff", "image/tiff"),
        ("com.microsoft.bmp", "image/bmp"),
    ]

    private static let explicitlyDisallowedImageTypeIdentifiers: Set<String> = [
        "public.svg-image",
        "com.adobe.illustrator.ai-image",
        "com.adobe.encapsulated-postscript",
        "com.adobe.photoshop-image",
        "com.microsoft.ico",
        "com.apple.icns",
        "public.avif",
        "public.html",
        "public.xml",
    ]

    public static func mimeType(forImageTypeIdentifier typeIdentifier: String) -> String? {
        let normalized = typeIdentifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return allowedImageTypeIdentifiers.first(where: { $0.typeIdentifier == normalized })?.mimeType
    }

    public static func mimeType(forImageExtension rawExtension: String) -> String? {
        let normalized = rawExtension
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
            .lowercased()
        switch normalized {
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "heic": return "image/heic"
        case "heif": return "image/heif"
        case "tif", "tiff": return "image/tiff"
        case "bmp": return "image/bmp"
        default: return nil
        }
    }

    /// Returns true if two allowlisted raster image MIMEs are identical or belong to
    /// the HEIC/HEIF ISO-BMFF container pair (Apple HEIC photos frequently carry `mif1`).
    public static func areCompatibleImageMimes(_ lhs: String, _ rhs: String) -> Bool {
        if lhs == rhs { return true }
        return (lhs == "image/heic" && rhs == "image/heif")
            || (lhs == "image/heif" && rhs == "image/heic")
    }

    /// Sniffs header magic bytes for the allowlisted raster image formats only.
    /// Returns `nil` for SVG, XML, HTML, ICO, AVIF, PDF, or arbitrary unknown bytes.
    public static func sniffImageMimeType(from data: Data) -> String? {
        let bytes = [UInt8](data.prefix(64))
        guard bytes.count >= 2 else { return nil }

        // PNG: 89 50 4E 47 0D 0A 1A 0A
        if bytes.count >= 8,
           bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47,
           bytes[4] == 0x0D, bytes[5] == 0x0A, bytes[6] == 0x1A, bytes[7] == 0x0A {
            return "image/png"
        }

        // JPEG: FF D8 FF
        if bytes.count >= 3,
           bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF {
            return "image/jpeg"
        }

        // GIF: GIF87a / GIF89a
        if bytes.count >= 6,
           bytes[0] == 0x47, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x38,
           (bytes[4] == 0x37 || bytes[4] == 0x39), bytes[5] == 0x61 {
            return "image/gif"
        }

        // WebP: RIFF....WEBP
        if bytes.count >= 12,
           bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
           bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50 {
            return "image/webp"
        }

        // TIFF: II*\0 or MM\0*
        if bytes.count >= 4,
           ((bytes[0] == 0x49 && bytes[1] == 0x49 && bytes[2] == 0x2A && bytes[3] == 0x00)
            || (bytes[0] == 0x4D && bytes[1] == 0x4D && bytes[2] == 0x00 && bytes[3] == 0x2A)) {
            return "image/tiff"
        }

        // HEIC / HEIF (ISO BMFF `ftyp` box)
        if bytes.count >= 12,
           bytes[4] == 0x66, bytes[5] == 0x74, bytes[6] == 0x79, bytes[7] == 0x70 {
            let boxSize = Int(
                (UInt32(bytes[0]) << 24)
                    | (UInt32(bytes[1]) << 16)
                    | (UInt32(bytes[2]) << 8)
                    | UInt32(bytes[3])
            )
            let scanEnd = min(bytes.count, boxSize >= 12 ? boxSize : bytes.count)
            var brands: [String] = []
            if let major = String(bytes: bytes[8..<12], encoding: .ascii) {
                brands.append(major.lowercased())
            }
            var offset = 16
            while offset + 4 <= scanEnd {
                if let brand = String(bytes: bytes[offset..<(offset + 4)], encoding: .ascii) {
                    brands.append(brand.lowercased())
                }
                offset += 4
            }
            let heicBrands: Set<String> = ["heic", "heix", "hevc", "hevx"]
            let heifBrands: Set<String> = ["mif1", "msf1", "heif"]
            if brands.contains(where: { heicBrands.contains($0) }) {
                return "image/heic"
            }
            if brands.contains(where: { heifBrands.contains($0) }) {
                return "image/heif"
            }
            return nil
        }

        // BMP: BM
        if bytes[0] == 0x42, bytes[1] == 0x4D {
            return "image/bmp"
        }

        return nil
    }

    /// Cheap check rejecting obvious SVG / XML / HTML / PDF byte prefixes even when a
    /// caller constructs a `RawDropCandidate` without `registeredTypeIdentifiers`.
    public static func looksLikeDisallowedImagePayload(_ data: Data) -> Bool {
        var bytes = [UInt8](data.prefix(256))
        // Strip UTF-8 BOM if present.
        if bytes.count >= 3, bytes[0] == 0xEF, bytes[1] == 0xBB, bytes[2] == 0xBF {
            bytes.removeFirst(3)
        }
        let trimmed = bytes.drop(while: { $0 == 0x20 || $0 == 0x09 || $0 == 0x0A || $0 == 0x0D })
        guard let prefix = String(bytes: trimmed.prefix(32), encoding: .ascii)?.lowercased() else {
            return false
        }
        return prefix.hasPrefix("<svg")
            || prefix.hasPrefix("<?xml")
            || prefix.hasPrefix("<!doctype")
            || prefix.hasPrefix("<html")
            || prefix.hasPrefix("<script")
            || prefix.hasPrefix("%pdf-")
    }

    /// Resolves a concrete allowlisted raster image `(typeIdentifier, mimeType)` from
    /// an item's registered type identifiers, optional filename / file extension, and
    /// optional header magic bytes.
    ///
    /// Returns `nil` (so the item is skipped per-item) if:
    /// - any registered type identifier is explicitly disallowed (e.g. `public.svg-image`),
    /// - no concrete allowlisted image UTI is registered (e.g. only generic `public.image`),
    /// - the explicit file extension or filename extension maps outside the allowlist or
    ///   conflicts with the resolved UTI, or
    /// - `headerBytes` are provided and do not match a compatible allowlisted raster signature.
    public static func resolveAllowedImageType(
        registeredTypeIdentifiers: [String],
        filename: String? = nil,
        fileExtension: String? = nil,
        headerBytes: Data? = nil
    ) -> ResolvedImageType? {
        let normalizedIDs = registeredTypeIdentifiers
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }
        guard !normalizedIDs.isEmpty else { return nil }

        if normalizedIDs.contains(where: { explicitlyDisallowedImageTypeIdentifiers.contains($0) }) {
            return nil
        }

        let concreteMatches: [ResolvedImageType] = normalizedIDs.compactMap { typeID in
            guard let mime = mimeType(forImageTypeIdentifier: typeID) else { return nil }
            return ResolvedImageType(typeIdentifier: typeID, mimeType: mime)
        }
        guard !concreteMatches.isEmpty else { return nil }

        var explicitExtMime: String?
        if let rawExt = fileExtension {
            let trimmedExt = rawExt
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .trimmingCharacters(in: CharacterSet(charactersIn: "."))
                .lowercased()
            if !trimmedExt.isEmpty {
                guard let mapped = mimeType(forImageExtension: trimmedExt) else {
                    return nil
                }
                explicitExtMime = mapped
            }
        }

        var nameExtMime: String?
        if let filename {
            let normalizedSlashes = filename.replacingOccurrences(of: "\\", with: "/")
            let lastSeg = (normalizedSlashes as NSString).lastPathComponent
            let ext = (lastSeg as NSString).pathExtension
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
            // Ignore pure-digit trailing segments (e.g. "Screenshot 2026-12-25 at 12.30.45")
            // while strictly validating every alphabetic/alphanumeric extension (.svg, .jpg, .3gp, etc.).
            if !ext.isEmpty, ext.unicodeScalars.contains(where: { !CharacterSet.decimalDigits.contains($0) }) {
                guard let mapped = mimeType(forImageExtension: ext) else {
                    return nil
                }
                nameExtMime = mapped
            }
        }

        if let explicitExtMime, let nameExtMime, !areCompatibleImageMimes(explicitExtMime, nameExtMime) {
            return nil
        }

        let requiredExtMime = explicitExtMime ?? nameExtMime
        let chosen: ResolvedImageType
        if let requiredExtMime {
            guard let matched = concreteMatches.first(where: { areCompatibleImageMimes($0.mimeType, requiredExtMime) }) else {
                return nil
            }
            chosen = matched
        } else {
            chosen = concreteMatches[0]
        }

        if let headerBytes, !headerBytes.isEmpty {
            guard let sniffedMime = sniffImageMimeType(from: headerBytes),
                  areCompatibleImageMimes(chosen.mimeType, sniffedMime) else {
                return nil
            }
        }

        return chosen
    }

    /// Safely decodes UTF-8 dropped text up to `maxBytes` and `maxScalars` without
    /// ever splitting a multi-byte UTF-8 sequence or Unicode scalar.
    public static func decodeAndTruncateUTF8Text(
        _ data: Data,
        maxBytes: Int = DropPayloadLimits.maxTextScalars * 4,
        maxScalars: Int = DropPayloadLimits.maxTextScalars
    ) -> DecodedDropText? {
        guard !data.isEmpty, maxBytes > 0, maxScalars > 0 else { return nil }

        var wasTruncated = false
        let slice: Data
        if data.count > maxBytes {
            wasTruncated = true
            slice = trimIncompleteTrailingUTF8Sequence(Data(data.prefix(maxBytes)))
        } else {
            slice = data
        }
        guard !slice.isEmpty, let decoded = String(data: slice, encoding: .utf8) else {
            return nil
        }

        var scalars = String.UnicodeScalarView()
        var count = 0
        for scalar in decoded.unicodeScalars {
            if count >= maxScalars {
                wasTruncated = true
                break
            }
            scalars.append(scalar)
            count += 1
        }
        return DecodedDropText(text: String(scalars), wasTruncated: wasTruncated)
    }

    private static func trimIncompleteTrailingUTF8Sequence(_ data: Data) -> Data {
        guard !data.isEmpty else { return data }
        let bytes = [UInt8](data)
        var idx = bytes.count - 1
        var continuationCount = 0
        // A valid UTF-8 sequence has at most 3 continuation bytes (`10xxxxxx`).
        while idx >= 0 && (bytes[idx] & 0xC0) == 0x80 && continuationCount < 3 {
            continuationCount += 1
            idx -= 1
        }
        guard idx >= 0 else { return Data() }
        let lead = bytes[idx]
        let expectedLen: Int
        if (lead & 0x80) == 0x00 {
            expectedLen = 1
        } else if (lead & 0xE0) == 0xC0 {
            expectedLen = 2
        } else if (lead & 0xF0) == 0xE0 {
            expectedLen = 3
        } else if (lead & 0xF8) == 0xF0 {
            expectedLen = 4
        } else {
            // Orphan continuation or invalid lead byte at the cut boundary.
            return Data(bytes[0..<idx])
        }
        let actualLen = bytes.count - idx
        if actualLen < expectedLen {
            return Data(bytes[0..<idx])
        }
        return data
    }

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
        var hasTruncatedText = false

        for candidate in candidates {
            if let registeredIDs = candidate.registeredTypeIdentifiers,
               isInternalTabReorderPayload(registeredTypeIdentifiers: registeredIDs) {
                continue
            }
            if accepted.count >= maxItems {
                if !recordedItemCapRejection {
                    rejections.append(.itemLimitExceeded(maxItems: maxItems))
                    recordedItemCapRejection = true
                }
                continue
            }

            switch candidate.kind {
            case .image:
                let resolvedMime: String
                if let registeredIDs = candidate.registeredTypeIdentifiers {
                    let header = candidate.data.map { Data($0.prefix(64)) }
                    guard let resolved = resolveAllowedImageType(
                        registeredTypeIdentifiers: registeredIDs,
                        filename: candidate.filename,
                        fileExtension: candidate.fileExtension,
                        headerBytes: header
                    ) else {
                        rejections.append(.disallowedMimeType(candidate.mimeType ?? registeredIDs.first ?? ""))
                        continue
                    }
                    resolvedMime = resolved.mimeType
                } else {
                    guard let mime = normalizeImageMimeType(candidate.mimeType) else {
                        rejections.append(.disallowedMimeType(candidate.mimeType ?? ""))
                        continue
                    }
                    if let rawExt = candidate.fileExtension?
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                        .trimmingCharacters(in: CharacterSet(charactersIn: "."))
                        .lowercased(),
                       !rawExt.isEmpty {
                        guard let extMime = mimeType(forImageExtension: rawExt),
                              areCompatibleImageMimes(mime, extMime) else {
                            rejections.append(.disallowedMimeType(rawExt))
                            continue
                        }
                    }
                    if let data = candidate.data, looksLikeDisallowedImagePayload(data) {
                        rejections.append(.disallowedMimeType(mime))
                        continue
                    }
                    resolvedMime = mime
                }

                let safeName = sanitizeFilename(candidate.filename, mimeType: resolvedMime, fallbackStem: "image")
                let effectiveBytes = candidate.reportedByteCount ?? candidate.data?.count ?? 0
                if effectiveBytes <= 0 {
                    rejections.append(.emptyPayload)
                    continue
                }
                if effectiveBytes > maxFileBytes {
                    rejections.append(.fileTooLarge(filename: safeName, byteCount: effectiveBytes, maxBytes: maxFileBytes))
                    continue
                }
                guard let data = candidate.data, !data.isEmpty else {
                    rejections.append(.emptyPayload)
                    continue
                }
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
                    kind: .image,
                    filename: safeName,
                    mimeType: resolvedMime,
                    byteLength: data.count,
                    dataBase64: data.base64EncodedString(),
                    text: nil,
                    url: nil
                ))

            case .pdf:
                guard let mime = normalizeMimeType(candidate.mimeType, for: .pdf) else {
                    rejections.append(.disallowedMimeType(candidate.mimeType ?? ""))
                    continue
                }
                let safeName = sanitizeFilename(candidate.filename, mimeType: mime, fallbackStem: "document")
                let effectiveBytes = candidate.reportedByteCount ?? candidate.data?.count ?? 0
                if effectiveBytes <= 0 {
                    rejections.append(.emptyPayload)
                    continue
                }
                if effectiveBytes > maxFileBytes {
                    rejections.append(.fileTooLarge(filename: safeName, byteCount: effectiveBytes, maxBytes: maxFileBytes))
                    continue
                }
                guard let data = candidate.data, !data.isEmpty else {
                    rejections.append(.emptyPayload)
                    continue
                }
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
                    kind: .pdf,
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
                if !candidate.textWasTruncated,
                   let standaloneURL = SharePayloadExtractor.sanitizeHTTPURL(rawText),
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
                let scalarCount = rawText.unicodeScalars.count
                let wasTruncated = candidate.textWasTruncated || scalarCount > DropPayloadLimits.maxTextScalars
                let bounded = scalarCount > DropPayloadLimits.maxTextScalars
                    ? truncateScalars(rawText, maxScalars: DropPayloadLimits.maxTextScalars)
                    : rawText
                let byteLen = bounded.utf8.count
                if totalBytes + byteLen > maxTotalBytes {
                    rejections.append(.totalBudgetExceeded(filename: "text", maxTotalBytes: maxTotalBytes))
                    continue
                }
                if wasTruncated {
                    hasTruncatedText = true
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
            totalRawBytes: totalBytes,
            hasTruncatedText: hasTruncatedText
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
