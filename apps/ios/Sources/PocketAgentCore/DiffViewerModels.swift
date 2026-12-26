import Foundation

// MARK: - Native Diff & Artifact Reviewer Bridge Models (PA-362)

public enum DiffViewerTargetKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case session = "session"
    case plannerChat = "planner"
}

public enum DiffViewerTab: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case diff
    case artifacts
}

public enum DiffViewerSessionTransport: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case structured
    case terminal
}

/// Outcome returned by the host shell when `NativeDiffViewerView` attempts to
/// deliver a line-level "Ask Agent" reference. Ensures the viewer never claims
/// delivery succeeded or silently dismisses when nothing could be delivered.
public enum DiffViewerAskAgentDeliveryOutcome: Equatable, Sendable {
    case deliveredToNativeComposer
    case dispatchedToWebView
    case unavailable(String)
}

/// Validated `openDiffViewer` JS -> Swift bridge / deep-link request.
public struct DiffViewerOpenRequest: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String {
        "\(kind.rawValue):\(transport?.rawValue ?? "any"):\(hostId ?? "local"):\(sessionId):\(initialPath ?? ""):\(initialTab.rawValue)"
    }

    public let sessionId: String
    public let hostId: String?
    public let initialPath: String?
    public let kind: DiffViewerTargetKind
    public let initialTab: DiffViewerTab
    public let transport: DiffViewerSessionTransport?

    public init(
        sessionId: String,
        hostId: String? = nil,
        initialPath: String? = nil,
        kind: DiffViewerTargetKind = .session,
        initialTab: DiffViewerTab = .diff,
        transport: DiffViewerSessionTransport? = nil
    ) {
        self.sessionId = sessionId
        self.hostId = hostId
        self.initialPath = initialPath
        self.kind = kind
        self.initialTab = initialTab
        self.transport = transport
    }
}

public enum DiffViewerRequestValidator {
    public static let allowedTopLevelKeys: Set<String> = [
        "type",
        "sessionId",
        "hostId",
        "initialPath",
        "kind",
        "initialTab",
        "transport",
    ]
    public static let maxInitialPathLength = 512

    public static func decodeOpenRequest(from rawDict: [String: Any]) throws -> DiffViewerOpenRequest {
        for key in rawDict.keys.sorted() where !allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }
        guard let rawSessionID = rawDict["sessionId"] as? String else {
            throw BridgeMessageError.invalidField("sessionId")
        }
        let sessionId = rawSessionID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard NativeChromeValidator.isValidOpaqueID(sessionId) else {
            throw BridgeMessageError.invalidField("sessionId")
        }

        var hostId: String?
        if let rawHost = rawDict["hostId"], !(rawHost is NSNull) {
            guard let hostString = rawHost as? String else {
                throw BridgeMessageError.invalidField("hostId")
            }
            let trimmedHost = hostString.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedHost.isEmpty {
                guard NativeChromeValidator.isValidOpaqueID(trimmedHost) else {
                    throw BridgeMessageError.invalidField("hostId")
                }
                hostId = trimmedHost
            }
        }

        var initialPath: String?
        if let rawPath = rawDict["initialPath"], !(rawPath is NSNull) {
            guard let pathString = rawPath as? String else {
                throw BridgeMessageError.invalidField("initialPath")
            }
            let normalized = try validateOptionalRelativePath(pathString)
            initialPath = normalized
        }

        let kind: DiffViewerTargetKind
        if let rawKind = rawDict["kind"], !(rawKind is NSNull) {
            guard let kindString = rawKind as? String,
                  let parsed = DiffViewerTargetKind(rawValue: kindString) else {
                throw BridgeMessageError.invalidField("kind")
            }
            kind = parsed
        } else {
            kind = .session
        }

        let initialTab: DiffViewerTab
        if let rawTab = rawDict["initialTab"], !(rawTab is NSNull) {
            guard let tabString = rawTab as? String,
                  let parsed = DiffViewerTab(rawValue: tabString) else {
                throw BridgeMessageError.invalidField("initialTab")
            }
            initialTab = parsed
        } else {
            initialTab = kind == .plannerChat ? .artifacts : .diff
        }

        var transport: DiffViewerSessionTransport?
        if let rawTransport = rawDict["transport"], !(rawTransport is NSNull) {
            guard let transportString = rawTransport as? String,
                  let parsed = DiffViewerSessionTransport(rawValue: transportString) else {
                throw BridgeMessageError.invalidField("transport")
            }
            transport = parsed
        }

        return DiffViewerOpenRequest(
            sessionId: sessionId,
            hostId: hostId,
            initialPath: initialPath,
            kind: kind,
            initialTab: initialTab,
            transport: transport
        )
    }

    public static func validateOptionalRelativePath(_ raw: String) throws -> String? {
        let trimmed = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        if trimmed.isEmpty { return nil }
        guard trimmed.utf8.count <= maxInitialPathLength,
              !trimmed.hasPrefix("/"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              !trimmed.unicodeScalars.contains("\0") else {
            throw BridgeMessageError.invalidField("initialPath")
        }
        let segments = trimmed.split(separator: "/", omittingEmptySubsequences: false)
        if segments.contains(where: { $0 == ".." }) {
            throw BridgeMessageError.invalidField("initialPath")
        }
        return trimmed
    }
}

/// Native -> Web event dispatched on `pocketagent:native-diff-ask-agent` when the user
/// taps "Ask Agent about this line" inside `NativeDiffViewerView`.
/// Strictly pre-fills the composer/PromptBox — NEVER auto-sends.
public struct DiffViewerAskAgentPayload: Codable, Equatable, Hashable, Sendable {
    public let sessionId: String
    public let hostId: String?
    public let kind: DiffViewerTargetKind
    public let filePath: String
    public let lineNumber: Int?
    public let promptText: String

    public init(
        sessionId: String,
        hostId: String? = nil,
        kind: DiffViewerTargetKind = .session,
        filePath: String,
        lineNumber: Int? = nil,
        promptText: String
    ) {
        self.sessionId = sessionId
        self.hostId = hostId
        self.kind = kind
        self.filePath = filePath
        self.lineNumber = lineNumber
        self.promptText = promptText
    }
}

// MARK: - Session & Planner Artifact Models

public struct DiffViewerArtifactItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { name }
    public let name: String
    public let size: Int
    public let modifiedAtMs: Int64
    public let kind: String
    public let summary: String?
    public let scratch: Bool
    public let mimeType: String?
    public let fileURLString: String

    public init(
        name: String,
        size: Int,
        modifiedAtMs: Int64,
        kind: String,
        summary: String? = nil,
        scratch: Bool = false,
        mimeType: String? = nil,
        fileURLString: String
    ) {
        self.name = name
        self.size = max(0, size)
        self.modifiedAtMs = modifiedAtMs
        self.kind = kind
        self.summary = summary
        self.scratch = scratch
        self.mimeType = mimeType
        self.fileURLString = fileURLString
    }

    public var displayName: String {
        (name as NSString).lastPathComponent
    }
}

public enum DiffViewerArtifactMimeMapper {
    private static let extensionToMime: [String: String] = [
        "pdf": "application/pdf",
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "webp": "image/webp",
        "gif": "image/gif",
        "heic": "image/heic",
        "heif": "image/heif",
        "tif": "image/tiff",
        "tiff": "image/tiff",
        "bmp": "image/bmp",
        "md": "text/markdown",
        "markdown": "text/markdown",
        "txt": "text/plain",
        "log": "text/plain",
        "diff": "text/plain",
        "patch": "text/plain",
        "swift": "text/plain",
        "ts": "text/plain",
        "tsx": "text/plain",
        "js": "text/plain",
        "jsx": "text/plain",
        "py": "text/plain",
        "rs": "text/plain",
        "go": "text/plain",
        "sh": "text/plain",
        "yml": "text/plain",
        "yaml": "text/plain",
        "csv": "text/csv",
        "json": "application/json",
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ]

    public static func inferQuickLookMimeType(for name: String, kind: String? = nil) -> String? {
        let ext = (name as NSString).pathExtension.lowercased()
        if let mapped = extensionToMime[ext] {
            return mapped
        }
        switch kind?.lowercased() {
        case "markdown": return "text/markdown"
        case "text": return "text/plain"
        default: return nil
        }
    }
}

// MARK: - Memory-Only Diff Cache (Zero Disk Persistence)

public struct DiffViewerCacheEntry: Equatable, Sendable {
    public let cwd: String
    public let statusText: String
    public let document: GitDiffDocument
    public let artifacts: [DiffViewerArtifactItem]
    public let artifactsSupported: Bool
    public let fetchedAt: Date

    public init(
        cwd: String,
        statusText: String,
        document: GitDiffDocument,
        artifacts: [DiffViewerArtifactItem],
        artifactsSupported: Bool,
        fetchedAt: Date = Date()
    ) {
        self.cwd = cwd
        self.statusText = statusText
        self.document = document
        self.artifacts = artifacts
        self.artifactsSupported = artifactsSupported
        self.fetchedAt = fetchedAt
    }
}

/// Strictly in-memory cache for fetched session diffs and artifacts.
/// Never written to disk, `UserDefaults`, App Group, CoreSpotlight, or logs, and
/// explicitly cleared on dismiss, App Lock, logout, server switch, or server delete.
public final class DiffViewerMemoryCache: @unchecked Sendable {
    public static let maxEntries = 8

    private let lock = NSLock()
    private var entries: [String: DiffViewerCacheEntry] = [:]
    private var insertionOrder: [String] = []

    public init() {}

    public func key(profileID: UUID, request: DiffViewerOpenRequest) -> String {
        "\(profileID.uuidString):\(request.kind.rawValue):\(request.hostId ?? "local"):\(request.sessionId)"
    }

    public func get(forKey key: String) -> DiffViewerCacheEntry? {
        lock.lock()
        defer { lock.unlock() }
        return entries[key]
    }

    public func set(_ entry: DiffViewerCacheEntry, forKey key: String) {
        lock.lock()
        defer { lock.unlock() }
        entries[key] = entry
        insertionOrder.removeAll { $0 == key }
        insertionOrder.append(key)
        while insertionOrder.count > Self.maxEntries {
            let oldest = insertionOrder.removeFirst()
            entries.removeValue(forKey: oldest)
        }
    }

    public func clearAll() {
        lock.lock()
        defer { lock.unlock() }
        entries.removeAll(keepingCapacity: false)
        insertionOrder.removeAll(keepingCapacity: false)
    }

    public var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return entries.count
    }
}

// MARK: - Authenticated API Client (Same-Origin, Cookie-Backed)

public enum DiffViewerClientError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case signedOut
    case notFound(String)
    case forbidden(String)
    case gitUnavailable(String)
    case serverError(statusCode: Int, message: String)
    case networkError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to review diffs."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .signedOut:
            return "Sign in required to load session diffs."
        case .notFound(let msg):
            return msg.isEmpty ? "Session or working directory no longer exists." : msg
        case .forbidden(let msg):
            return msg.isEmpty ? "Working directory is outside allowed workspace roots." : msg
        case .gitUnavailable(let msg):
            return msg.isEmpty ? "This session directory is not a Git repository." : msg
        case .serverError(let code, let msg):
            return msg.isEmpty ? "Server returned HTTP \(code)." : msg
        case .networkError(let msg):
            return msg.isEmpty ? "Could not reach your PocketAgent server." : msg
        }
    }
}

public protocol DiffViewerService: Sendable {
    func fetchDiff(
        profile: ServerProfile,
        request: DiffViewerOpenRequest,
        maxChars: Int
    ) async throws -> SessionDiffResponseDTO

    func fetchArtifacts(
        profile: ServerProfile,
        request: DiffViewerOpenRequest
    ) async throws -> (supported: Bool, items: [DiffViewerArtifactItem])
}

private struct ServerErrorEnvelopeDTO: Decodable {
    struct Body: Decodable {
        let code: String?
        let message: String?
    }
    let error: Body?
}

private struct SessionArtifactsResponseDTO: Decodable {
    struct Item: Decodable {
        let name: String
        let size: Int
        let modifiedAt: Int64
        let kind: String
        let summary: String?
        let scratch: Bool?
    }
    let supported: Bool
    let artifacts: [Item]
}

private struct PlannerArtifactsResponseDTO: Decodable {
    struct Item: Decodable {
        let name: String
        let size: Int
        let modifiedAt: Int64?
        let mtimeMs: Int64?
        let kind: String?
        let mimeType: String?
    }
    let artifacts: [Item]
}

public final class SessionDiffAPIClient: DiffViewerService, @unchecked Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func fetchDiff(
        profile: ServerProfile,
        request: DiffViewerOpenRequest,
        maxChars: Int = 120_000
    ) async throws -> SessionDiffResponseDTO {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw DiffViewerClientError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw DiffViewerClientError.signedOut
        }

        let clampedMax = max(500, min(200_000, maxChars))
        let prefix = CaptureRequestBuilder.hostPrefix(for: request.hostId)
        let encodedID = AttentionInboxRequestBuilder.encodeSegment(request.sessionId)
        let path = "\(prefix)/api/sessions/\(encodedID)/diff?maxChars=\(clampedMax)"

        guard let urlReq = AttentionInboxRequestBuilder.getRequest(
            baseURLString: normalized,
            path: path,
            cookieHeader: cookieHeader
        ) else {
            throw DiffViewerClientError.notConfigured
        }

        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: urlReq, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            throw mapHeadlessError(err)
        } catch {
            throw DiffViewerClientError.networkError(error.localizedDescription)
        }

        try throwIfBadHTTPStatus(http.statusCode, data: data)

        do {
            return try JSONDecoder().decode(SessionDiffResponseDTO.self, from: data)
        } catch {
            throw DiffViewerClientError.serverError(
                statusCode: http.statusCode,
                message: "Could not decode diff response from server."
            )
        }
    }

    public func fetchArtifacts(
        profile: ServerProfile,
        request: DiffViewerOpenRequest
    ) async throws -> (supported: Bool, items: [DiffViewerArtifactItem]) {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw DiffViewerClientError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw DiffViewerClientError.signedOut
        }

        let prefix = CaptureRequestBuilder.hostPrefix(for: request.hostId)
        let encodedID = AttentionInboxRequestBuilder.encodeSegment(request.sessionId)
        let path: String
        let fileBasePath: String
        switch request.kind {
        case .session:
            path = "\(prefix)/api/sessions/\(encodedID)/artifacts"
            fileBasePath = "\(prefix)/api/sessions/\(encodedID)/artifacts/file"
        case .plannerChat:
            path = "\(prefix)/api/planner/chats/\(encodedID)/artifacts"
            fileBasePath = "\(prefix)/api/planner/chats/\(encodedID)/artifacts/file"
        }

        guard let urlReq = AttentionInboxRequestBuilder.getRequest(
            baseURLString: normalized,
            path: path,
            cookieHeader: cookieHeader
        ) else {
            throw DiffViewerClientError.notConfigured
        }

        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: urlReq, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            throw mapHeadlessError(err)
        } catch {
            throw DiffViewerClientError.networkError(error.localizedDescription)
        }

        if http.statusCode == 404 {
            return (supported: false, items: [])
        }
        try throwIfBadHTTPStatus(http.statusCode, data: data)

        switch request.kind {
        case .session:
            guard let decoded = try? JSONDecoder().decode(SessionArtifactsResponseDTO.self, from: data) else {
                return (supported: false, items: [])
            }
            let items = decoded.artifacts.map { item -> DiffViewerArtifactItem in
                let encodedName = AttentionInboxRequestBuilder.encodeQueryValue(item.name)
                let fileURL = "\(normalized)\(fileBasePath)?name=\(encodedName)"
                return DiffViewerArtifactItem(
                    name: item.name,
                    size: item.size,
                    modifiedAtMs: item.modifiedAt,
                    kind: item.kind,
                    summary: item.summary,
                    scratch: item.scratch ?? false,
                    mimeType: DiffViewerArtifactMimeMapper.inferQuickLookMimeType(for: item.name, kind: item.kind),
                    fileURLString: fileURL
                )
            }
            return (supported: decoded.supported, items: items)

        case .plannerChat:
            guard let decoded = try? JSONDecoder().decode(PlannerArtifactsResponseDTO.self, from: data) else {
                return (supported: false, items: [])
            }
            let items = decoded.artifacts.map { item -> DiffViewerArtifactItem in
                let encodedName = AttentionInboxRequestBuilder.encodeQueryValue(item.name)
                let fileURL = "\(normalized)\(fileBasePath)?name=\(encodedName)"
                let resolvedKind = item.kind ?? "other"
                let mime = item.mimeType ?? DiffViewerArtifactMimeMapper.inferQuickLookMimeType(
                    for: item.name,
                    kind: resolvedKind
                )
                return DiffViewerArtifactItem(
                    name: item.name,
                    size: item.size,
                    modifiedAtMs: item.modifiedAt ?? item.mtimeMs ?? 0,
                    kind: resolvedKind,
                    summary: nil,
                    scratch: false,
                    mimeType: mime,
                    fileURLString: fileURL
                )
            }
            return (supported: true, items: items)
        }
    }

    private func throwIfBadHTTPStatus(_ statusCode: Int, data: Data) throws {
        guard !(200...299).contains(statusCode) else { return }
        let envelope = try? JSONDecoder().decode(ServerErrorEnvelopeDTO.self, from: data)
        let message = envelope?.error?.message ?? ""
        switch statusCode {
        case 401:
            throw DiffViewerClientError.signedOut
        case 403:
            throw DiffViewerClientError.forbidden(message)
        case 404:
            throw DiffViewerClientError.notFound(message)
        case 422:
            throw DiffViewerClientError.gitUnavailable(message)
        default:
            throw DiffViewerClientError.serverError(statusCode: statusCode, message: message)
        }
    }

    private func mapHeadlessError(_ error: HeadlessClientError) -> DiffViewerClientError {
        switch error {
        case .appLocked: return .appLocked
        case .signedOut: return .signedOut
        case .notConfigured, .invalidServerURL: return .notConfigured
        case .crossOriginRedirectRefused: return .forbidden("Refused unexpected cross-origin redirect.")
        case .serverError(let code, let msg): return .serverError(statusCode: code, message: msg)
        case .networkUnavailable(let msg): return .networkError(msg)
        default: return .networkError(error.localizedDescription)
        }
    }
}
