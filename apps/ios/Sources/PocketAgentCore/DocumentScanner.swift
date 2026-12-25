import Foundation

/// Output format requested by the web app when launching VisionKit's document scanner.
public enum DocumentScanOutputFormat: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case pdf
    case jpeg
}

/// Hard safety limits for in-memory VisionKit scan conversion and bridge delivery.
///
/// Kept strictly below PocketAgent's 20 MiB attachment upload limit so scans
/// convert purely in RAM without exhausting memory or hitting upload rejections.
public enum DocumentScanLimits {
    public static let maxRequestIDLength = 128
    public static let minPages = 1
    public static let defaultMaxPages = 12
    public static let maxPages = 20
    public static let maxPagePixelDimension = 2_048
    public static let maxTotalBytes = 12 * 1024 * 1024
    public static let defaultJPEGQuality = 0.82
    public static let minJPEGQuality = 0.45
}

/// Validated request payload sent from JS (`openDocumentScanner`) to Swift.
public struct DocumentScanRequest: Codable, Equatable, Hashable, Sendable {
    public let requestId: String
    public let outputFormat: DocumentScanOutputFormat
    public let maxPages: Int

    public init(
        requestId: String,
        outputFormat: DocumentScanOutputFormat = .pdf,
        maxPages: Int = DocumentScanLimits.defaultMaxPages
    ) {
        self.requestId = requestId
        self.outputFormat = outputFormat
        self.maxPages = maxPages
    }
}

/// Reason a native VisionKit scan request completed without returning scanned output.
public enum DocumentScanCancelReason: String, Codable, Equatable, Hashable, Sendable {
    case user
    case empty
    case unavailable
    case busy
    case dismissed
    case locked
    case tooLarge = "too_large"
    case failed
}

/// Single scanned page exported in JPEG mode.
public struct DocumentScanJPEGPage: Codable, Equatable, Hashable, Sendable {
    public let index: Int
    public let mimeType: String
    public let jpegBase64: String
    public let widthPx: Int
    public let heightPx: Int
    public let byteLength: Int

    public init(
        index: Int,
        mimeType: String = "image/jpeg",
        jpegBase64: String,
        widthPx: Int,
        heightPx: Int,
        byteLength: Int
    ) {
        self.index = index
        self.mimeType = mimeType
        self.jpegBase64 = jpegBase64
        self.widthPx = widthPx
        self.heightPx = heightPx
        self.byteLength = byteLength
    }
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-scan-result')`.
public struct DocumentScanResultPayload: Codable, Equatable, Sendable {
    public let requestId: String
    public let status: String
    public let reason: DocumentScanCancelReason?
    public let outputFormat: DocumentScanOutputFormat?
    public let mimeType: String?
    public let pdfBase64: String?
    public let pages: [DocumentScanJPEGPage]?
    public let pageCount: Int?
    public let scannedPageCount: Int?
    public let truncated: Bool?
    public let byteLength: Int?
    public let createdAt: String?

    public static func cancelled(
        requestId: String,
        reason: DocumentScanCancelReason
    ) -> DocumentScanResultPayload {
        DocumentScanResultPayload(
            requestId: requestId,
            status: "cancelled",
            reason: reason,
            outputFormat: nil,
            mimeType: nil,
            pdfBase64: nil,
            pages: nil,
            pageCount: nil,
            scannedPageCount: nil,
            truncated: nil,
            byteLength: nil,
            createdAt: nil
        )
    }

    public static func donePDF(
        requestId: String,
        pdfBase64: String,
        byteLength: Int,
        pageCount: Int,
        scannedPageCount: Int,
        truncated: Bool,
        createdAt: String
    ) -> DocumentScanResultPayload {
        DocumentScanResultPayload(
            requestId: requestId,
            status: "done",
            reason: nil,
            outputFormat: .pdf,
            mimeType: "application/pdf",
            pdfBase64: pdfBase64,
            pages: nil,
            pageCount: pageCount,
            scannedPageCount: scannedPageCount,
            truncated: truncated,
            byteLength: byteLength,
            createdAt: createdAt
        )
    }

    public static func doneJPEG(
        requestId: String,
        pages: [DocumentScanJPEGPage],
        byteLength: Int,
        scannedPageCount: Int,
        truncated: Bool,
        createdAt: String
    ) -> DocumentScanResultPayload {
        DocumentScanResultPayload(
            requestId: requestId,
            status: "done",
            reason: nil,
            outputFormat: .jpeg,
            mimeType: "image/jpeg",
            pdfBase64: nil,
            pages: pages,
            pageCount: pages.count,
            scannedPageCount: scannedPageCount,
            truncated: truncated,
            byteLength: byteLength,
            createdAt: createdAt
        )
    }
}

/// Pure, Foundation-only validation and sizing helpers for VisionKit scan requests.
public enum DocumentScanRequestValidator {
    public static let allowedTopLevelKeys: Set<String> = [
        "type",
        "requestId",
        "outputFormat",
        "maxPages",
    ]

    public static func isValidRequestID(_ value: String) -> Bool {
        guard !value.isEmpty, value.utf8.count <= DocumentScanLimits.maxRequestIDLength else {
            return false
        }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "_" || scalar == "." || scalar == ":" || scalar == "-"
        }
    }

    public static func normalizeMaxPages(_ raw: Int?) throws -> Int {
        guard let raw else {
            return DocumentScanLimits.defaultMaxPages
        }
        guard (DocumentScanLimits.minPages...DocumentScanLimits.maxPages).contains(raw) else {
            throw BridgeMessageError.invalidField("maxPages")
        }
        return raw
    }

    public static func validateTopLevelKeys(_ dict: [String: Any]) throws {
        for key in dict.keys.sorted() where !allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }
    }

    /// Computes bounded pixel dimensions preserving aspect ratio so high-res camera
    /// captures stay within `maxDimension` on their longest edge.
    public static func boundedPixelSize(
        widthPx: Double,
        heightPx: Double,
        maxDimension: Int = DocumentScanLimits.maxPagePixelDimension
    ) -> (widthPx: Int, heightPx: Int)? {
        guard widthPx.isFinite, heightPx.isFinite, widthPx > 0, heightPx > 0, maxDimension > 0 else {
            return nil
        }
        let longest = max(widthPx, heightPx)
        let scale = longest > Double(maxDimension) ? Double(maxDimension) / longest : 1.0
        let targetW = max(1, min(maxDimension, Int((widthPx * scale).rounded())))
        let targetH = max(1, min(maxDimension, Int((heightPx * scale).rounded())))
        return (targetW, targetH)
    }
}
