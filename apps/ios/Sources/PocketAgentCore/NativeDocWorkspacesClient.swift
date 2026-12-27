import Combine
import Foundation

// MARK: - Document Workspaces Path Sanitization & MIME Policy (PA-402)

public enum NativeDocWorkspacePathPolicy {
    private static let forbiddenSegments: Set<String> = [
        ".obsidian",
        ".git",
        ".worktrees",
        ".annotations",
    ]

    /// Sanitizes a relative POSIX path inside a document workspace.
    ///
    /// Rejects empty strings, leading slashes (absolute paths), backslashes, `..` or `.`
    /// traversal segments, control/null characters, `.obsidian/`, `.git/`, `.worktrees/`,
    /// `.annotations/`, `.pocketagent*`, and paths > 1024 UTF-8 bytes.
    public static func sanitizeRelativePath(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= 1024,
              !trimmed.hasPrefix("/"),
              !trimmed.contains("\\"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .newlines) == nil else {
            return nil
        }

        let segments = trimmed.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard !segments.isEmpty else { return nil }

        for seg in segments {
            if seg.isEmpty || seg == "." || seg == ".." {
                return nil
            }
            let lower = seg.lowercased()
            if forbiddenSegments.contains(lower) || lower.hasPrefix(".pocketagent") {
                return nil
            }
            if seg.unicodeScalars.contains(where: { $0.value == 0 }) {
                return nil
            }
        }
        return segments.joined(separator: "/")
    }

    /// Maps a sanitized filename/path to its MIME type for `QuickLookPresenter`.
    public static func mimeType(for path: String) -> String? {
        let ext = NativeNotesPathPolicy.fileExtension(of: path)
        switch ext {
        case "pdf":
            return "application/pdf"
        case "png":
            return "image/png"
        case "jpg", "jpeg":
            return "image/jpeg"
        case "webp":
            return "image/webp"
        case "gif":
            return "image/gif"
        case "heic":
            return "image/heic"
        case "heif":
            return "image/heif"
        case "tiff", "tif":
            return "image/tiff"
        case "bmp":
            return "image/bmp"
        case "docx":
            return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        case "xlsx":
            return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        case "pptx":
            return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        case "md", "markdown":
            return "text/markdown"
        case "csv":
            return "text/csv"
        case "json":
            return "application/json"
        case "txt", "log":
            return "text/plain"
        default:
            return nil
        }
    }

    /// True when the file supports native `QLPreviewController` viewing via `QuickLookPresenter`.
    public static func supportsQuickLook(path: String) -> Bool {
        guard let mime = mimeType(for: path) else { return false }
        return QuickLookMimeAllowlist.normalize(mime) != nil
    }

    /// True when Apple Pencil Markup should be enabled in `QuickLookPresenter` (PDFs & raster images).
    public static func supportsApplePencilMarkup(path: String) -> Bool {
        guard let mime = mimeType(for: path) else { return false }
        return QuickLookMimeAllowlist.supportsMarkup(mimeType: mime)
    }
}

// MARK: - Document Workspaces Domain Models

public struct NativeDocWorkspace: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let workspaceID: String
    public let name: String
    public let path: String
    public let kind: String
    public let indexEnabled: Bool
    public let indexMode: String
    public let autoApproveEdits: Bool
    public let hasBrief: Bool
    public let hostID: String?
    public let hostLabel: String?

    public init(
        workspaceID: String,
        name: String,
        path: String = "",
        kind: String = "documents",
        indexEnabled: Bool = true,
        indexMode: String = "keyword",
        autoApproveEdits: Bool = false,
        hasBrief: Bool = false,
        hostID: String? = nil,
        hostLabel: String? = nil
    ) {
        self.id = "\(hostID ?? "local"):\(workspaceID)"
        self.workspaceID = workspaceID
        self.name = name
        self.path = path
        self.kind = kind
        self.indexEnabled = indexEnabled
        self.indexMode = indexMode
        self.autoApproveEdits = autoApproveEdits
        self.hasBrief = hasBrief
        self.hostID = hostID
        self.hostLabel = hostLabel
    }

    public var isNotesVault: Bool {
        kind.lowercased() == "notes"
    }
}

public enum NativeDocFileKind: String, Codable, Equatable, Hashable, Sendable {
    case pdf
    case docx
    case xlsx
    case pptx
    case text
    case other
}

public struct NativeDocFileEntry: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public let path: String
    public let name: String
    public let isDir: Bool
    public let size: Int
    public let mtimeMs: Double
    public let kind: NativeDocFileKind
    public let extractStatus: String
    public let extractError: String?
    public let pages: Int?
    public let totalPages: Int?
    public let truncated: Bool

    public init(
        path: String,
        name: String? = nil,
        isDir: Bool,
        size: Int = 0,
        mtimeMs: Double = 0,
        kind: NativeDocFileKind = .other,
        extractStatus: String = "none",
        extractError: String? = nil,
        pages: Int? = nil,
        totalPages: Int? = nil,
        truncated: Bool = false
    ) {
        self.path = path
        self.name = name ?? NativeNotesPathPolicy.baseName(of: path)
        self.isDir = isDir
        self.size = max(0, size)
        self.mtimeMs = mtimeMs
        self.kind = kind
        self.extractStatus = extractStatus
        self.extractError = extractError
        self.pages = pages
        self.totalPages = totalPages
        self.truncated = truncated
    }

    public var parentFolderPath: String {
        NativeNotesPathPolicy.parentDir(of: path)
    }

    public var supportsQuickLook: Bool {
        !isDir && NativeDocWorkspacePathPolicy.supportsQuickLook(path: path)
    }

    public var supportsMarkup: Bool {
        !isDir && NativeDocWorkspacePathPolicy.supportsApplePencilMarkup(path: path)
    }
}

public struct NativeDocWorkspaceFilesSnapshot: Equatable, Sendable {
    public let workspace: NativeDocWorkspace
    public let entries: [NativeDocFileEntry]
    public let hasBrief: Bool
    public let truncated: Bool

    public init(
        workspace: NativeDocWorkspace,
        entries: [NativeDocFileEntry],
        hasBrief: Bool = false,
        truncated: Bool = false
    ) {
        self.workspace = workspace
        self.entries = entries
        self.hasBrief = hasBrief
        self.truncated = truncated
    }
}

public struct NativeDocSearchHit: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { "\(path):\(ordinal):\(location)" }
    public let path: String
    public let kind: NativeDocFileKind
    public let version: String
    public let ordinal: Int
    public let location: String
    public let snippet: String
    public let score: Double
    public let matchType: String

    public init(
        path: String,
        kind: NativeDocFileKind,
        version: String = "",
        ordinal: Int = 0,
        location: String = "",
        snippet: String = "",
        score: Double = 0.5,
        matchType: String = "keyword"
    ) {
        self.path = path
        self.kind = kind
        self.version = version
        self.ordinal = ordinal
        self.location = location
        self.snippet = snippet
        self.score = score
        self.matchType = matchType
    }

    public var fileName: String {
        NativeNotesPathPolicy.baseName(of: path)
    }
}

public struct NativeDocSearchResponse: Equatable, Sendable {
    public let query: String
    public let mode: String
    public let degradedReason: String?
    public let hits: [NativeDocSearchHit]

    public init(query: String, mode: String, degradedReason: String? = nil, hits: [NativeDocSearchHit]) {
        self.query = query
        self.mode = mode
        self.degradedReason = degradedReason
        self.hits = hits
    }
}

public struct NativeDocPreviewSheet: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { name }
    public let name: String
    public let rows: [[String]]
    public let totalRows: Int
    public let totalCols: Int

    public init(name: String, rows: [[String]], totalRows: Int, totalCols: Int) {
        self.name = name
        self.rows = rows
        self.totalRows = totalRows
        self.totalCols = totalCols
    }
}

public struct NativeDocFilePreview: Equatable, Sendable {
    public let path: String
    public let name: String
    public let size: Int
    public let kind: NativeDocFileKind
    public let previewKind: String
    public let text: String?
    public let sheets: [NativeDocPreviewSheet]
    public let truncated: Bool
    public let extractError: String?

    public init(
        path: String,
        name: String,
        size: Int,
        kind: NativeDocFileKind,
        previewKind: String,
        text: String? = nil,
        sheets: [NativeDocPreviewSheet] = [],
        truncated: Bool = false,
        extractError: String? = nil
    ) {
        self.path = path
        self.name = name
        self.size = size
        self.kind = kind
        self.previewKind = previewKind
        self.text = text
        self.sheets = sheets
        self.truncated = truncated
        self.extractError = extractError
    }
}

// MARK: - Request Builder (Existing /api/doc-workspaces* Endpoints)

public enum NativeDocWorkspacesRequestBuilder {
    public static func listWorkspacesRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURL: normalized, path: "\(prefix)/api/doc-workspaces", cookieHeader: cookieHeader)
    }

    public static func listFilesRequest(
        baseURLString: String,
        hostID: String?,
        workspaceID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(workspaceID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encID = AttentionInboxRequestBuilder.encodeSegment(workspaceID)
        return makeGet(
            baseURL: normalized,
            path: "\(prefix)/api/doc-workspaces/\(encID)/files",
            cookieHeader: cookieHeader
        )
    }

    public static func searchRequest(
        baseURLString: String,
        hostID: String?,
        workspaceID: String,
        query: String,
        pathPrefix: String? = nil,
        limit: Int = 25,
        cookieHeader: String
    ) -> URLRequest? {
        let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedQuery.isEmpty,
              OfflineNoteRequestValidator.isValidOpaqueID(workspaceID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        var items = [
            "q=\(AttentionInboxRequestBuilder.encodeQueryValue(String(trimmedQuery.prefix(200))))",
            "limit=\(max(1, min(50, limit)))",
        ]
        if let pathPrefix, !pathPrefix.isEmpty {
            guard let cleanPrefix = NativeDocWorkspacePathPolicy.sanitizeRelativePath(pathPrefix) else {
                return nil
            }
            items.append("path=\(AttentionInboxRequestBuilder.encodeQueryValue(cleanPrefix))")
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encID = AttentionInboxRequestBuilder.encodeSegment(workspaceID)
        return makeGet(
            baseURL: normalized,
            path: "\(prefix)/api/doc-workspaces/\(encID)/search?\(items.joined(separator: "&"))",
            cookieHeader: cookieHeader
        )
    }

    public static func previewFileRequest(
        baseURLString: String,
        hostID: String?,
        workspaceID: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(workspaceID),
              let cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encID = AttentionInboxRequestBuilder.encodeSegment(workspaceID)
        let encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        return makeGet(
            baseURL: normalized,
            path: "\(prefix)/api/doc-workspaces/\(encID)/files/preview?path=\(encPath)",
            cookieHeader: cookieHeader
        )
    }

    /// Builds a validated same-origin `GET [/h/<hostId>]/api/doc-workspaces/:id/files/download?path=...&inline=1`
    /// URL string for `QuickLookPresenter`, strictly sanitizing `path` first.
    public static func downloadURLString(
        baseURLString: String,
        hostID: String?,
        workspaceID: String,
        path: String,
        inline: Bool = true
    ) -> String? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(workspaceID),
              let cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encID = AttentionInboxRequestBuilder.encodeSegment(workspaceID)
        let encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        let inlineParam = inline ? "&inline=1" : ""
        return "\(normalized)\(prefix)/api/doc-workspaces/\(encID)/files/download?path=\(encPath)\(inlineParam)"
    }

    /// Builds a `QuickLookRequest` validated against `OriginGuard` and `QuickLookMimeAllowlist`,
    /// enabling Apple Pencil Markup on PDFs & raster images.
    public static func buildQuickLookRequest(
        baseURLString: String,
        hostID: String?,
        workspaceID: String,
        path: String,
        requestID: String = "docws_\(UUID().uuidString.prefix(12))"
    ) -> QuickLookRequest? {
        guard let cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path),
              let mimeType = NativeDocWorkspacePathPolicy.mimeType(for: cleanPath),
              QuickLookMimeAllowlist.normalize(mimeType) != nil,
              let originGuard = OriginGuard(allowedURLString: baseURLString),
              let urlString = downloadURLString(
                  baseURLString: baseURLString,
                  hostID: hostID,
                  workspaceID: workspaceID,
                  path: cleanPath,
                  inline: true
              ),
              let validatedURL = try? QuickLookRequestValidator.validateSameOriginURL(urlString, originGuard: originGuard),
              let safeFilename = try? QuickLookRequestValidator.sanitizeFilename(
                  NativeNotesPathPolicy.baseName(of: cleanPath),
                  mimeType: mimeType
              ) else {
            return nil
        }
        return QuickLookRequest(
            requestId: requestID,
            url: validatedURL,
            filename: safeFilename,
            mimeType: mimeType,
            allowMarkup: QuickLookMimeAllowlist.supportsMarkup(mimeType: mimeType)
        )
    }

    private static func makeGet(
        baseURL: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let url = URL(string: "\(baseURL)\(path)") else { return nil }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }
}

// MARK: - Service Protocol & Concrete Client

public protocol NativeDocWorkspacesService: Sendable {
    func listWorkspaces(profile: ServerProfile, hostID: String?, hostLabel: String?) async throws -> [NativeDocWorkspace]
    func listFiles(profile: ServerProfile, workspaceID: String, hostID: String?, hostLabel: String?) async throws -> NativeDocWorkspaceFilesSnapshot
    func search(profile: ServerProfile, workspaceID: String, query: String, pathPrefix: String?, hostID: String?) async throws -> NativeDocSearchResponse
    func previewFile(profile: ServerProfile, workspaceID: String, path: String, hostID: String?) async throws -> NativeDocFilePreview
}

private struct DocWorkspaceDTO: Decodable {
    let id: String
    let name: String
    let path: String?
    let kind: String?
    let indexEnabled: Bool?
    let indexMode: String?
    let autoApproveEdits: Bool?
    let hasBrief: Bool?
}

private struct DocWorkspaceListDTO: Decodable {
    let workspaces: [DocWorkspaceDTO]
}

private struct DocFileEntryDTO: Decodable {
    let path: String
    let name: String
    let isDir: Bool
    let size: Int?
    let mtimeMs: Double?
    let kind: String?
    let extractStatus: String?
    let extractError: String?
    let pages: Int?
    let totalPages: Int?
    let truncated: Bool?
}

private struct DocWorkspaceFilesDTO: Decodable {
    let workspace: DocWorkspaceDTO
    let entries: [DocFileEntryDTO]
    let hasBrief: Bool?
    let truncated: Bool?
}

private struct DocSearchHitDTO: Decodable {
    let path: String
    let kind: String?
    let version: String?
    let ordinal: Int?
    let location: String?
    let snippet: String?
    let score: Double?
    let matchType: String?
}

private struct DocSearchResponseDTO: Decodable {
    let query: String
    let mode: String
    let degradedReason: String?
    let hits: [DocSearchHitDTO]
}

private struct DocPreviewSheetDTO: Decodable {
    let name: String
    let rows: [[String]]
    let totalRows: Int
    let totalCols: Int
}

private struct DocFilePreviewDTO: Decodable {
    let path: String
    let name: String
    let size: Int?
    let kind: String?
    let previewKind: String
    let text: String?
    let sheets: [DocPreviewSheetDTO]?
    let truncated: Bool?
    let extractError: String?
}

private struct DocWorkspaceErrorEnvelopeDTO: Decodable {
    struct Inner: Decodable {
        let code: String?
        let message: String?
    }
    let error: Inner?
}

public struct NativeDocWorkspacesClient: NativeDocWorkspacesService, Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func listWorkspaces(
        profile: ServerProfile,
        hostID: String?,
        hostLabel: String?
    ) async throws -> [NativeDocWorkspace] {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeDocWorkspacesRequestBuilder.listWorkspacesRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        guard let decoded = try? JSONDecoder().decode(DocWorkspaceListDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode document workspaces.")
        }
        return decoded.workspaces
            .map { mapWorkspace($0, hostID: hostID, hostLabel: hostLabel) }
            .filter { !$0.isNotesVault }
    }

    public func listFiles(
        profile: ServerProfile,
        workspaceID: String,
        hostID: String?,
        hostLabel: String?
    ) async throws -> NativeDocWorkspaceFilesSnapshot {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeDocWorkspacesRequestBuilder.listFilesRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            workspaceID: workspaceID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        guard let decoded = try? JSONDecoder().decode(DocWorkspaceFilesDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode workspace files.")
        }
        let entries = decoded.entries.compactMap { dto -> NativeDocFileEntry? in
            guard let cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(dto.path) else {
                return nil
            }
            return NativeDocFileEntry(
                path: cleanPath,
                name: dto.name,
                isDir: dto.isDir,
                size: dto.size ?? 0,
                mtimeMs: dto.mtimeMs ?? 0,
                kind: dto.kind.flatMap(NativeDocFileKind.init(rawValue:)) ?? .other,
                extractStatus: dto.extractStatus ?? "none",
                extractError: dto.extractError,
                pages: dto.pages,
                totalPages: dto.totalPages,
                truncated: dto.truncated ?? false
            )
        }
        return NativeDocWorkspaceFilesSnapshot(
            workspace: mapWorkspace(decoded.workspace, hostID: hostID, hostLabel: hostLabel),
            entries: entries,
            hasBrief: decoded.hasBrief ?? false,
            truncated: decoded.truncated ?? false
        )
    }

    public func search(
        profile: ServerProfile,
        workspaceID: String,
        query: String,
        pathPrefix: String?,
        hostID: String?
    ) async throws -> NativeDocSearchResponse {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeDocWorkspacesRequestBuilder.searchRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            workspaceID: workspaceID,
            query: query,
            pathPrefix: pathPrefix,
            cookieHeader: cookie
        ) else {
            return NativeDocSearchResponse(query: query, mode: "keyword", hits: [])
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        guard let decoded = try? JSONDecoder().decode(DocSearchResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode workspace search results.")
        }
        let hits = decoded.hits.compactMap { hit -> NativeDocSearchHit? in
            guard let cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(hit.path) else {
                return nil
            }
            return NativeDocSearchHit(
                path: cleanPath,
                kind: hit.kind.flatMap(NativeDocFileKind.init(rawValue:)) ?? .other,
                version: hit.version ?? "",
                ordinal: hit.ordinal ?? 0,
                location: hit.location ?? "",
                snippet: hit.snippet ?? "",
                score: hit.score ?? 0.5,
                matchType: hit.matchType ?? "keyword"
            )
        }
        return NativeDocSearchResponse(
            query: decoded.query,
            mode: decoded.mode,
            degradedReason: decoded.degradedReason,
            hits: hits
        )
    }

    public func previewFile(
        profile: ServerProfile,
        workspaceID: String,
        path: String,
        hostID: String?
    ) async throws -> NativeDocFilePreview {
        guard let cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeDocWorkspacesRequestBuilder.previewFileRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            workspaceID: workspaceID,
            path: cleanPath,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        guard let decoded = try? JSONDecoder().decode(DocFilePreviewDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode document preview.")
        }
        let sheets = (decoded.sheets ?? []).map { s in
            NativeDocPreviewSheet(name: s.name, rows: s.rows, totalRows: s.totalRows, totalCols: s.totalCols)
        }
        return NativeDocFilePreview(
            path: cleanPath,
            name: decoded.name,
            size: decoded.size ?? 0,
            kind: decoded.kind.flatMap(NativeDocFileKind.init(rawValue:)) ?? .other,
            previewKind: decoded.previewKind,
            text: decoded.text,
            sheets: sheets,
            truncated: decoded.truncated ?? false,
            extractError: decoded.extractError
        )
    }

    private func mapWorkspace(_ dto: DocWorkspaceDTO, hostID: String?, hostLabel: String?) -> NativeDocWorkspace {
        NativeDocWorkspace(
            workspaceID: dto.id,
            name: dto.name,
            path: dto.path ?? "",
            kind: dto.kind ?? "documents",
            indexEnabled: dto.indexEnabled ?? true,
            indexMode: dto.indexMode ?? "keyword",
            autoApproveEdits: dto.autoApproveEdits ?? false,
            hasBrief: dto.hasBrief ?? false,
            hostID: hostID,
            hostLabel: hostLabel
        )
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

    private func checkStatus(_ statusCode: Int, data: Data) throws {
        if statusCode == 401 || statusCode == 403 {
            throw NativeNotesError.unauthorized
        }
        guard (200...299).contains(statusCode) else {
            let env = try? JSONDecoder().decode(DocWorkspaceErrorEnvelopeDTO.self, from: data)
            throw NativeNotesError.serverError(
                statusCode: statusCode,
                message: env?.error?.message ?? "Document workspace request failed (HTTP \(statusCode))."
            )
        }
    }
}

// MARK: - Strictly Memory-Only Document Workspaces Browser Store

@MainActor
public final class NativeDocWorkspacesStore: ObservableObject {
    @Published public private(set) var workspaces: [NativeDocWorkspace] = []
    @Published public private(set) var activeWorkspace: NativeDocWorkspace?
    @Published public private(set) var allEntries: [NativeDocFileEntry] = []
    @Published public private(set) var currentFolderPath: String = ""
    @Published public var searchQuery: String = ""
    @Published public private(set) var searchHits: [NativeDocSearchHit] = []
    @Published public private(set) var activeInlinePreview: NativeDocFilePreview?

    @Published public private(set) var isLoadingWorkspaces: Bool = false
    @Published public private(set) var isLoadingFiles: Bool = false
    @Published public private(set) var isSearching: Bool = false
    @Published public private(set) var isLoadingPreview: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var isAuthenticated: Bool = true

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeDocWorkspacesService
    private var stateGeneration: UInt64 = 0
    private var searchTask: Task<Void, Never>?

    public init(service: NativeDocWorkspacesService) {
        self.service = service
    }

    public func filteredWorkspaces(matching query: String) -> [NativeDocWorkspace] {
        guard !isLocked else { return [] }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return workspaces }
        return workspaces.filter {
            $0.name.lowercased().contains(q) || $0.path.lowercased().contains(q)
        }
    }

    /// Direct children (folders first, then files) inside `currentFolderPath`.
    public var currentFolderEntries: [NativeDocFileEntry] {
        guard !isLocked else { return [] }
        let targetParent = currentFolderPath
        var directDirs: [String: NativeDocFileEntry] = [:]
        var directFiles: [NativeDocFileEntry] = []

        for entry in allEntries {
            let parent = entry.parentFolderPath
            if parent == targetParent {
                if entry.isDir {
                    directDirs[entry.path] = entry
                } else {
                    directFiles.append(entry)
                }
            } else if targetParent.isEmpty || entry.path.hasPrefix(targetParent + "/") {
                let tail = targetParent.isEmpty
                    ? entry.path
                    : String(entry.path.dropFirst(targetParent.count + 1))
                if let slash = tail.firstIndex(of: "/") {
                    let seg = String(tail[..<slash])
                    let dirPath = targetParent.isEmpty ? seg : "\(targetParent)/\(seg)"
                    if directDirs[dirPath] == nil {
                        directDirs[dirPath] = NativeDocFileEntry(path: dirPath, name: seg, isDir: true)
                    }
                }
            }
        }

        let sortedDirs = directDirs.values.sorted {
            $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
        }
        let sortedFiles = directFiles.sorted {
            $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
        }
        return sortedDirs + sortedFiles
    }

    /// Instant local filename filter over loaded entries while full-text search runs.
    public var localFilenameMatches: [NativeDocFileEntry] {
        guard !isLocked else { return [] }
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return [] }
        return allEntries
            .filter { !$0.isDir && ($0.name.lowercased().contains(q) || $0.path.lowercased().contains(q)) }
            .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }

    public var breadcrumbSegments: [(label: String, path: String)] {
        guard !currentFolderPath.isEmpty else { return [] }
        let parts = currentFolderPath.split(separator: "/").map(String.init)
        var out: [(String, String)] = []
        var acc = ""
        for part in parts {
            acc = acc.isEmpty ? part : "\(acc)/\(part)"
            out.append((part, acc))
        }
        return out
    }

    // MARK: - Lifecycle & App Lock Wipes

    public func clearAll() {
        stateGeneration &+= 1
        searchTask?.cancel()
        searchTask = nil
        workspaces = []
        activeWorkspace = nil
        allEntries = []
        currentFolderPath = ""
        searchQuery = ""
        searchHits = []
        activeInlinePreview = nil
        isLoadingWorkspaces = false
        isLoadingFiles = false
        isSearching = false
        isLoadingPreview = false
        errorMessage = nil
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

    public func dismissInlinePreview() {
        activeInlinePreview = nil
    }

    public func navigateToFolder(_ path: String) {
        guard !isLocked else { return }
        if path.isEmpty {
            currentFolderPath = ""
        } else if let clean = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path) {
            currentFolderPath = clean
        }
    }

    public func navigateUp() {
        guard !currentFolderPath.isEmpty else { return }
        currentFolderPath = NativeNotesPathPolicy.parentDir(of: currentFolderPath)
    }

    // MARK: - Networking

    public func refreshWorkspaces(
        profile: ServerProfile?,
        hostID: String?,
        hostLabel: String? = nil
    ) async {
        guard AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile else {
            clearAll()
            return
        }
        let startGen = stateGeneration
        isLoadingWorkspaces = true
        errorMessage = nil

        do {
            let list = try await service.listWorkspaces(
                profile: profile,
                hostID: hostID,
                hostLabel: hostLabel
            )
            guard !isLocked, stateGeneration == startGen else { return }
            workspaces = list.sorted {
                $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
            }
            isLoadingWorkspaces = false
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingWorkspaces = false
            // Don't loudly fail Home screen if doc-workspaces fails transiently.
            errorMessage = error.localizedDescription
        }
    }

    public func openWorkspace(
        profile: ServerProfile?,
        workspaceID: String,
        workspaceName: String,
        hostID: String?,
        hostLabel: String? = nil
    ) async {
        guard AppLockPolicy.allowsDocWorkspacesPresentation(isLocked: isLocked),
              AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked: isLocked),
              isAuthenticated,
              let profile else {
            clearAll()
            return
        }

        let startGen = stateGeneration
        if activeWorkspace?.workspaceID != workspaceID || activeWorkspace?.hostID != hostID {
            allEntries = []
            currentFolderPath = ""
            searchQuery = ""
            searchHits = []
            activeInlinePreview = nil
        }
        activeWorkspace = NativeDocWorkspace(
            workspaceID: workspaceID,
            name: workspaceName,
            hostID: hostID,
            hostLabel: hostLabel
        )
        isLoadingFiles = true
        errorMessage = nil

        do {
            let snap = try await service.listFiles(
                profile: profile,
                workspaceID: workspaceID,
                hostID: hostID,
                hostLabel: hostLabel
            )
            guard !isLocked, stateGeneration == startGen else { return }
            activeWorkspace = snap.workspace
            allEntries = snap.entries
            isLoadingFiles = false
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingFiles = false
            errorMessage = error.localizedDescription
        }
    }

    public func scheduleSearch(profile: ServerProfile?) {
        searchTask?.cancel()
        searchTask = nil
        guard AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked: isLocked),
              let profile,
              let ws = activeWorkspace else {
            searchHits = []
            isSearching = false
            return
        }
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else {
            searchHits = []
            isSearching = false
            return
        }

        let startGen = stateGeneration
        isSearching = true
        searchTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 220_000_000)
            guard !Task.isCancelled, let self, !self.isLocked, self.stateGeneration == startGen else { return }
            do {
                let res = try await self.service.search(
                    profile: profile,
                    workspaceID: ws.workspaceID,
                    query: q,
                    pathPrefix: nil,
                    hostID: ws.hostID
                )
                guard !Task.isCancelled, !self.isLocked, self.stateGeneration == startGen else { return }
                self.searchHits = res.hits
                self.isSearching = false
            } catch {
                guard !Task.isCancelled, !self.isLocked, self.stateGeneration == startGen else { return }
                self.isSearching = false
            }
        }
    }

    public func loadInlinePreview(
        profile: ServerProfile?,
        path: String
    ) async {
        guard AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked: isLocked),
              let profile,
              let ws = activeWorkspace else {
            return
        }
        guard let cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path) else {
            errorMessage = NativeNotesError.forbiddenPath(path).errorDescription
            return
        }
        let startGen = stateGeneration
        isLoadingPreview = true
        errorMessage = nil

        do {
            let preview = try await service.previewFile(
                profile: profile,
                workspaceID: ws.workspaceID,
                path: cleanPath,
                hostID: ws.hostID
            )
            guard !isLocked, stateGeneration == startGen else { return }
            activeInlinePreview = preview
            isLoadingPreview = false
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingPreview = false
            errorMessage = error.localizedDescription
        }
    }
}
