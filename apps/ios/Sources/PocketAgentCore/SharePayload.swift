import Foundation

/// Target destination chosen in the iOS/iPadOS Share Sheet compose view.
public enum CaptureDestination: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case notesClip = "notes_clip"
    case dailyNote = "daily_note"
    case inboxNote = "inbox_note"
    case pocketAgent = "pocket_agent"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .notesClip:
            return "Notes Clip"
        case .dailyNote:
            return "Daily Note"
        case .inboxNote:
            return "Inbox"
        case .pocketAgent:
            return "Pocket Agent"
        }
    }

    public var systemImage: String {
        switch self {
        case .notesClip:
            return "link.badge.plus"
        case .dailyNote:
            return "calendar"
        case .inboxNote:
            return "tray.and.arrow.down"
        case .pocketAgent:
            return "sparkles"
        }
    }

    public var requiresVault: Bool {
        switch self {
        case .notesClip, .dailyNote, .inboxNote:
            return true
        case .pocketAgent:
            return false
        }
    }

    public var shortSuccessToast: String {
        switch self {
        case .notesClip:
            return "Clipped to Notes"
        case .dailyNote:
            return "Added to Daily Note"
        case .inboxNote:
            return "Saved to Inbox"
        case .pocketAgent:
            return "Sent to Pocket Agent"
        }
    }
}

/// Primary semantic classification of an incoming share sheet payload.
public enum ShareContentKind: String, Codable, Equatable, Hashable, Sendable {
    case url
    case text
    case image
    case pdf
    case file
    case empty
}

/// Normalized metadata for a single file/image/PDF shared into PocketAgent.
public struct ShareAttachmentInput: Codable, Equatable, Hashable, Sendable {
    public let fileName: String
    public let mimeType: String
    public let byteCount: Int

    public init(fileName: String, mimeType: String, byteCount: Int) {
        self.fileName = FilenameSanitizer.sanitize(fileName, fallback: "attachment")
        let trimmedMime = mimeType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self.mimeType = trimmedMime.isEmpty ? "application/octet-stream" : trimmedMime
        self.byteCount = max(0, byteCount)
    }

    public var isImage: Bool {
        if mimeType.hasPrefix("image/") { return true }
        let ext = (fileName as NSString).pathExtension.lowercased()
        return ["png", "jpg", "jpeg", "heic", "heif", "webp", "gif", "bmp", "tiff"].contains(ext)
    }

    public var isPDF: Bool {
        if mimeType == "application/pdf" { return true }
        return (fileName as NSString).pathExtension.lowercased() == "pdf"
    }
}

/// Result of extracting and normalizing raw items from an iOS `NSExtensionContext`.
public struct ExtractedSharePayload: Codable, Equatable, Sendable {
    public let kind: ShareContentKind
    public let urlString: String?
    public let text: String
    public let title: String?
    public let attachments: [ShareAttachmentInput]
    public let suggestedDestination: CaptureDestination
    public let warnings: [String]

    public init(
        kind: ShareContentKind,
        urlString: String? = nil,
        text: String = "",
        title: String? = nil,
        attachments: [ShareAttachmentInput] = [],
        suggestedDestination: CaptureDestination = .dailyNote,
        warnings: [String] = []
    ) {
        self.kind = kind
        self.urlString = urlString
        self.text = text
        self.title = title
        self.attachments = attachments
        self.suggestedDestination = suggestedDestination
        self.warnings = warnings
    }

    public var isEmpty: Bool {
        kind == .empty
    }

    public var hasValidURL: Bool {
        guard let urlString else { return false }
        return SharePayloadExtractor.sanitizeHTTPURL(urlString) != nil
    }
}

/// Pure Foundation logic for classifying and validating Share Sheet payloads
/// (mirrors server limits in `packages/protocol/src/limits.ts` and `notes.ts`).
public enum SharePayloadExtractor {
    public static let maxAttachmentBytes = 20 * 1024 * 1024
    public static let maxAttachments = 5
    public static let maxURLLength = 2048
    public static let maxTextLength = 128 * 1024
    public static let maxClipNoteLength = 2000
    public static let maxTitleLength = 120

    public static func extract(
        urls: [String] = [],
        texts: [String] = [],
        attachments: [ShareAttachmentInput] = [],
        suggestedTitle: String? = nil,
        maxAttachmentBytes: Int = SharePayloadExtractor.maxAttachmentBytes,
        maxAttachments: Int = SharePayloadExtractor.maxAttachments
    ) -> ExtractedSharePayload {
        var warnings: [String] = []

        var primaryURL: String?
        var rejectedUnsafeURL = false
        for raw in urls {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            if let safe = sanitizeHTTPURL(trimmed) {
                if primaryURL == nil {
                    primaryURL = safe
                }
            } else {
                rejectedUnsafeURL = true
            }
        }

        let cleanedTexts = texts
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        var combinedText = cleanedTexts.joined(separator: "\n\n")

        // Third-party apps (and some Safari extensions) pass a shared URL as plain text.
        if primaryURL == nil, let detected = detectStandaloneOrEmbeddedHTTPURL(in: combinedText) {
            primaryURL = detected.url
            if detected.wasEntireText {
                combinedText = ""
            }
        }

        // If the share provided both a URL and plain text identical to that URL, avoid duplicating it.
        if let primaryURL,
           let normalizedTextURL = sanitizeHTTPURL(combinedText),
           normalizedTextURL == primaryURL {
            combinedText = ""
        }

        if combinedText.count > maxTextLength {
            combinedText = String(combinedText.prefix(maxTextLength))
            warnings.append("Shared text was truncated to fit the server limit.")
        }

        if rejectedUnsafeURL && primaryURL == nil {
            warnings.append("Ignored unsupported URL (only http:// and https:// links can be clipped).")
        }

        var acceptedAttachments: [ShareAttachmentInput] = []
        for rawAttachment in attachments {
            if rawAttachment.byteCount > maxAttachmentBytes {
                let limitMB = max(1, maxAttachmentBytes / (1024 * 1024))
                warnings.append("\"\(rawAttachment.fileName)\" exceeds the \(limitMB) MB upload limit and was skipped.")
                continue
            }
            if acceptedAttachments.count >= maxAttachments {
                warnings.append("Only the first \(maxAttachments) files can be attached at once.")
                break
            }
            acceptedAttachments.append(rawAttachment)
        }

        let title = normalizeTitle(suggestedTitle)

        let kind: ShareContentKind
        if let first = acceptedAttachments.first {
            if acceptedAttachments.allSatisfy(\.isImage) {
                kind = .image
            } else if first.isPDF || acceptedAttachments.contains(where: \.isPDF) {
                kind = .pdf
            } else {
                kind = .file
            }
        } else if primaryURL != nil {
            kind = .url
        } else if !combinedText.isEmpty {
            kind = .text
        } else {
            kind = .empty
        }

        let suggestedDestination: CaptureDestination
        if primaryURL != nil && acceptedAttachments.isEmpty {
            suggestedDestination = .notesClip
        } else {
            suggestedDestination = .dailyNote
        }

        return ExtractedSharePayload(
            kind: kind,
            urlString: primaryURL,
            text: combinedText,
            title: title,
            attachments: acceptedAttachments,
            suggestedDestination: suggestedDestination,
            warnings: warnings
        )
    }

    /// Validates an `http://` or `https://` URL without embedded credentials or control chars.
    public static func sanitizeHTTPURL(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= maxURLLength,
              trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil,
              components.password == nil else {
            return nil
        }
        return components.url?.absoluteString
    }

    public static func normalizeTitle(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let singleLine = raw
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\t", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !singleLine.isEmpty else { return nil }
        return String(singleLine.prefix(maxTitleLength))
    }

    /// Determines whether a payload + user note/prompt can be submitted to `destination`.
    public static func canSubmit(
        payload: ExtractedSharePayload,
        destination: CaptureDestination,
        noteText: String,
        hasVault: Bool
    ) -> Bool {
        if destination.requiresVault && !hasVault {
            return false
        }
        let trimmedNote = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasText = !payload.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !trimmedNote.isEmpty
        let hasAttachments = !payload.attachments.isEmpty

        if !CaptureDestinationPolicy.supportsAttachments(destination) && hasAttachments {
            return false
        }

        switch destination {
        case .notesClip:
            return payload.hasValidURL
        case .dailyNote, .inboxNote, .pocketAgent:
            return payload.hasValidURL || hasText || hasAttachments
        }
    }

    /// Formats the combined text body for `dailyNote`, `inboxNote`, or `pocketAgent` captures.
    public static func composeBodyText(
        urlString: String?,
        sharedText: String,
        userNote: String,
        title: String?
    ) -> String {
        var parts: [String] = []
        let trimmedNote = userNote.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedShared = sharedText.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedURL = urlString.flatMap(sanitizeHTTPURL)

        if !trimmedNote.isEmpty {
            parts.append(trimmedNote)
        }
        if let trimmedURL {
            if let title = normalizeTitle(title), !title.isEmpty, trimmedShared.isEmpty {
                parts.append("[\(title)](\(trimmedURL))")
            } else if !trimmedNote.contains(trimmedURL) && !trimmedShared.contains(trimmedURL) {
                parts.append(trimmedURL)
            }
        }
        if !trimmedShared.isEmpty {
            parts.append(trimmedShared)
        }
        return parts.joined(separator: "\n\n")
    }

    private struct DetectedURL {
        let url: String
        let wasEntireText: Bool
    }

    private static func detectStandaloneOrEmbeddedHTTPURL(in text: String) -> DetectedURL? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let exact = sanitizeHTTPURL(trimmed) {
            return DetectedURL(url: exact, wasEntireText: true)
        }
        let tokens = trimmed.components(separatedBy: .whitespacesAndNewlines)
        for rawToken in tokens {
            let stripped = rawToken.trimmingCharacters(in: CharacterSet(charactersIn: "()[]<>\"'"))
            if let candidate = sanitizeHTTPURL(stripped) {
                return DetectedURL(url: candidate, wasEntireText: false)
            }
        }
        return nil
    }
}
