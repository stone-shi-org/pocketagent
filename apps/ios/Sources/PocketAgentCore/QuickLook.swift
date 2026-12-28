import Foundation

/// Hard safety caps for PA-351 native Quick Look download and Apple Pencil Markup return.
public enum QuickLookLimits {
    public static let maxRequestIDLength = 128
    public static let maxURLLength = 4096
    public static let maxFilenameLength = 200
    /// Matches server `MAX_ATTACHMENT_BYTES` (20 MiB) for authenticated preview download.
    public static let maxDownloadBytes = 20 * 1024 * 1024
    /// Matches `DocumentScanLimits.maxTotalBytes` (12 MiB raw bytes) for in-memory base64 bridge return.
    public static let maxAnnotatedReturnBytes = 12 * 1024 * 1024
    public static let tempDirectoryName = "PocketAgentQuickLook"
    public static let orphanAgeSeconds: TimeInterval = 3600
}

/// Closed allowlist of MIME types permitted for native Quick Look previews and Markup.
public enum QuickLookMimeAllowlist {
    public static let markupSupportedMimeTypes: Set<String> = [
        "application/pdf",
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/heic",
        "image/heif",
    ]

    public static let allowedMimeTypes: Set<String> = markupSupportedMimeTypes.union([
        "image/gif",
        "image/tiff",
        "image/bmp",
        "text/plain",
        "text/markdown",
        "text/csv",
        "application/json",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ])

    public static func normalize(_ raw: String) -> String? {
        let base = raw
            .split(separator: ";", maxSplits: 1)
            .first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        guard !base.isEmpty, allowedMimeTypes.contains(base) else {
            return nil
        }
        return base
    }

    public static func supportsMarkup(mimeType: String) -> Bool {
        guard let normalized = normalize(mimeType) else { return false }
        return markupSupportedMimeTypes.contains(normalized)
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
        case "text/markdown": return "md"
        case "text/csv": return "csv"
        case "application/json": return "json"
        case "application/vnd.openxmlformats-officedocument.wordprocessingml.document": return "docx"
        case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": return "xlsx"
        case "application/vnd.openxmlformats-officedocument.presentationml.presentation": return "pptx"
        default: return "bin"
        }
    }
}

/// Validated `openQuickLook` bridge request payload.
public struct QuickLookRequest: Codable, Equatable, Hashable, Sendable {
    public let requestId: String
    public let url: String
    public let filename: String
    public let mimeType: String
    public let allowMarkup: Bool

    public init(
        requestId: String,
        url: String,
        filename: String,
        mimeType: String,
        allowMarkup: Bool = false
    ) {
        self.requestId = requestId
        self.url = url
        self.filename = filename
        self.mimeType = mimeType
        self.allowMarkup = allowMarkup
    }

    /// Markup is only enabled when both requested and supported by the validated MIME type.
    public var effectiveAllowMarkup: Bool {
        allowMarkup && QuickLookMimeAllowlist.supportsMarkup(mimeType: mimeType)
    }
}

/// Reason a native Quick Look request ended without returning annotated markup bytes.
public enum QuickLookCancelReason: String, Codable, Equatable, Hashable, Sendable {
    case user
    case unmodified
    case unavailable
    case busy
    case dismissed
    case locked
    case tooLarge = "too_large"
    case fetchFailed = "fetch_failed"
    case unauthorizedOrigin = "unauthorized_origin"
    case failed
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-quicklook-result')`.
public struct QuickLookResultPayload: Codable, Equatable, Sendable {
    public let requestId: String
    public let status: String
    public let annotated: Bool
    public let reason: QuickLookCancelReason?
    public let filename: String?
    public let mimeType: String?
    public let dataBase64: String?
    public let byteLength: Int?
    public let createdAt: String?

    public static func cancelled(
        requestId: String,
        reason: QuickLookCancelReason
    ) -> QuickLookResultPayload {
        QuickLookResultPayload(
            requestId: requestId,
            status: "cancelled",
            annotated: false,
            reason: reason,
            filename: nil,
            mimeType: nil,
            dataBase64: nil,
            byteLength: nil,
            createdAt: nil
        )
    }

    public static func doneAnnotated(
        requestId: String,
        filename: String,
        mimeType: String,
        dataBase64: String,
        byteLength: Int,
        createdAt: String
    ) -> QuickLookResultPayload {
        QuickLookResultPayload(
            requestId: requestId,
            status: "done",
            annotated: true,
            reason: nil,
            filename: filename,
            mimeType: mimeType,
            dataBase64: dataBase64,
            byteLength: byteLength,
            createdAt: createdAt
        )
    }
}

/// Strict allowlist validator and sanitizer for `openQuickLook` bridge messages.
public enum QuickLookRequestValidator {
    public static let allowedTopLevelKeys: Set<String> = [
        "type",
        "requestId",
        "url",
        "filename",
        "mimeType",
        "allowMarkup",
    ]

    public static func isValidRequestID(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf8.count <= QuickLookLimits.maxRequestIDLength else {
            return false
        }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "_" || scalar == "." || scalar == ":" || scalar == "-"
        }
    }

    public static func decode(
        from rawDict: [String: Any],
        originGuard: OriginGuard?
    ) throws -> QuickLookRequest {
        for key in rawDict.keys.sorted() where !allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        guard let rawRequestID = rawDict["requestId"] as? String else {
            throw BridgeMessageError.invalidField("requestId")
        }
        let requestID = rawRequestID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidRequestID(requestID) else {
            throw BridgeMessageError.invalidField("requestId")
        }

        guard let rawMime = rawDict["mimeType"] as? String,
              let mimeType = QuickLookMimeAllowlist.normalize(rawMime) else {
            throw BridgeMessageError.invalidField("mimeType")
        }

        guard let rawURL = rawDict["url"] as? String else {
            throw BridgeMessageError.invalidField("url")
        }
        let validatedURL = try validateSameOriginURL(rawURL, originGuard: originGuard)

        guard let rawFilename = rawDict["filename"] as? String else {
            throw BridgeMessageError.invalidField("filename")
        }
        let safeFilename = try sanitizeFilename(rawFilename, mimeType: mimeType)

        let allowMarkup: Bool
        if let rawMarkup = rawDict["allowMarkup"], !(rawMarkup is NSNull) {
            guard let number = rawMarkup as? NSNumber,
                  CFGetTypeID(number) == CFBooleanGetTypeID() else {
                throw BridgeMessageError.invalidField("allowMarkup")
            }
            allowMarkup = number.boolValue
        } else {
            allowMarkup = false
        }

        return QuickLookRequest(
            requestId: requestID,
            url: validatedURL,
            filename: safeFilename,
            mimeType: mimeType,
            allowMarkup: allowMarkup
        )
    }

    /// Validates that `raw` is strictly a same-origin `http(s)` artifact URL or a
    /// safe relative `/...` path on the active origin. Rejects cross-origin hosts,
    /// scheme downgrades, port mismatches, embedded credentials, path traversal,
    /// protocol-relative URLs, and unsafe schemes (`file:`, `javascript:`, `data:`).
    public static func validateSameOriginURL(
        _ raw: String,
        originGuard: OriginGuard?
    ) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= QuickLookLimits.maxURLLength else {
            throw BridgeMessageError.invalidField("url")
        }
        guard trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .newlines) == nil,
              !trimmed.contains("\\"),
              !trimmed.hasPrefix("//"),
              !trimmed.hasPrefix("#") else {
            throw BridgeMessageError.unsafeURL(trimmed)
        }

        if trimmed.hasPrefix("/") {
            if containsPathTraversalSegment(pathAndQuery: trimmed) {
                throw BridgeMessageError.unsafeURL(trimmed)
            }
            if let originGuard {
                let candidateString = "\(originGuard.allowedOrigin.serialized)\(trimmed)"
                guard let resolved = URL(string: candidateString),
                      originGuard.isSameOriginNavigation(url: resolved) else {
                    throw BridgeMessageError.unauthorizedOrigin
                }
                return resolved.absoluteString
            }
            return trimmed
        }

        let lower = trimmed.lowercased()
        guard lower.hasPrefix("http://") || lower.hasPrefix("https://") else {
            throw BridgeMessageError.unsafeURL(trimmed)
        }
        guard let components = URLComponents(string: trimmed),
              components.user == nil,
              components.password == nil,
              let url = components.url,
              Origin(url: url) != nil else {
            throw BridgeMessageError.unsafeURL(trimmed)
        }
        if containsPathTraversalSegment(pathAndQuery: url.path) {
            throw BridgeMessageError.unsafeURL(trimmed)
        }
        guard let originGuard else {
            throw BridgeMessageError.missingOriginGuard
        }
        guard originGuard.isSameOriginNavigation(url: url) else {
            throw BridgeMessageError.unauthorizedOrigin
        }
        return url.absoluteString
    }

    /// Produces a strictly bounded basename with zero path separators, zero control
    /// characters, and an extension compatible with `mimeType`.
    public static func sanitizeFilename(_ raw: String, mimeType: String) throws -> String {
        let normalizedSlashes = raw.replacingOccurrences(of: "\\", with: "/")
        let lastSegment = (normalizedSlashes as NSString).lastPathComponent
        let strippedScalars = lastSegment.unicodeScalars.filter { scalar in
            if CharacterSet.controlCharacters.contains(scalar) { return false }
            let v = scalar.value
            if v == 0x00 || v == 0x7F || (v >= 0x80 && v <= 0x9F) { return false }
            // Strip zero-width & bidi override/isolate code points.
            if (v >= 0x200B && v <= 0x200F)
                || v == 0xFEFF
                || (v >= 0x202A && v <= 0x202E)
                || (v >= 0x2066 && v <= 0x2069) {
                return false
            }
            if scalar == "/" || scalar == "\\" || scalar == ":" { return false }
            return true
        }
        let cleaned = String(String.UnicodeScalarView(strippedScalars))
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))

        guard !cleaned.isEmpty, cleaned != ".", cleaned != ".." else {
            throw BridgeMessageError.invalidField("filename")
        }

        let preferredExt = QuickLookMimeAllowlist.preferredExtension(for: mimeType)
        let currentExt = (cleaned as NSString).pathExtension.lowercased()
        let finalName: String
        if currentExt.isEmpty || currentExt.count > 16 || !currentExt.unicodeScalars.allSatisfy({ ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9") }) {
            let maxStem = max(1, QuickLookLimits.maxFilenameLength - preferredExt.count - 1)
            let stem = truncateScalars(cleaned, maxScalars: maxStem)
            finalName = "\(stem).\(preferredExt)"
        } else {
            let dotExt = ".\(currentExt)"
            let rawStem = (cleaned as NSString).deletingPathExtension
            let maxStem = max(1, QuickLookLimits.maxFilenameLength - dotExt.count)
            let safeStem = truncateScalars(rawStem.isEmpty ? "preview" : rawStem, maxScalars: maxStem)
            finalName = "\(safeStem)\(dotExt)"
        }

        guard !finalName.isEmpty,
              !finalName.contains("/"),
              !finalName.contains("\\"),
              finalName != ".",
              finalName != ".." else {
            throw BridgeMessageError.invalidField("filename")
        }
        return finalName
    }

    public static func annotatedFilename(from original: String, mimeType: String) -> String {
        let base = (try? sanitizeFilename(original, mimeType: mimeType))
            ?? "preview.\(QuickLookMimeAllowlist.preferredExtension(for: mimeType))"
        if base.lowercased().hasPrefix("annotated-") {
            return base
        }
        let ext = (base as NSString).pathExtension
        let stem = (base as NSString).deletingPathExtension
        let suffix = ext.isEmpty ? "" : ".\(ext)"
        let prefix = "annotated-"
        let maxStem = max(1, QuickLookLimits.maxFilenameLength - prefix.count - suffix.count)
        let boundedStem = truncateScalars(stem.isEmpty ? "preview" : stem, maxScalars: maxStem)
        return "\(prefix)\(boundedStem)\(suffix)"
    }

    public static func isWithinDownloadCap(_ byteCount: Int) -> Bool {
        byteCount >= 0 && byteCount <= QuickLookLimits.maxDownloadBytes
    }

    public static func isWithinAnnotatedReturnCap(_ byteCount: Int) -> Bool {
        byteCount > 0 && byteCount <= QuickLookLimits.maxAnnotatedReturnBytes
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

    private static func containsPathTraversalSegment(pathAndQuery: String) -> Bool {
        let pathOnly = pathAndQuery.split(separator: "?", maxSplits: 1).first.map(String.init) ?? pathAndQuery
        for rawSeg in pathOnly.split(separator: "/", omittingEmptySubsequences: true) {
            let seg = String(rawSeg)
            if seg == ".." { return true }
            if let decoded = seg.removingPercentEncoding {
                if decoded == ".." || decoded.contains("/") || decoded.contains("\\") {
                    return true
                }
            }
        }
        return false
    }
}

/// Manages isolated per-preview temporary directories under `<tmp>/PocketAgentQuickLook/<UUID>/`
/// so downloaded artifacts are strictly sandboxed, size-capped, and wiped on dismiss.
public struct QuickLookTempStaging: Sendable {
    public let baseDirectoryURL: URL

    public init(baseDirectoryURL: URL = FileManager.default.temporaryDirectory
        .appendingPathComponent(QuickLookLimits.tempDirectoryName, isDirectory: true)) {
        self.baseDirectoryURL = baseDirectoryURL.standardizedFileURL
    }

    /// Writes `data` into a brand-new isolated per-preview temp directory after enforcing
    /// `QuickLookLimits.maxDownloadBytes` and strict filename containment.
    public func stage(data: Data, filename: String, mimeType: String) throws -> (directoryURL: URL, fileURL: URL) {
        guard QuickLookRequestValidator.isWithinDownloadCap(data.count) else {
            throw QuickLookStagingError.tooLarge
        }
        let safeName = try QuickLookRequestValidator.sanitizeFilename(filename, mimeType: mimeType)
        let dirURL = baseDirectoryURL
            .appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
            .standardizedFileURL
        let fileURL = dirURL.appendingPathComponent(safeName, isDirectory: false).standardizedFileURL
        guard fileURL.deletingLastPathComponent() == dirURL else {
            throw QuickLookStagingError.unsafePath
        }
        try MacFileProtection.createProtectedDirectory(at: baseDirectoryURL, fileManager: FileManager.default)
        try MacFileProtection.createProtectedDirectory(at: dirURL, fileManager: FileManager.default)
        #if os(iOS)
        let options: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        #else
        let options: Data.WritingOptions = [.atomic]
        #endif
        do {
            try data.write(to: fileURL, options: options)
        } catch {
            cleanup(directoryURL: dirURL)
            throw error
        }
        MacFileProtection.protectFile(at: fileURL, fileManager: FileManager.default)
        return (dirURL, fileURL)
    }

    public func cleanup(directoryURL: URL) {
        let resolvedBase = baseDirectoryURL.resolvingSymlinksInPath().standardizedFileURL.path
        let resolvedDir = directoryURL.resolvingSymlinksInPath().standardizedFileURL.path
        guard resolvedDir.hasPrefix(resolvedBase + "/") else { return }
        try? FileManager.default.removeItem(at: directoryURL)
    }

    /// Removes every staged preview directory immediately (used on App Lock, logout,
    /// server switch, deletion, or application termination).
    @discardableResult
    public func removeAll() -> Int {
        pruneStaleDirectories(maxAgeSeconds: 0)
    }

    /// Sweeps stale preview directories left behind if the app was force-quit while Quick Look was open.
    @discardableResult
    public func pruneStaleDirectories(
        now: Date = Date(),
        maxAgeSeconds: TimeInterval = QuickLookLimits.orphanAgeSeconds
    ) -> Int {
        guard let entries = try? FileManager.default.contentsOfDirectory(
            at: baseDirectoryURL,
            includingPropertiesForKeys: [.contentModificationDateKey]
        ) else {
            return 0
        }
        let grace = max(0, maxAgeSeconds)
        var removed = 0
        for entry in entries {
            if grace > 0 {
                guard let values = try? entry.resourceValues(forKeys: [.contentModificationDateKey]),
                      let modified = values.contentModificationDate,
                      now.timeIntervalSince(modified) >= grace else {
                    continue
                }
            }
            if (try? FileManager.default.removeItem(at: entry)) != nil {
                removed += 1
            }
        }
        return removed
    }
}

public enum QuickLookStagingError: Error, Equatable, Sendable {
    case tooLarge
    case unsafePath
}
