import Combine
import Foundation

// MARK: - Personal Note Annotations Domain Models (PA-281 / PA-402)

public enum NativeNoteAnnotationKind: String, Codable, CaseIterable, Equatable, Hashable, Sendable {
    case highlight
    case remark
    case callout
    case ink

    public var displayName: String {
        switch self {
        case .highlight: return "Highlight"
        case .remark: return "Remark"
        case .callout: return "Callout"
        case .ink: return "Ink"
        }
    }
}

public enum NativeNoteAnnotationAnchorType: String, Codable, Equatable, Hashable, Sendable {
    case text
    case image
    case block
}

public enum NativeNoteAnnotationColor: String, Codable, CaseIterable, Identifiable, Equatable, Hashable, Sendable {
    case yellow
    case green
    case blue
    case pink
    case purple

    public var id: String { rawValue }

    public var displayName: String {
        rawValue.capitalized
    }
}

public enum NativeNoteAnnotationCalloutStyle: String, Codable, CaseIterable, Identifiable, Equatable, Hashable, Sendable {
    case definition
    case note
    case tip
    case warning
    case question

    public var id: String { rawValue }

    public var displayName: String {
        rawValue.capitalized
    }
}

public enum NativeNoteAnnotationDisplayMode: String, Codable, Equatable, Hashable, Sendable {
    case popover
    case inline
}

public enum NativeNoteAnnotationSidecarState: String, Codable, Equatable, Hashable, Sendable {
    case ok
    case invalid
}

public struct NativeNoteAnnotationQuote: Codable, Equatable, Hashable, Sendable {
    public let exact: String
    public let prefix: String
    public let suffix: String

    public init(exact: String, prefix: String = "", suffix: String = "") {
        self.exact = exact
        self.prefix = prefix
        self.suffix = suffix
    }
}

public struct NativeNoteAnnotation: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: NativeNoteAnnotationKind
    public let anchorType: NativeNoteAnnotationAnchorType
    public let color: NativeNoteAnnotationColor
    public let calloutStyle: NativeNoteAnnotationCalloutStyle?
    public let displayMode: NativeNoteAnnotationDisplayMode
    public let matchAll: Bool
    public let title: String?
    public let body: String
    public let quote: NativeNoteAnnotationQuote
    public let startOffset: Int
    public let endOffset: Int
    public let headingAnchor: String?
    public let targetRef: String?
    public let source: String
    public let chatId: String?
    public let aiModel: String?
    public let createdAt: String
    public let updatedAt: String

    public init(
        id: String,
        kind: NativeNoteAnnotationKind,
        anchorType: NativeNoteAnnotationAnchorType = .text,
        color: NativeNoteAnnotationColor = .yellow,
        calloutStyle: NativeNoteAnnotationCalloutStyle? = nil,
        displayMode: NativeNoteAnnotationDisplayMode = .popover,
        matchAll: Bool = false,
        title: String? = nil,
        body: String = "",
        quote: NativeNoteAnnotationQuote,
        startOffset: Int = 0,
        endOffset: Int = 0,
        headingAnchor: String? = nil,
        targetRef: String? = nil,
        source: String = "user",
        chatId: String? = nil,
        aiModel: String? = nil,
        createdAt: String = "",
        updatedAt: String = ""
    ) {
        self.id = id
        self.kind = kind
        self.anchorType = anchorType
        self.color = color
        self.calloutStyle = calloutStyle
        self.displayMode = displayMode
        self.matchAll = matchAll
        self.title = title
        self.body = body
        self.quote = quote
        self.startOffset = max(0, startOffset)
        self.endOffset = max(max(0, startOffset), endOffset)
        self.headingAnchor = headingAnchor
        self.targetRef = targetRef
        self.source = source
        self.chatId = chatId
        self.aiModel = aiModel
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public var isEditableNatively: Bool {
        kind != .ink
    }
}

public struct NativeNoteAnnotationsList: Equatable, Sendable {
    public let path: String
    public let annotations: [NativeNoteAnnotation]
    public let version: String?
    public let state: NativeNoteAnnotationSidecarState
    public let error: String?

    public init(
        path: String,
        annotations: [NativeNoteAnnotation],
        version: String?,
        state: NativeNoteAnnotationSidecarState,
        error: String? = nil
    ) {
        self.path = path
        self.annotations = annotations
        self.version = version
        self.state = state
        self.error = error
    }

    public var isReadOnly: Bool {
        state == .invalid
    }
}

public struct NativeAnnotationDraft: Equatable, Sendable {
    public var kind: NativeNoteAnnotationKind
    public var color: NativeNoteAnnotationColor
    public var calloutStyle: NativeNoteAnnotationCalloutStyle?
    public var displayMode: NativeNoteAnnotationDisplayMode
    public var title: String
    public var body: String
    public var quoteExact: String
    public var quotePrefix: String
    public var quoteSuffix: String
    public var startOffset: Int
    public var endOffset: Int
    public var headingAnchor: String?

    public init(
        kind: NativeNoteAnnotationKind = .highlight,
        color: NativeNoteAnnotationColor = .yellow,
        calloutStyle: NativeNoteAnnotationCalloutStyle? = nil,
        displayMode: NativeNoteAnnotationDisplayMode = .popover,
        title: String = "",
        body: String = "",
        quoteExact: String = "",
        quotePrefix: String = "",
        quoteSuffix: String = "",
        startOffset: Int = 0,
        endOffset: Int = 0,
        headingAnchor: String? = nil
    ) {
        self.kind = kind
        self.color = color
        self.calloutStyle = calloutStyle
        self.displayMode = displayMode
        self.title = title
        self.body = body
        self.quoteExact = quoteExact
        self.quotePrefix = quotePrefix
        self.quoteSuffix = quoteSuffix
        self.startOffset = startOffset
        self.endOffset = endOffset
        self.headingAnchor = headingAnchor
    }

    public var validationError: String? {
        let trimmedQuote = quoteExact.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedQuote.isEmpty {
            return "Select or enter an anchor quote from the note."
        }
        if trimmedQuote.count > 4_000 {
            return "Anchor quote must be 4,000 characters or fewer."
        }
        if kind == .ink {
            return "Ink annotations are created in Full Editor / Ink."
        }
        if (kind == .remark || kind == .callout)
            && body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "Enter a note body for \(kind.displayName.lowercased()) annotations."
        }
        if body.count > 20_000 {
            return "Annotation body is too long."
        }
        if title.trimmingCharacters(in: .whitespacesAndNewlines).count > 160 {
            return "Title must be 160 characters or fewer."
        }
        return nil
    }
}

public enum NativeAnnotationActionOutcome: Equatable, Sendable {
    case saved(annotation: NativeNoteAnnotation, version: String)
    case deleted(id: String, version: String)
    case readOnlyInvalidSidecar(String)
    case versionConflict(String)
    case forbiddenPath(String)
    case unauthorized
    case deniedWhileLocked
    case failed(String)
}

// MARK: - Ask Vault AI Quoted Anchor Formatter (Never Auto-Sends)

public enum NativeAnnotationsAskAIFormatter {
    public static let maxQuoteChars = 1_600

    /// Formats a pre-fill prompt quoting the note path, heading, exact anchor, and
    /// optional personal remark for 1-tap **"Ask Vault AI"** (strictly pre-filled, never auto-sent).
    public static func formatQuotedPrompt(
        noteTitle: String,
        notePath: String,
        annotation: NativeNoteAnnotation
    ) -> String {
        let trimmedQuote = annotation.quote.exact.trimmingCharacters(in: .whitespacesAndNewlines)
        let clippedQuote = trimmedQuote.count > maxQuoteChars
            ? String(trimmedQuote.prefix(maxQuoteChars)) + "…"
            : trimmedQuote
        let quotedLines = clippedQuote
            .components(separatedBy: .newlines)
            .map { "> \($0)" }
            .joined(separator: "\n")

        var parts: [String] = []
        let headerTitle = noteTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if !headerTitle.isEmpty {
            parts.append("From note \"\(headerTitle)\" (`\(notePath)`):")
        } else {
            parts.append("From note `\(notePath)`:")
        }
        if !quotedLines.isEmpty {
            parts.append(quotedLines)
        }
        let body = annotation.body.trimmingCharacters(in: .whitespacesAndNewlines)
        if !body.isEmpty {
            parts.append("My \(annotation.kind.displayName.lowercased()): \(body)")
        }
        parts.append("Can you explain or expand on this passage?")
        return parts.joined(separator: "\n\n")
    }

    /// Computes approximate text offsets & context prefix/suffix for a quote inside a note's Markdown.
    public static func anchorContext(
        for quote: String,
        in markdown: String
    ) -> (prefix: String, suffix: String, startOffset: Int, endOffset: Int) {
        let trimmed = quote.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let range = markdown.range(of: trimmed) else {
            return ("", "", 0, trimmed.count)
        }
        let start = markdown.distance(from: markdown.startIndex, to: range.lowerBound)
        let end = markdown.distance(from: markdown.startIndex, to: range.upperBound)
        let prefixStart = markdown.index(range.lowerBound, offsetBy: -min(64, start), limitedBy: markdown.startIndex) ?? markdown.startIndex
        let remaining = markdown.distance(from: range.upperBound, to: markdown.endIndex)
        let suffixEnd = markdown.index(range.upperBound, offsetBy: min(64, remaining), limitedBy: markdown.endIndex) ?? markdown.endIndex
        return (
            String(markdown[prefixStart..<range.lowerBound]),
            String(markdown[range.upperBound..<suffixEnd]),
            start,
            end
        )
    }
}

// MARK: - Sidecar JSON Decoder & Request Builder

public enum NativeAnnotationsDecoder {
    private struct QuoteDTO: Decodable {
        let exact: String?
        let prefix: String?
        let suffix: String?
    }

    private struct AnnotationDTO: Decodable {
        let id: String
        let kind: String
        let anchorType: String?
        let color: String?
        let calloutStyle: String?
        let displayMode: String?
        let matchAll: Bool?
        let title: String?
        let body: String?
        let quote: QuoteDTO?
        let startOffset: Int?
        let endOffset: Int?
        let headingAnchor: String?
        let targetRef: String?
        let source: String?
        let chatId: String?
        let aiModel: String?
        let createdAt: String?
        let updatedAt: String?
        let deleted: Bool?
    }

    private struct ListResponseDTO: Decodable {
        let path: String
        let annotations: [AnnotationDTO]?
        let version: String?
        let state: String?
        let error: String?
    }

    private struct MutationResponseDTO: Decodable {
        let annotation: AnnotationDTO
        let version: String
    }

    private struct DeleteResponseDTO: Decodable {
        let ok: Bool
        let id: String
        let version: String
    }

    public static func decodeListResponse(from data: Data) throws -> NativeNoteAnnotationsList {
        let dto = try JSONDecoder().decode(ListResponseDTO.self, from: data)
        let state: NativeNoteAnnotationSidecarState
        if let rawState = dto.state {
            // Fail closed to read-only `.invalid` on unknown future sidecar state values.
            state = NativeNoteAnnotationSidecarState(rawValue: rawState) ?? .invalid
        } else {
            state = .invalid
        }
        let items = (dto.annotations ?? []).compactMap(mapAnnotation)
        return NativeNoteAnnotationsList(
            path: dto.path,
            annotations: items,
            version: dto.version,
            state: state,
            error: dto.error
        )
    }

    public static func decodeMutationResponse(from data: Data) throws -> (NativeNoteAnnotation, String) {
        let dto = try JSONDecoder().decode(MutationResponseDTO.self, from: data)
        guard let mapped = mapAnnotation(dto.annotation) else {
            throw NativeNotesError.decodingError("Could not decode annotation.")
        }
        return (mapped, dto.version)
    }

    public static func decodeDeleteResponse(from data: Data) throws -> (id: String, version: String) {
        let dto = try JSONDecoder().decode(DeleteResponseDTO.self, from: data)
        guard dto.ok else {
            throw NativeNotesError.decodingError("Annotation delete returned ok=false.")
        }
        return (dto.id, dto.version)
    }

    private static func mapAnnotation(_ dto: AnnotationDTO) -> NativeNoteAnnotation? {
        if dto.deleted == true { return nil }
        guard let kind = NativeNoteAnnotationKind(rawValue: dto.kind) else { return nil }
        let anchorType = dto.anchorType.flatMap(NativeNoteAnnotationAnchorType.init(rawValue:)) ?? .text
        let color = dto.color.flatMap(NativeNoteAnnotationColor.init(rawValue:)) ?? .yellow
        let calloutStyle = dto.calloutStyle.flatMap(NativeNoteAnnotationCalloutStyle.init(rawValue:))
        let displayMode = dto.displayMode.flatMap(NativeNoteAnnotationDisplayMode.init(rawValue:)) ?? .popover
        let quote = NativeNoteAnnotationQuote(
            exact: dto.quote?.exact ?? "",
            prefix: dto.quote?.prefix ?? "",
            suffix: dto.quote?.suffix ?? ""
        )
        return NativeNoteAnnotation(
            id: dto.id,
            kind: kind,
            anchorType: anchorType,
            color: color,
            calloutStyle: calloutStyle,
            displayMode: displayMode,
            matchAll: dto.matchAll ?? false,
            title: dto.title,
            body: dto.body ?? "",
            quote: quote,
            startOffset: dto.startOffset ?? 0,
            endOffset: dto.endOffset ?? 0,
            headingAnchor: dto.headingAnchor,
            targetRef: dto.targetRef,
            source: dto.source ?? "user",
            chatId: dto.chatId,
            aiModel: dto.aiModel,
            createdAt: dto.createdAt ?? "",
            updatedAt: dto.updatedAt ?? ""
        )
    }
}

public enum NativeAnnotationsRequestBuilder {
    public static func listForNoteRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        guard let url = URL(string: "\(normalized)\(prefix)/api/notes/vaults/\(encVault)/annotations?path=\(encPath)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    public static func createRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        path: String,
        baseVersion: String?,
        draft: NativeAnnotationDraft,
        cookieHeader: String
    ) -> URLRequest? {
        guard draft.validationError == nil,
              OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }

        struct CreateQuoteBody: Encodable {
            let exact: String
            let prefix: String
            let suffix: String
        }
        struct CreateBody: Encodable {
            let path: String
            let baseVersion: String?
            let kind: String
            let anchorType: String
            let color: String
            let calloutStyle: String?
            let displayMode: String
            let title: String?
            let body: String
            let quote: CreateQuoteBody
            let startOffset: Int
            let endOffset: Int
            let headingAnchor: String?
            let source: String

            enum CodingKeys: String, CodingKey {
                case path, baseVersion, kind, anchorType, color, calloutStyle, displayMode
                case title, body, quote, startOffset, endOffset, headingAnchor, source
            }

            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(path, forKey: .path)
                // Always serialize `baseVersion` explicitly (including JSON `null` for first annotation).
                try c.encode(baseVersion, forKey: .baseVersion)
                try c.encode(kind, forKey: .kind)
                try c.encode(anchorType, forKey: .anchorType)
                try c.encode(color, forKey: .color)
                if let calloutStyle { try c.encode(calloutStyle, forKey: .calloutStyle) }
                try c.encode(displayMode, forKey: .displayMode)
                if let title, !title.isEmpty { try c.encode(title, forKey: .title) }
                try c.encode(body, forKey: .body)
                try c.encode(quote, forKey: .quote)
                try c.encode(startOffset, forKey: .startOffset)
                try c.encode(endOffset, forKey: .endOffset)
                if let headingAnchor, !headingAnchor.isEmpty {
                    try c.encode(headingAnchor, forKey: .headingAnchor)
                }
                try c.encode(source, forKey: .source)
            }
        }

        let trimmedTitle = draft.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveCalloutStyle: String? = draft.kind == .callout
            ? (draft.calloutStyle ?? .note).rawValue
            : nil
        let effectiveDisplayMode: String = draft.kind == .callout
            ? draft.displayMode.rawValue
            : NativeNoteAnnotationDisplayMode.popover.rawValue

        let bodyObj = CreateBody(
            path: cleanPath,
            baseVersion: baseVersion,
            kind: draft.kind.rawValue,
            anchorType: NativeNoteAnnotationAnchorType.text.rawValue,
            color: draft.color.rawValue,
            calloutStyle: effectiveCalloutStyle,
            displayMode: effectiveDisplayMode,
            title: trimmedTitle.isEmpty ? nil : trimmedTitle,
            body: draft.body,
            quote: CreateQuoteBody(
                exact: draft.quoteExact.trimmingCharacters(in: .whitespacesAndNewlines),
                prefix: String(draft.quotePrefix.prefix(120)),
                suffix: String(draft.quoteSuffix.prefix(120))
            ),
            startOffset: max(0, draft.startOffset),
            endOffset: max(max(0, draft.startOffset), draft.endOffset),
            headingAnchor: draft.headingAnchor,
            source: "user"
        )

        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        guard let url = URL(string: "\(normalized)\(prefix)/api/notes/vaults/\(encVault)/annotations"),
              let encoded = try? JSONEncoder().encode(bodyObj) else {
            return nil
        }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }

    public static func updateRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        annotationID: String,
        path: String,
        baseVersion: String,
        draft: NativeAnnotationDraft,
        cookieHeader: String
    ) -> URLRequest? {
        guard draft.validationError == nil,
              OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              OfflineNoteRequestValidator.isValidOpaqueID(annotationID),
              baseVersion.count >= 8,
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }

        struct UpdateBody: Encodable {
            let path: String
            let baseVersion: String
            let kind: String
            let color: String
            let calloutStyle: String?
            let displayMode: String
            let title: String?
            let body: String
        }

        let trimmedTitle = draft.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let bodyObj = UpdateBody(
            path: cleanPath,
            baseVersion: baseVersion,
            kind: draft.kind.rawValue,
            color: draft.color.rawValue,
            calloutStyle: draft.kind == .callout ? (draft.calloutStyle ?? .note).rawValue : nil,
            displayMode: draft.kind == .callout ? draft.displayMode.rawValue : NativeNoteAnnotationDisplayMode.popover.rawValue,
            title: trimmedTitle.isEmpty ? nil : trimmedTitle,
            body: draft.body
        )

        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let encAnn = AttentionInboxRequestBuilder.encodeSegment(annotationID)
        guard let url = URL(string: "\(normalized)\(prefix)/api/notes/vaults/\(encVault)/annotations/\(encAnn)"),
              let encoded = try? JSONEncoder().encode(bodyObj) else {
            return nil
        }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "PATCH"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }

    public static func deleteRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        annotationID: String,
        path: String,
        baseVersion: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              OfflineNoteRequestValidator.isValidOpaqueID(annotationID),
              baseVersion.count >= 8,
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }

        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let encAnn = AttentionInboxRequestBuilder.encodeSegment(annotationID)
        let encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        let encVersion = AttentionInboxRequestBuilder.encodeQueryValue(baseVersion)
        guard let url = URL(
            string: "\(normalized)\(prefix)/api/notes/vaults/\(encVault)/annotations/\(encAnn)?path=\(encPath)&baseVersion=\(encVersion)"
        ) else {
            return nil
        }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "DELETE"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }
}

// MARK: - Service Protocol & Concrete Client

public protocol NativeAnnotationsService: Sendable {
    func listAnnotations(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteAnnotationsList

    func createAnnotation(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        baseVersion: String?,
        draft: NativeAnnotationDraft,
        hostID: String?
    ) async -> NativeAnnotationActionOutcome

    func updateAnnotation(
        profile: ServerProfile,
        vaultID: String,
        annotationID: String,
        path: String,
        baseVersion: String,
        draft: NativeAnnotationDraft,
        hostID: String?
    ) async -> NativeAnnotationActionOutcome

    func deleteAnnotation(
        profile: ServerProfile,
        vaultID: String,
        annotationID: String,
        path: String,
        baseVersion: String,
        hostID: String?
    ) async -> NativeAnnotationActionOutcome
}

private struct NativeAnnotationErrorEnvelopeDTO: Decodable {
    struct Inner: Decodable {
        let code: String?
        let message: String?
    }
    let error: Inner?
}

public struct NativeAnnotationsClient: NativeAnnotationsService, Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func listAnnotations(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteAnnotationsList {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeAnnotationsRequestBuilder.listForNoteRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            path: cleanPath,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        if http.statusCode == 401 || http.statusCode == 403 {
            throw NativeNotesError.unauthorized
        }
        guard (200...299).contains(http.statusCode) else {
            let env = try? JSONDecoder().decode(NativeAnnotationErrorEnvelopeDTO.self, from: data)
            throw NativeNotesError.serverError(
                statusCode: http.statusCode,
                message: env?.error?.message ?? "Could not load annotations (HTTP \(http.statusCode))."
            )
        }
        do {
            return try NativeAnnotationsDecoder.decodeListResponse(from: data)
        } catch {
            throw NativeNotesError.decodingError("Could not decode note annotations.")
        }
    }

    public func createAnnotation(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        baseVersion: String?,
        draft: NativeAnnotationDraft,
        hostID: String?
    ) async -> NativeAnnotationActionOutcome {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            return .forbiddenPath(path)
        }
        if let validationErr = draft.validationError {
            return .failed(validationErr)
        }
        do {
            let (originGuard, cookie) = try await authContext(for: profile)
            guard let req = NativeAnnotationsRequestBuilder.createRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                vaultID: vaultID,
                path: cleanPath,
                baseVersion: baseVersion,
                draft: draft,
                cookieHeader: cookie
            ) else {
                return .failed("Could not construct annotation request.")
            }
            let (data, http) = try await perform(req, originGuard: originGuard)
            if let errorOutcome = mapMutationError(statusCode: http.statusCode, data: data) {
                return errorOutcome
            }
            let (annotation, version) = try NativeAnnotationsDecoder.decodeMutationResponse(from: data)
            return .saved(annotation: annotation, version: version)
        } catch let err as NativeNotesError where err == .unauthorized {
            return .unauthorized
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    public func updateAnnotation(
        profile: ServerProfile,
        vaultID: String,
        annotationID: String,
        path: String,
        baseVersion: String,
        draft: NativeAnnotationDraft,
        hostID: String?
    ) async -> NativeAnnotationActionOutcome {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            return .forbiddenPath(path)
        }
        if let validationErr = draft.validationError {
            return .failed(validationErr)
        }
        do {
            let (originGuard, cookie) = try await authContext(for: profile)
            guard let req = NativeAnnotationsRequestBuilder.updateRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                vaultID: vaultID,
                annotationID: annotationID,
                path: cleanPath,
                baseVersion: baseVersion,
                draft: draft,
                cookieHeader: cookie
            ) else {
                return .failed("Could not construct annotation update request.")
            }
            let (data, http) = try await perform(req, originGuard: originGuard)
            if let errorOutcome = mapMutationError(statusCode: http.statusCode, data: data) {
                return errorOutcome
            }
            let (annotation, version) = try NativeAnnotationsDecoder.decodeMutationResponse(from: data)
            return .saved(annotation: annotation, version: version)
        } catch let err as NativeNotesError where err == .unauthorized {
            return .unauthorized
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    public func deleteAnnotation(
        profile: ServerProfile,
        vaultID: String,
        annotationID: String,
        path: String,
        baseVersion: String,
        hostID: String?
    ) async -> NativeAnnotationActionOutcome {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            return .forbiddenPath(path)
        }
        do {
            let (originGuard, cookie) = try await authContext(for: profile)
            guard let req = NativeAnnotationsRequestBuilder.deleteRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                vaultID: vaultID,
                annotationID: annotationID,
                path: cleanPath,
                baseVersion: baseVersion,
                cookieHeader: cookie
            ) else {
                return .failed("Could not construct annotation delete request.")
            }
            let (data, http) = try await perform(req, originGuard: originGuard)
            if let errorOutcome = mapMutationError(statusCode: http.statusCode, data: data) {
                return errorOutcome
            }
            let deleted = try NativeAnnotationsDecoder.decodeDeleteResponse(from: data)
            return .deleted(id: deleted.id, version: deleted.version)
        } catch let err as NativeNotesError where err == .unauthorized {
            return .unauthorized
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    private func mapMutationError(statusCode: Int, data: Data) -> NativeAnnotationActionOutcome? {
        if statusCode == 401 || statusCode == 403 {
            return .unauthorized
        }
        guard !(200...299).contains(statusCode) else { return nil }
        let env = try? JSONDecoder().decode(NativeAnnotationErrorEnvelopeDTO.self, from: data)
        let code = env?.error?.code ?? ""
        let msg = env?.error?.message ?? "Annotation request failed (HTTP \(statusCode))."
        if code == "invalid_sidecar" {
            return .readOnlyInvalidSidecar(msg)
        }
        if statusCode == 409 || code == "version_conflict" {
            return .versionConflict(msg)
        }
        return .failed(msg)
    }

    private func authContext(for profile: ServerProfile) async throws -> (OriginGuard, String) {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            throw NativeNotesError.notConfigured
        }
        guard let cookie = await cookieProvider.cookieHeader(for: baseURL),
              !cookie.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw NativeNotesError.unauthorized
        }
        return (originGuard, cookie)
    }

    private func perform(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.data(for: request, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            switch err {
            case .crossOriginRedirectRefused:
                throw NativeNotesError.crossOriginRedirectRefused
            case .signedOut:
                throw NativeNotesError.unauthorized
            default:
                throw NativeNotesError.offline(err.localizedDescription)
            }
        } catch {
            throw NativeNotesError.offline(error.localizedDescription)
        }
    }
}

// MARK: - Strictly Memory-Only Personal Annotations Store

@MainActor
public final class NativeAnnotationsStore: ObservableObject {
    @Published public private(set) var notePath: String?
    @Published public private(set) var vaultID: String?
    @Published public private(set) var hostID: String?
    @Published public private(set) var annotations: [NativeNoteAnnotation] = []
    @Published public private(set) var sidecarVersion: String?
    @Published public private(set) var sidecarState: NativeNoteAnnotationSidecarState = .ok
    @Published public private(set) var sidecarError: String?
    @Published public private(set) var isLoading: Bool = false
    @Published public private(set) var isMutating: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var statusMessage: String?
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var isAuthenticated: Bool = true

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeAnnotationsService
    private var stateGeneration: UInt64 = 0

    public init(service: NativeAnnotationsService) {
        self.service = service
    }

    /// True when the note's `.annotations/<path>.json` sidecar is corrupt or from a newer
    /// schema version (`state == .invalid`) and must NEVER be overwritten.
    public var isSidecarReadOnly: Bool {
        sidecarState == .invalid
    }

    public var canMutateAnnotations: Bool {
        !isLocked
            && isAuthenticated
            && !isSidecarReadOnly
            && !isMutating
            && notePath != nil
            && vaultID != nil
    }

    // MARK: - Lifecycle & App Lock Wipes

    public func clearAll() {
        stateGeneration &+= 1
        notePath = nil
        vaultID = nil
        hostID = nil
        annotations = []
        sidecarVersion = nil
        sidecarState = .ok
        sidecarError = nil
        isLoading = false
        isMutating = false
        errorMessage = nil
        statusMessage = nil
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        isAuthenticated = authenticated
        if !authenticated {
            clearAll()
        }
    }

    public func handleServerSwitched() {
        clearAll()
    }

    public func handleServerDeleted() {
        clearAll()
    }

    // MARK: - Load & CRUD Operations

    public func load(
        profile: ServerProfile?,
        vaultID: String,
        path: String,
        hostID: String?
    ) async {
        guard AppLockPolicy.allowsAnnotationsPresentation(isLocked: isLocked),
              isAuthenticated,
              let profile else {
            clearAll()
            return
        }
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            clearAll()
            return
        }

        let startGen = stateGeneration
        if self.notePath != cleanPath || self.vaultID != vaultID || self.hostID != hostID {
            annotations = []
            sidecarVersion = nil
            sidecarState = .ok
            sidecarError = nil
        }
        self.notePath = cleanPath
        self.vaultID = vaultID
        self.hostID = hostID
        isLoading = true
        errorMessage = nil

        do {
            let list = try await service.listAnnotations(
                profile: profile,
                vaultID: vaultID,
                path: cleanPath,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == startGen, self.notePath == cleanPath else { return }
            annotations = list.annotations
            sidecarVersion = list.version
            sidecarState = list.state
            sidecarError = list.error
            isLoading = false
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoading = false
            errorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func createAnnotation(
        draft: NativeAnnotationDraft,
        profile: ServerProfile?
    ) async -> NativeAnnotationActionOutcome {
        guard AppLockPolicy.allowsAnnotationsMutation(isLocked: isLocked),
              isAuthenticated else {
            return .deniedWhileLocked
        }
        guard !isSidecarReadOnly else {
            let msg = sidecarError ?? "Annotation sidecar is invalid and read-only."
            errorMessage = msg
            return .readOnlyInvalidSidecar(msg)
        }
        guard let profile, let vaultID, let notePath else {
            return .failed("No note is open.")
        }

        let startGen = stateGeneration
        isMutating = true
        errorMessage = nil
        statusMessage = nil

        let outcome = await service.createAnnotation(
            profile: profile,
            vaultID: vaultID,
            path: notePath,
            baseVersion: sidecarVersion,
            draft: draft,
            hostID: hostID
        )
        guard !isLocked, stateGeneration == startGen else { return .deniedWhileLocked }
        isMutating = false

        await handleMutationOutcome(outcome, profile: profile, vaultID: vaultID, path: notePath, hostID: hostID)
        return outcome
    }

    @discardableResult
    public func updateAnnotation(
        id: String,
        draft: NativeAnnotationDraft,
        profile: ServerProfile?
    ) async -> NativeAnnotationActionOutcome {
        guard AppLockPolicy.allowsAnnotationsMutation(isLocked: isLocked),
              isAuthenticated else {
            return .deniedWhileLocked
        }
        guard !isSidecarReadOnly else {
            let msg = sidecarError ?? "Annotation sidecar is invalid and read-only."
            errorMessage = msg
            return .readOnlyInvalidSidecar(msg)
        }
        guard let profile, let vaultID, let notePath, let baseVersion = sidecarVersion else {
            return .failed("Reload annotations before editing.")
        }

        let startGen = stateGeneration
        isMutating = true
        errorMessage = nil
        statusMessage = nil

        let outcome = await service.updateAnnotation(
            profile: profile,
            vaultID: vaultID,
            annotationID: id,
            path: notePath,
            baseVersion: baseVersion,
            draft: draft,
            hostID: hostID
        )
        guard !isLocked, stateGeneration == startGen else { return .deniedWhileLocked }
        isMutating = false

        await handleMutationOutcome(outcome, profile: profile, vaultID: vaultID, path: notePath, hostID: hostID)
        return outcome
    }

    @discardableResult
    public func deleteAnnotation(
        id: String,
        profile: ServerProfile?
    ) async -> NativeAnnotationActionOutcome {
        guard AppLockPolicy.allowsAnnotationsMutation(isLocked: isLocked),
              isAuthenticated else {
            return .deniedWhileLocked
        }
        guard !isSidecarReadOnly else {
            let msg = sidecarError ?? "Annotation sidecar is invalid and read-only."
            errorMessage = msg
            return .readOnlyInvalidSidecar(msg)
        }
        guard let profile, let vaultID, let notePath, let baseVersion = sidecarVersion else {
            return .failed("Reload annotations before deleting.")
        }

        let startGen = stateGeneration
        isMutating = true
        errorMessage = nil
        statusMessage = nil

        let outcome = await service.deleteAnnotation(
            profile: profile,
            vaultID: vaultID,
            annotationID: id,
            path: notePath,
            baseVersion: baseVersion,
            hostID: hostID
        )
        guard !isLocked, stateGeneration == startGen else { return .deniedWhileLocked }
        isMutating = false

        await handleMutationOutcome(outcome, profile: profile, vaultID: vaultID, path: notePath, hostID: hostID)
        return outcome
    }

    private func handleMutationOutcome(
        _ outcome: NativeAnnotationActionOutcome,
        profile: ServerProfile,
        vaultID: String,
        path: String,
        hostID: String?
    ) async {
        switch outcome {
        case .saved(let ann, let version):
            sidecarVersion = version
            sidecarState = .ok
            if let idx = annotations.firstIndex(where: { $0.id == ann.id }) {
                annotations[idx] = ann
            } else {
                annotations.append(ann)
                annotations.sort { $0.id < $1.id }
            }
            statusMessage = "Saved \(ann.kind.displayName.lowercased())."

        case .deleted(let id, let version):
            sidecarVersion = version
            annotations.removeAll { $0.id == id }
            statusMessage = "Deleted annotation."

        case .readOnlyInvalidSidecar(let msg):
            sidecarState = .invalid
            sidecarError = msg
            errorMessage = msg

        case .versionConflict(let msg):
            await load(profile: profile, vaultID: vaultID, path: path, hostID: hostID)
            errorMessage = "\(msg) Reloaded latest annotations."

        case .unauthorized:
            clearAll()
            isAuthenticated = false
            onUnauthorized?()

        case .forbiddenPath(let badPath):
            errorMessage = NativeNotesError.forbiddenPath(badPath).errorDescription

        case .deniedWhileLocked:
            break

        case .failed(let msg):
            errorMessage = msg
        }
    }
}
