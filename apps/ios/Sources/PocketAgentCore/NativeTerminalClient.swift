import Combine
import Foundation

// MARK: - Native PTY WebSocket Protocol Models (`packages/protocol/src/ws.ts`, PA-394)

public enum NativeTerminalProtocolConstants {
    public static let wsProtocolVersion = 21
    public static let wsCloseProtocolMismatch = 4001
    public static let wsCloseUnauthorized = 4003
    public static let wsCloseFlood = 4008
    public static let wsCloseBackpressure = 4009
    public static let minCols = TerminalGridCalculator.minCols
    public static let maxCols = TerminalGridCalculator.maxCols
    public static let minRows = TerminalGridCalculator.minRows
    public static let maxRows = TerminalGridCalculator.maxRows
    public static let maxInputChars = 128 * 1024
    /// Generous WS frame headroom matching `NativeChatProtocolConstants` (64 MiB server
    /// `OUTPUT_BUFFER_BYTES` ceiling + 8 MiB JSON/envelope overhead).
    public static let wsMaxMessageBytes = 72 * 1024 * 1024
    public static let defaultNetworkProbeTimeoutSeconds: TimeInterval = 2.5
    public static let defaultReconnectBaseDelaySeconds: TimeInterval = 0.5
    public static let defaultReconnectMaxDelaySeconds: TimeInterval = 15.0
}

public enum NativeTerminalSignal: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case sigint = "SIGINT"
    case sigterm = "SIGTERM"
    case sighup = "SIGHUP"
    case sigquit = "SIGQUIT"
    case sigkill = "SIGKILL"
}

public enum NativeTerminalConnectionState: String, Equatable, Hashable, Sendable {
    case disconnected
    case connecting
    case connected
    case reconnecting

    public var displayLabel: String {
        switch self {
        case .disconnected: return "Offline"
        case .connecting: return "Connecting"
        case .connected: return "Live"
        case .reconnecting: return "Reconnecting"
        }
    }
}

public enum NativeTerminalError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case unauthorized
    case crossOriginRedirectRefused
    case missingAdoptTarget(String)
    case protocolMismatch(String)
    case notFound(String)
    case sessionEnded(String)
    case terminated(String)
    case serverError(code: String, message: String)
    case networkError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to open terminal."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .unauthorized:
            return "Sign in required to attach to this terminal."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .missingAdoptTarget(let msg):
            return msg.isEmpty ? "That tmux session is no longer running on this host." : msg
        case .protocolMismatch(let detail):
            return detail.isEmpty
                ? "Server protocol version mismatch — use Web Terminal or update the app."
                : "Server protocol version mismatch (\(detail))."
        case .notFound(let msg):
            return msg.isEmpty ? "This terminal session no longer exists." : msg
        case .sessionEnded(let msg):
            return msg.isEmpty ? "This terminal session has ended." : msg
        case .terminated(let msg):
            return msg.isEmpty ? "This terminal session was stopped." : msg
        case .serverError(_, let msg):
            return msg.isEmpty ? "Terminal server error." : msg
        case .networkError(let msg):
            return msg.isEmpty ? "Terminal connection interrupted." : msg
        }
    }
}

/// Decoded subset of `SessionInfo` returned inside `attached` and `status` WS frames.
public struct NativeTerminalSessionInfo: Equatable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let agent: String
    public let cwd: String
    public let status: String
    public let cols: Int
    public let rows: Int
    public let epoch: String?
    public let adopted: Bool
    public let adoptTargetID: String?
    public let adoptSessionName: String?
    public let skipPermissions: Bool

    public init(
        id: String,
        title: String,
        agent: String = "shell",
        cwd: String = "",
        status: String = "running",
        cols: Int = TerminalBufferEngine.defaultCols,
        rows: Int = TerminalBufferEngine.defaultRows,
        epoch: String? = nil,
        adopted: Bool = false,
        adoptTargetID: String? = nil,
        adoptSessionName: String? = nil,
        skipPermissions: Bool = false
    ) {
        self.id = id
        self.title = title
        self.agent = agent
        self.cwd = cwd
        self.status = status
        self.cols = cols
        self.rows = rows
        self.epoch = epoch
        self.adopted = adopted
        self.adoptTargetID = adoptTargetID
        self.adoptSessionName = adoptSessionName
        self.skipPermissions = skipPermissions
    }

    public var isTerminalStatus: Bool {
        status == "exited" || status == "killed" || status == "error"
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeTerminalSessionInfo? {
        guard let id = raw["id"] as? String, !id.isEmpty else { return nil }
        let title = (raw["title"] as? String) ?? ""
        let agent = (raw["agent"] as? String) ?? "shell"
        let cwd = (raw["cwd"] as? String) ?? ""
        let status = (raw["status"] as? String) ?? "running"
        let cols = (raw["cols"] as? Int) ?? (raw["cols"] as? NSNumber)?.intValue ?? TerminalBufferEngine.defaultCols
        let rows = (raw["rows"] as? Int) ?? (raw["rows"] as? NSNumber)?.intValue ?? TerminalBufferEngine.defaultRows
        let epoch = raw["epoch"] as? String
        let adopted = (raw["adopted"] as? Bool) ?? false
        let adoptTargetID = raw["adoptTargetId"] as? String
        let adoptSessionName = raw["adoptSessionName"] as? String
        let skipPermissions = (raw["skipPermissions"] as? Bool) ?? false
        return NativeTerminalSessionInfo(
            id: id,
            title: title,
            agent: agent,
            cwd: cwd,
            status: status,
            cols: cols,
            rows: rows,
            epoch: epoch,
            adopted: adopted,
            adoptTargetID: adoptTargetID,
            adoptSessionName: adoptSessionName,
            skipPermissions: skipPermissions
        )
    }
}

/// Decoded server-to-client PTY frames from `GET [/h/<hostId>]/api/ws?v=21`.
/// Unknown future frame types decode as `.unknown` rather than throwing or crashing.
public enum NativeTerminalWSFrame: Equatable, Sendable {
    case attached(
        session: NativeTerminalSessionInfo,
        replayData: String,
        fromSeq: Int,
        toSeq: Int,
        truncated: Bool
    )
    case output(sessionID: String, seq: Int, data: String)
    case status(sessionID: String, status: String, session: NativeTerminalSessionInfo?)
    case exit(sessionID: String, exitCode: Int?, exitSignal: Int?)
    case resized(sessionID: String, cols: Int, rows: Int)
    case hint(sessionID: String, hints: [String])
    case error(code: String, message: String, sessionID: String?)
    case pong
    case unknown(type: String)

    public static func parse(text: String) -> NativeTerminalWSFrame? {
        guard let data = text.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let type = raw["type"] as? String else {
            return nil
        }

        switch type {
        case "attached":
            guard let sessionDict = raw["session"] as? [String: Any],
                  let session = NativeTerminalSessionInfo.parse(dictionary: sessionDict) else {
                return nil
            }
            let replay = raw["replay"] as? [String: Any] ?? [:]
            let replayData = (replay["data"] as? String) ?? ""
            let fromSeq = intValue(replay["fromSeq"]) ?? 0
            let toSeq = intValue(replay["toSeq"]) ?? 0
            let truncated = (replay["truncated"] as? Bool) ?? false
            return .attached(
                session: session,
                replayData: replayData,
                fromSeq: fromSeq,
                toSeq: toSeq,
                truncated: truncated
            )

        case "output":
            guard let sessionID = raw["sessionId"] as? String,
                  let seq = intValue(raw["seq"]),
                  let payload = raw["data"] as? String else {
                return nil
            }
            return .output(sessionID: sessionID, seq: seq, data: payload)

        case "status":
            guard let sessionID = raw["sessionId"] as? String,
                  let status = raw["status"] as? String else {
                return nil
            }
            let session = (raw["session"] as? [String: Any]).flatMap { NativeTerminalSessionInfo.parse(dictionary: $0) }
            return .status(sessionID: sessionID, status: status, session: session)

        case "exit":
            guard let sessionID = raw["sessionId"] as? String else { return nil }
            let exitCode = intValue(raw["exitCode"])
            let exitSignal = intValue(raw["exitSignal"])
            return .exit(sessionID: sessionID, exitCode: exitCode, exitSignal: exitSignal)

        case "resized":
            guard let sessionID = raw["sessionId"] as? String,
                  let cols = intValue(raw["cols"]),
                  let rows = intValue(raw["rows"]) else {
                return nil
            }
            return .resized(sessionID: sessionID, cols: cols, rows: rows)

        case "hint":
            guard let sessionID = raw["sessionId"] as? String else { return nil }
            let hints = (raw["hints"] as? [String]) ?? []
            return .hint(sessionID: sessionID, hints: hints)

        case "error":
            let code = (raw["code"] as? String) ?? "internal"
            let message = (raw["message"] as? String) ?? "Terminal error."
            let sessionID = raw["sessionId"] as? String
            return .error(code: code, message: message, sessionID: sessionID)

        case "pong":
            return .pong

        default:
            return .unknown(type: type)
        }
    }

    private static func intValue(_ value: Any?) -> Int? {
        if let n = value as? Int { return n }
        if let n = value as? NSNumber { return n.intValue }
        return nil
    }
}

// MARK: - Pure Request & Frame Builders (Exact `/api/ws?v=21` Wire Format)

public enum NativeTerminalRequestBuilder {
    public static func webSocketRequest(
        baseURLString: String,
        hostID: String?,
        protocolVersion: Int = NativeTerminalProtocolConstants.wsProtocolVersion,
        cookieHeader: String
    ) -> URLRequest? {
        NativeChatRequestBuilder.sessionWebSocketRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            protocolVersion: protocolVersion,
            cookieHeader: cookieHeader
        )
    }

    public static func isWebSocketSameOrigin(
        requestURL: URL,
        originGuard: OriginGuard
    ) -> Bool {
        var checkComps = URLComponents(url: requestURL, resolvingAgainstBaseURL: false)
        switch checkComps?.scheme?.lowercased() {
        case "wss": checkComps?.scheme = "https"
        case "ws": checkComps?.scheme = "http"
        default: return false
        }
        guard let httpEquivalent = checkComps?.url else { return false }
        return originGuard.isSameOriginNavigation(url: httpEquivalent)
    }

    public static func encodeAttachFrame(
        sessionID: String,
        afterSeq: Int? = nil,
        epoch: String? = nil,
        cols: Int? = nil,
        rows: Int? = nil,
        force: Bool = false
    ) -> String? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        var dict: [String: Any] = [
            "type": "attach",
            "sessionId": sessionID,
        ]
        if let afterSeq, afterSeq > 0 {
            dict["afterSeq"] = afterSeq
        }
        if let epoch, !epoch.isEmpty {
            dict["epoch"] = epoch
        }
        if let cols, let rows {
            dict["cols"] = max(NativeTerminalProtocolConstants.minCols, min(NativeTerminalProtocolConstants.maxCols, cols))
            dict["rows"] = max(NativeTerminalProtocolConstants.minRows, min(NativeTerminalProtocolConstants.maxRows, rows))
        }
        if force {
            dict["force"] = true
        }
        return encodeJSON(dict)
    }

    /// Encodes a client-to-server `input` frame (`{ type: "input", sessionId, data }`).
    public static func encodeInputFrame(
        sessionID: String,
        data: String
    ) -> String? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID),
              !data.isEmpty,
              data.count <= NativeTerminalProtocolConstants.maxInputChars else {
            return nil
        }
        return encodeJSON([
            "type": "input",
            "sessionId": sessionID,
            "data": data,
        ])
    }

    /// Splits oversized pastes safely under `LIMITS.maxInputChars` (128 Ki chars).
    public static func splitInputChunks(_ text: String, maxChunkChars: Int = 32_768) -> [String] {
        guard !text.isEmpty else { return [] }
        let limit = max(1, min(maxChunkChars, NativeTerminalProtocolConstants.maxInputChars))
        if text.count <= limit { return [text] }
        var chunks: [String] = []
        var idx = text.startIndex
        while idx < text.endIndex {
            let end = text.index(idx, offsetBy: limit, limitedBy: text.endIndex) ?? text.endIndex
            chunks.append(String(text[idx..<end]))
            idx = end
        }
        return chunks
    }

    public static func encodeResizeFrame(
        sessionID: String,
        cols: Int,
        rows: Int,
        force: Bool = false
    ) -> String? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        var dict: [String: Any] = [
            "type": "resize",
            "sessionId": sessionID,
            "cols": max(NativeTerminalProtocolConstants.minCols, min(NativeTerminalProtocolConstants.maxCols, cols)),
            "rows": max(NativeTerminalProtocolConstants.minRows, min(NativeTerminalProtocolConstants.maxRows, rows)),
        ]
        if force {
            dict["force"] = true
        }
        return encodeJSON(dict)
    }

    public static func encodeSignalFrame(
        sessionID: String,
        signal: NativeTerminalSignal
    ) -> String? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        return encodeJSON([
            "type": "signal",
            "sessionId": sessionID,
            "signal": signal.rawValue,
        ])
    }

    public static func encodeDetachFrame(sessionID: String) -> String? {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
        return encodeJSON([
            "type": "detach",
            "sessionId": sessionID,
        ])
    }

    public static func encodePingFrame() -> String? {
        encodeJSON(["type": "ping"])
    }

    private static func encodeJSON(_ object: [String: Any]) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return nil
        }
        return str
    }
}

// MARK: - Live PTY Socket Protocol & Authenticated Client

public protocol NativeTerminalSocket: AnyObject, Sendable {
    func sendInput(_ data: String) async throws
    func sendResize(cols: Int, rows: Int, force: Bool) async throws
    func sendSignal(_ signal: NativeTerminalSignal) async throws
    func sendPing() async throws
    func detachAndClose()
    func close()
}

public protocol NativeTerminalService: Sendable {
    func connectTerminalSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        initialCols: Int?,
        initialRows: Int?,
        forceResize: Bool,
        onFrame: @escaping @Sendable (NativeTerminalWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeTerminalError?) -> Void
    ) async throws -> NativeTerminalSocket

    func stopSession(
        profile: ServerProfile,
        hostID: String?,
        sessionID: String
    ) async throws

    func reattachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetID: String
    ) async throws -> NativeTerminalSessionInfo

    func recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        sessionName: String,
        cwd: String
    ) async throws -> NativeTerminalSessionInfo
}

/// Origin-scoped, cookie-authenticated native PTY WebSocket client speaking directly
/// to `[/h/<hostId>]/api/ws?v=21` with `OriginGuard` + `SameOriginRedirectDelegate`
/// (including mTLS client-certificate challenges via `MTLSChallengeHandler`).
public final class NativeTerminalClient: NativeTerminalService, @unchecked Sendable {
    public typealias TerminalWebSocketTaskFactory = @Sendable (URLSession, URLRequest) -> URLSessionWebSocketTask

    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider
    public let webSocketMaxMessageBytes: Int
    private let webSocketTaskFactory: TerminalWebSocketTaskFactory?
    private let onWebSocketTaskCreated: (@Sendable (URLSessionWebSocketTask) -> Void)?

    public init(
        transport: HeadlessHTTPTransport = NativeChatClient.defaultStreamingTransport(),
        cookieProvider: SessionCookieProvider,
        webSocketMaxMessageBytes: Int = NativeTerminalProtocolConstants.wsMaxMessageBytes,
        webSocketTaskFactory: TerminalWebSocketTaskFactory? = nil,
        onWebSocketTaskCreated: (@Sendable (URLSessionWebSocketTask) -> Void)? = nil
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.webSocketMaxMessageBytes = max(webSocketMaxMessageBytes, NativeTerminalProtocolConstants.wsMaxMessageBytes)
        self.webSocketTaskFactory = webSocketTaskFactory
        self.onWebSocketTaskCreated = onWebSocketTaskCreated
    }

    public func connectTerminalSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        initialCols: Int?,
        initialRows: Int?,
        forceResize: Bool,
        onFrame: @escaping @Sendable (NativeTerminalWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeTerminalError?) -> Void
    ) async throws -> NativeTerminalSocket {
        guard NativeChromeValidator.isValidOpaqueID(sessionID) else {
            throw NativeTerminalError.notFound("Invalid terminal session identifier.")
        }
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeTerminalError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw NativeTerminalError.unauthorized
        }
        guard let wsReq = NativeTerminalRequestBuilder.webSocketRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ),
              let wsURL = wsReq.url else {
            throw NativeTerminalError.notConfigured
        }
        guard NativeTerminalRequestBuilder.isWebSocketSameOrigin(
            requestURL: wsURL,
            originGuard: originGuard
        ) else {
            throw NativeTerminalError.crossOriginRedirectRefused
        }

        let socket = URLSessionNativeTerminalSocket(
            request: wsReq,
            sessionID: sessionID,
            originGuard: originGuard,
            afterSeq: afterSeq,
            epoch: epoch,
            initialCols: initialCols,
            initialRows: initialRows,
            forceResize: forceResize,
            maxMessageBytes: webSocketMaxMessageBytes,
            taskFactory: webSocketTaskFactory,
            onTaskCreated: onWebSocketTaskCreated,
            onFrame: onFrame,
            onClosed: onClosed
        )
        socket.start()
        return socket
    }

    public func stopSession(
        profile: ServerProfile,
        hostID: String?,
        sessionID: String
    ) async throws {
        guard NativeChromeValidator.isValidOpaqueID(sessionID),
              let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeTerminalError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw NativeTerminalError.unauthorized
        }
        guard let req = NativeFleetRequestBuilder.stopSessionRequest(
            baseURLString: normalized,
            hostID: hostID,
            sessionID: sessionID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeTerminalError.notConfigured
        }
        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: req, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            switch err {
            case .appLocked: throw NativeTerminalError.appLocked
            case .signedOut: throw NativeTerminalError.unauthorized
            case .crossOriginRedirectRefused: throw NativeTerminalError.crossOriginRedirectRefused
            case .notConfigured, .invalidServerURL: throw NativeTerminalError.notConfigured
            default: throw NativeTerminalError.networkError(err.localizedDescription)
            }
        } catch {
            throw NativeTerminalError.networkError(error.localizedDescription)
        }
        if http.statusCode == 401 {
            throw NativeTerminalError.unauthorized
        }
        guard (200...299).contains(http.statusCode) || http.statusCode == 404 else {
            let msg = String(data: data, encoding: .utf8) ?? "HTTP \(http.statusCode)"
            throw NativeTerminalError.serverError(code: "http_\(http.statusCode)", message: msg)
        }
    }

    public func reattachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetID: String
    ) async throws -> NativeTerminalSessionInfo {
        let fleetClient = NativeFleetClient(transport: transport, cookieProvider: cookieProvider)
        do {
            let created = try await fleetClient.reattachAdoptedSession(
                profile: profile,
                hostID: hostID,
                agent: agent,
                cwd: cwd,
                cols: cols,
                rows: rows,
                adoptTargetID: adoptTargetID
            )
            return NativeTerminalSessionInfo(
                id: created.id,
                title: created.title,
                agent: created.agent,
                cwd: created.cwd,
                status: created.status,
                cols: created.cols,
                rows: created.rows,
                adopted: created.adopted,
                adoptTargetID: created.adoptTargetID,
                adoptSessionName: created.adoptSessionName,
                skipPermissions: created.skipPermissionsEnabled
            )
        } catch let err as NativeFleetError {
            throw Self.mapFleetError(err)
        }
    }

    public func recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        sessionName: String,
        cwd: String
    ) async throws -> NativeTerminalSessionInfo {
        let fleetClient = NativeFleetClient(transport: transport, cookieProvider: cookieProvider)
        do {
            let created = try await fleetClient.recreateAndAttachAdoptedSession(
                profile: profile,
                hostID: hostID,
                sessionName: sessionName,
                cwd: cwd
            )
            return NativeTerminalSessionInfo(
                id: created.id,
                title: created.title,
                agent: created.agent,
                cwd: created.cwd,
                status: created.status,
                cols: created.cols,
                rows: created.rows,
                adopted: created.adopted,
                adoptTargetID: created.adoptTargetID,
                adoptSessionName: created.adoptSessionName,
                skipPermissions: created.skipPermissionsEnabled
            )
        } catch let err as NativeFleetError {
            throw Self.mapFleetError(err)
        }
    }

    private static func mapFleetError(_ err: NativeFleetError) -> NativeTerminalError {
        switch err {
        case .appLocked: return .appLocked
        case .notConfigured: return .notConfigured
        case .unauthorized: return .unauthorized
        case .crossOriginRedirectRefused: return .crossOriginRedirectRefused
        case .missingAdoptTarget(let msg): return .missingAdoptTarget(msg)
        case .serverError(let status, let msg): return .serverError(code: "http_\(status)", message: msg)
        case .networkError(let msg): return .networkError(msg)
        case .decodingError(let msg): return .networkError(msg)
        }
    }
}

/// Long-lived `URLSessionWebSocketTask` bound to one PTY session with same-origin redirect,
/// mTLS enforcement via `SameOriginRedirectDelegate`, and a single serial FIFO outbound
/// send queue so `attach`, chunked `input`, `resize`, `signal`, `ping`, and `detach` frames
/// can never arrive out of order or interleave.
private final class URLSessionNativeTerminalSocket: NativeTerminalSocket, @unchecked Sendable {
    private enum PendingOutbound: Sendable {
        case frames([String], CheckedContinuation<Void, Error>?)
        case detachAndClose(String?)
    }

    private let lock = NSLock()
    private let session: URLSession
    private let task: URLSessionWebSocketTask
    private let sessionID: String
    private let afterSeq: Int?
    private let epoch: String?
    private let initialCols: Int?
    private let initialRows: Int?
    private let forceResize: Bool
    private let onFrame: @Sendable (NativeTerminalWSFrame) -> Void
    private let onClosed: @Sendable (NativeTerminalError?) -> Void
    private let outboundStream: AsyncStream<PendingOutbound>
    private let outboundContinuation: AsyncStream<PendingOutbound>.Continuation
    private var isClosed = false
    private var receiveTask: Task<Void, Never>?
    private var sendTask: Task<Void, Never>?

    init(
        request: URLRequest,
        sessionID: String,
        originGuard: OriginGuard,
        afterSeq: Int?,
        epoch: String?,
        initialCols: Int?,
        initialRows: Int?,
        forceResize: Bool,
        maxMessageBytes: Int,
        taskFactory: NativeTerminalClient.TerminalWebSocketTaskFactory?,
        onTaskCreated: (@Sendable (URLSessionWebSocketTask) -> Void)?,
        onFrame: @escaping @Sendable (NativeTerminalWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeTerminalError?) -> Void
    ) {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
        self.session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
        let resolvedMax = max(maxMessageBytes, NativeTerminalProtocolConstants.wsMaxMessageBytes)
        let wsTask = taskFactory?(self.session, request)
            ?? NativeChatClient.makeConfiguredWebSocketTask(
                session: self.session,
                request: request,
                maximumMessageSize: resolvedMax
            )
        if wsTask.maximumMessageSize < resolvedMax {
            wsTask.maximumMessageSize = resolvedMax
        }
        self.task = wsTask
        onTaskCreated?(wsTask)
        self.sessionID = sessionID
        self.afterSeq = afterSeq
        self.epoch = epoch
        self.initialCols = initialCols
        self.initialRows = initialRows
        self.forceResize = forceResize
        self.onFrame = onFrame
        self.onClosed = onClosed
        let (stream, continuation) = AsyncStream.makeStream(of: PendingOutbound.self)
        self.outboundStream = stream
        self.outboundContinuation = continuation
    }

    func start() {
        task.resume()
        if let attachFrame = NativeTerminalRequestBuilder.encodeAttachFrame(
            sessionID: sessionID,
            afterSeq: afterSeq,
            epoch: epoch,
            cols: initialCols,
            rows: initialRows,
            force: forceResize
        ) {
            lock.withLock {
                if !isClosed {
                    _ = outboundContinuation.yield(.frames([attachFrame], nil))
                }
            }
        }
        sendTask = Task { [weak self] in
            guard let self else { return }
            await self.sendLoop()
        }
        receiveTask = Task { [weak self] in
            guard let self else { return }
            await self.receiveLoop()
        }
    }

    func sendInput(_ data: String) async throws {
        let frames = NativeTerminalRequestBuilder.splitInputChunks(data).compactMap { chunk in
            NativeTerminalRequestBuilder.encodeInputFrame(sessionID: sessionID, data: chunk)
        }
        guard !frames.isEmpty else { return }
        try await enqueueFrames(frames)
    }

    func sendResize(cols: Int, rows: Int, force: Bool) async throws {
        guard let frame = NativeTerminalRequestBuilder.encodeResizeFrame(
            sessionID: sessionID,
            cols: cols,
            rows: rows,
            force: force
        ) else {
            return
        }
        try await enqueueFrames([frame])
    }

    func sendSignal(_ signal: NativeTerminalSignal) async throws {
        guard let frame = NativeTerminalRequestBuilder.encodeSignalFrame(
            sessionID: sessionID,
            signal: signal
        ) else {
            return
        }
        try await enqueueFrames([frame])
    }

    func sendPing() async throws {
        guard let frame = NativeTerminalRequestBuilder.encodePingFrame() else { return }
        try await enqueueFrames([frame])
    }

    func detachAndClose() {
        let detachFrame = NativeTerminalRequestBuilder.encodeDetachFrame(sessionID: sessionID)
        let shouldClose: Bool = lock.withLock {
            if isClosed { return false }
            isClosed = true
            _ = outboundContinuation.yield(.detachAndClose(detachFrame))
            outboundContinuation.finish()
            return true
        }
        guard shouldClose else { return }
        receiveTask?.cancel()
        receiveTask = nil
    }

    func close() {
        let shouldClose: Bool = lock.withLock {
            if isClosed { return false }
            isClosed = true
            outboundContinuation.finish()
            return true
        }
        guard shouldClose else { return }
        receiveTask?.cancel()
        receiveTask = nil
        task.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }

    private func enqueueFrames(_ frames: [String]) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let enqueued: Bool = lock.withLock {
                if isClosed { return false }
                if case .enqueued = outboundContinuation.yield(.frames(frames, continuation)) {
                    return true
                }
                return false
            }
            if !enqueued {
                continuation.resume(throwing: CancellationError())
            }
        }
    }

    private func sendLoop() async {
        for await item in outboundStream {
            switch item {
            case .frames(let frames, let done):
                let closedNow = lock.withLock { isClosed }
                if closedNow {
                    done?.resume(throwing: CancellationError())
                    continue
                }
                do {
                    for frame in frames {
                        if lock.withLock({ isClosed }) {
                            throw CancellationError()
                        }
                        try await task.send(.string(frame))
                    }
                    done?.resume()
                } catch {
                    done?.resume(throwing: error)
                }
            case .detachAndClose(let detachFrame):
                if let detachFrame {
                    try? await task.send(.string(detachFrame))
                }
                task.cancel(with: .normalClosure, reason: nil)
                session.invalidateAndCancel()
            }
        }
    }

    private func receiveLoop() async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                switch message {
                case .string(let text):
                    if let frame = NativeTerminalWSFrame.parse(text: text) {
                        onFrame(frame)
                    }
                case .data(let data):
                    if let text = String(data: data, encoding: .utf8),
                       let frame = NativeTerminalWSFrame.parse(text: text) {
                        onFrame(frame)
                    }
                @unknown default:
                    break
                }
            } catch {
                let closedByClient: Bool = {
                    lock.lock()
                    defer { lock.unlock() }
                    return isClosed
                }()
                if closedByClient || Task.isCancelled {
                    return
                }
                let closeCode = task.closeCode.rawValue
                let mappedError: NativeTerminalError?
                if closeCode == NativeTerminalProtocolConstants.wsCloseUnauthorized {
                    mappedError = .unauthorized
                } else if closeCode == NativeTerminalProtocolConstants.wsCloseProtocolMismatch {
                    let reason = task.closeReason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                    mappedError = .protocolMismatch(reason)
                } else {
                    mappedError = .networkError(error.localizedDescription)
                }
                close()
                onClosed(mappedError)
                return
            }
        }
    }
}

// MARK: - Frozen Selection Mode Snapshot (Strictly In-Memory)

/// Immutable memory-only snapshot frozen when the user enters Native Touch Selection Mode.
/// Cleared immediately on exit selection, dismiss, App Lock, logout, or server switch.
public struct NativeTerminalSelectionSnapshot: Equatable, Sendable {
    public let lines: [TerminalLine]
    public let plainText: String
    public let detectedTokens: [TerminalSelectableToken]

    public init(lines: [TerminalLine], plainText: String, detectedTokens: [TerminalSelectableToken]) {
        self.lines = lines
        self.plainText = plainText
        self.detectedTokens = detectedTokens
    }
}

// MARK: - Font Size Preference (Numeric Pt Only, Zero Content Persisted)

public final class NativeTerminalFontPreferenceStore: @unchecked Sendable {
    public static let preferenceKey = "com.shifamily.pocketagent.nativeTerminalFontSizePt.v1"
    public static let defaultPhoneFontSizePt = 13
    public static let defaultPadFontSizePt = 14

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    public func loadFontSize(isPad: Bool) -> Int {
        let stored = defaults.integer(forKey: Self.preferenceKey)
        if stored == 0 {
            return isPad ? Self.defaultPadFontSizePt : Self.defaultPhoneFontSizePt
        }
        return TerminalPinchQuantizer.clampFontSize(stored)
    }

    public func saveFontSize(_ pt: Int) {
        defaults.set(TerminalPinchQuantizer.clampFontSize(pt), forKey: Self.preferenceKey)
    }
}

// MARK: - Native PTY Terminal Store (Strictly Memory-Only, App-Lock Gated)

/// Observable state coordinator binding `NativeTerminalService` (WS `/api/ws?v=21`)
/// to `TerminalBufferEngine` (VT100/xterm-256/truecolor, 5,000-line ring scrollback).
///
/// Privacy & Security invariants:
/// - Strictly memory-only: terminal grid, alternate screen, 5,000-line scrollback,
///   frozen selection snapshots, and OSC 52 payloads are NEVER persisted to disk,
///   `UserDefaults`, App Group, or logs.
/// - Immediate wipe: `disconnectAndWipe()` clears every buffer immediately on dismiss,
///   App Lock (`setLocked(true)`), logout (`setAuthenticated(false)`), server switch,
///   or server delete, with monotonic `stateGeneration` discarding stale callbacks.
/// - Network recovery: `handleNetworkPathChanged(isOnline:profile:)` probes live sockets
///   with `{ type: "ping" }` (2.5 s timeout) and immediately reconnects with `afterSeq`
///   and `epoch` replay.
@MainActor
public final class NativeTerminalStore: ObservableObject {
    public let engine: TerminalBufferEngine

    @Published public private(set) var activeSessionID: String?
    @Published public private(set) var activeHostID: String?
    @Published public private(set) var activeProfileID: UUID?
    @Published public private(set) var title: String = "Terminal"
    @Published public private(set) var agentDisplayName: String = "Shell"
    @Published public private(set) var cwd: String = ""
    @Published public private(set) var connectionState: NativeTerminalConnectionState = .disconnected
    @Published public private(set) var sessionStatus: String = "starting"
    @Published public private(set) var exitCode: Int?
    @Published public private(set) var exitSignal: Int?
    @Published public private(set) var adopted: Bool = false
    @Published public private(set) var adoptTargetID: String?
    @Published public private(set) var adoptSessionName: String?
    @Published public private(set) var takeOverAdoptedSize: Bool = false
    @Published public private(set) var skipPermissionsEnabled: Bool = false
    @Published public private(set) var cols: Int
    @Published public private(set) var rows: Int
    @Published public private(set) var lastSeq: Int = 0
    @Published public private(set) var epoch: String?
    @Published public private(set) var truncationNotice: String?
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var fatalMessage: String?
    @Published public private(set) var isStopping: Bool = false
    @Published public private(set) var isReattaching: Bool = false
    @Published public private(set) var recreatePrompt: AdoptedTmuxRecreatePrompt?
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var bufferRevision: UInt64 = 0
    @Published public private(set) var scrollbackEvictedLines: Int = 0
    @Published public private(set) var isSelectionModeActive: Bool = false
    @Published public private(set) var frozenSelectionSnapshot: NativeTerminalSelectionSnapshot?

    /// Fires when an OSC 52 clipboard write is decoded while unlocked (never logged).
    public var onOSC52ClipboardWrite: (@MainActor (String) -> Void)?
    /// Fires when the server returns 401 / WS 4003 Unauthorized so the shell triggers login.
    public var onUnauthorized: (@MainActor () -> Void)?

    private enum OutboundOp: Sendable {
        case input(String)
        case resize(cols: Int, rows: Int, force: Bool)
        case signal(NativeTerminalSignal)
        case ping(generation: UInt64)
    }

    private let service: NativeTerminalService
    private let probeTimeoutSeconds: TimeInterval
    private let reconnectBaseDelaySeconds: TimeInterval
    private let reconnectMaxDelaySeconds: TimeInterval

    private var socket: NativeTerminalSocket?
    private var outboundContinuation: AsyncStream<OutboundOp>.Continuation?
    private var outboundDrainTask: Task<Void, Never>?
    private var activeProfile: ServerProfile?
    private var stateGeneration: UInt64 = 0
    private var reconnectAttempt: Int = 0
    private var reconnectTask: Task<Void, Never>?
    private var networkProbeTask: Task<Void, Never>?
    private var hasAttachedOnce = false
    private var knowsAdopted = false
    private var viewportGridSize: TerminalGridSize
    private var isNetworkOnline: Bool = true
    private var networkOnlineProvider: (() -> Bool)?

    public init(
        service: NativeTerminalService,
        maxScrollbackLines: Int = TerminalScrollbackBuffer.defaultMaxLines,
        initialCols: Int = TerminalBufferEngine.defaultCols,
        initialRows: Int = TerminalBufferEngine.defaultRows,
        probeTimeoutSeconds: TimeInterval = NativeTerminalProtocolConstants.defaultNetworkProbeTimeoutSeconds,
        reconnectBaseDelaySeconds: TimeInterval = NativeTerminalProtocolConstants.defaultReconnectBaseDelaySeconds,
        reconnectMaxDelaySeconds: TimeInterval = NativeTerminalProtocolConstants.defaultReconnectMaxDelaySeconds
    ) {
        self.service = service
        self.engine = TerminalBufferEngine(
            cols: initialCols,
            rows: initialRows,
            maxScrollbackLines: maxScrollbackLines
        )
        self.cols = self.engine.cols
        self.rows = self.engine.rows
        self.viewportGridSize = TerminalGridSize(cols: self.engine.cols, rows: self.engine.rows)
        self.probeTimeoutSeconds = max(0.05, probeTimeoutSeconds)
        self.reconnectBaseDelaySeconds = max(0.05, reconnectBaseDelaySeconds)
        self.reconnectMaxDelaySeconds = max(self.reconnectBaseDelaySeconds, reconnectMaxDelaySeconds)
    }

    public var isSessionAlive: Bool {
        sessionStatus != "exited" && sessionStatus != "killed" && sessionStatus != "error"
    }

    public var canSendInput: Bool {
        !isLocked
            && AppLockPolicy.allowsNativeTerminalInput(isLocked: isLocked)
            && connectionState == .connected
            && isSessionAlive
            && socket != nil
    }

    public func configureNetworkOnlineProvider(_ provider: @escaping () -> Bool) {
        networkOnlineProvider = provider
        isNetworkOnline = provider()
    }

    // MARK: - Attach / Disconnect / Immediate Memory Wipe

    public func attach(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        title: String,
        agentDisplayName: String = "Shell",
        cwd: String? = nil,
        isLive: Bool = true,
        adopted: Bool = false,
        adoptTargetID: String? = nil,
        adoptSessionName: String? = nil,
        skipPermissionsEnabled: Bool = false
    ) {
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalPresentation(isLocked: isLocked),
              AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: isLocked) else {
            disconnectAndWipe()
            return
        }

        let isSameSession = (activeProfileID == profile.id && activeSessionID == sessionID && activeHostID == hostID)
        if isSameSession && socket != nil && (connectionState == .connected || connectionState == .connecting) {
            return
        }

        // Switching sessions wipes the previous buffer immediately so nothing leaks across sessions.
        if !isSameSession {
            disconnectAndWipe()
        }

        activeProfile = profile
        activeProfileID = profile.id
        activeSessionID = sessionID
        activeHostID = hostID
        self.title = title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? agentDisplayName : title
        self.agentDisplayName = agentDisplayName
        self.cwd = cwd ?? ""
        self.sessionStatus = isLive ? "running" : "exited"
        self.adopted = adopted
        if let adoptTargetID, !adoptTargetID.isEmpty {
            self.adoptTargetID = adoptTargetID
        } else if !isSameSession {
            self.adoptTargetID = nil
        }
        if let adoptSessionName, !adoptSessionName.isEmpty {
            self.adoptSessionName = adoptSessionName
        } else if !isSameSession {
            self.adoptSessionName = nil
        }
        self.takeOverAdoptedSize = false
        self.skipPermissionsEnabled = skipPermissionsEnabled
        self.errorMessage = nil
        self.fatalMessage = nil
        self.recreatePrompt = nil
        self.exitCode = nil
        self.exitSignal = nil
        self.hasAttachedOnce = false
        self.knowsAdopted = false
        self.reconnectAttempt = 0
        self.isNetworkOnline = networkOnlineProvider?() ?? true

        openSocket(isReconnect: false)
    }

    /// Immediately tears down the WebSocket, cancels all timers, and wipes every
    /// cell, alternate grid, 5,000-line scrollback buffer, and selection snapshot from RAM.
    public func disconnectAndWipe() {
        stateGeneration &+= 1
        reconnectTask?.cancel()
        reconnectTask = nil
        networkProbeTask?.cancel()
        networkProbeTask = nil
        stopOutboundQueue()

        let oldSocket = socket
        socket = nil
        oldSocket?.detachAndClose()

        engine.wipe()
        frozenSelectionSnapshot = nil
        isSelectionModeActive = false

        activeProfile = nil
        activeProfileID = nil
        activeSessionID = nil
        activeHostID = nil
        title = "Terminal"
        agentDisplayName = "Shell"
        cwd = ""
        connectionState = .disconnected
        sessionStatus = "starting"
        exitCode = nil
        exitSignal = nil
        adopted = false
        adoptTargetID = nil
        adoptSessionName = nil
        takeOverAdoptedSize = false
        skipPermissionsEnabled = false
        lastSeq = 0
        epoch = nil
        truncationNotice = nil
        errorMessage = nil
        fatalMessage = nil
        isStopping = false
        isReattaching = false
        recreatePrompt = nil
        hasAttachedOnce = false
        knowsAdopted = false
        reconnectAttempt = 0
        scrollbackEvictedLines = 0
        bufferRevision = engine.revision
    }

    /// Disconnects and wipes ONLY when the store is still attached to the specified
    /// `(profileID, sessionID, hostID)`. Used by `NativeTerminalView.onDisappear` so
    /// switching directly from Terminal A to Terminal B (where SwiftUI may fire
    /// `B.onAppear` before `A.onDisappear`) never wipes the newly attached session B.
    /// App Lock, logout, server switch, and server delete always call `disconnectAndWipe()`
    /// unconditionally.
    public func disconnectAndWipeIfMatching(
        profileID: UUID,
        sessionID: String,
        hostID: String?
    ) {
        guard activeProfileID == profileID,
              activeSessionID == sessionID,
              activeHostID == hostID else {
            return
        }
        disconnectAndWipe()
    }

    /// Clears scrollback and visible rows (`Cmd+K`) without resetting terminal modes
    /// (alternate screen, bracketed paste, application cursor/keypad, scroll regions).
    public func clearScrollbackAndVisibleScreen() {
        guard !isLocked else { return }
        engine.clearScrollbackAndVisibleScreen()
        syncEnginePublishedMetrics()
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            disconnectAndWipe()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            disconnectAndWipe()
        }
    }

    public func handleServerSwitched() {
        disconnectAndWipe()
    }

    public func handleServerDeleted() {
        disconnectAndWipe()
    }

    // MARK: - User Input, Resize, Signal & Stop

    @discardableResult
    public func sendInput(_ data: String) -> Bool {
        guard canSendInput, !data.isEmpty, outboundContinuation != nil else { return false }
        enqueueOrderedInput(data)
        return true
    }

    private func enqueueOrderedInput(_ data: String) {
        guard let continuation = outboundContinuation else { return }
        for chunk in NativeTerminalRequestBuilder.splitInputChunks(data) {
            continuation.yield(.input(chunk))
        }
    }

    private func startOutboundQueue(for activeSocket: NativeTerminalSocket) {
        stopOutboundQueue()
        let (stream, continuation) = AsyncStream.makeStream(of: OutboundOp.self)
        outboundContinuation = continuation
        outboundDrainTask = Task { [weak self] in
            for await op in stream {
                if Task.isCancelled { break }
                switch op {
                case .input(let chunk):
                    try? await activeSocket.sendInput(chunk)
                case .resize(let cols, let rows, let force):
                    try? await activeSocket.sendResize(cols: cols, rows: rows, force: force)
                case .signal(let signal):
                    try? await activeSocket.sendSignal(signal)
                case .ping(let gen):
                    do {
                        try await activeSocket.sendPing()
                    } catch {
                        await MainActor.run { [weak self] in
                            guard let self, self.stateGeneration == gen else { return }
                            self.teardownStaleSocketAndReconnect()
                        }
                    }
                }
            }
        }
    }

    private func stopOutboundQueue() {
        outboundContinuation?.finish()
        outboundContinuation = nil
        outboundDrainTask?.cancel()
        outboundDrainTask = nil
    }

    @discardableResult
    public func sendPaste(_ rawText: String) -> Bool {
        guard canSendInput, !rawText.isEmpty else { return false }
        let formatted = TerminalKeyEncoder.formatPasteText(
            rawText,
            bracketedPasteEnabled: engine.bracketedPasteMode
        )
        return sendInput(formatted)
    }

    /// Inserts a sanitized single-line diff/code reference via bracketed paste
    /// without CR/LF so it NEVER executes or auto-submits.
    @discardableResult
    public func insertSanitizedPromptReference(_ rawText: String) -> Bool {
        guard canSendInput,
              let safe = TerminalKeyEncoder.formatNonExecutingPromptReference(
                  rawText,
                  bracketedPasteEnabled: engine.bracketedPasteMode
              ) else {
            return false
        }
        return sendInput(safe)
    }

    public func sendSignal(_ signal: NativeTerminalSignal) {
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalInput(isLocked: isLocked),
              let continuation = outboundContinuation else { return }
        continuation.yield(.signal(signal))
    }

    /// Updates the local viewport grid size (`cols x rows`) and negotiates `resize`
    /// with the server (skipping resize on mirrored adopted panes unless opted in).
    public func updateViewportGridSize(_ size: TerminalGridSize) {
        viewportGridSize = size
        guard !isLocked else { return }
        // Wait until `attached` confirms whether the pane is adopted before pushing
        // a viewport resize (avoids resizing someone else's shared tmux window).
        guard knowsAdopted else {
            if !adopted {
                applyLocalGridSize(size)
            }
            return
        }
        if adopted && !takeOverAdoptedSize {
            return
        }
        let changed = (engine.cols != size.cols || engine.rows != size.rows)
        applyLocalGridSize(size)
        if changed, let continuation = outboundContinuation, connectionState == .connected {
            let force = adopted && takeOverAdoptedSize
            continuation.yield(.resize(cols: size.cols, rows: size.rows, force: force))
        }
    }

    /// Explicit opt-in for an adopted tmux pane: "Fit to this screen anyway".
    public func enableAdoptedSizeTakeOver() {
        guard !isLocked, adopted else { return }
        takeOverAdoptedSize = true
        applyLocalGridSize(viewportGridSize)
        if let continuation = outboundContinuation, connectionState == .connected {
            let target = viewportGridSize
            continuation.yield(.resize(cols: target.cols, rows: target.rows, force: true))
        }
    }

    public func stopActiveSession() async -> Bool {
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: isLocked),
              let profile = activeProfile,
              let sessionID = activeSessionID,
              !isStopping else {
            return false
        }
        let gen = stateGeneration
        isStopping = true
        defer {
            if stateGeneration == gen {
                isStopping = false
            }
        }
        do {
            try await service.stopSession(profile: profile, hostID: activeHostID, sessionID: sessionID)
            guard stateGeneration == gen else { return false }
            sessionStatus = "killed"
            return true
        } catch let err as NativeTerminalError where err == .unauthorized {
            guard stateGeneration == gen else { return false }
            disconnectAndWipe()
            onUnauthorized?()
            return false
        } catch {
            guard stateGeneration == gen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func dismissRecreatePrompt() {
        recreatePrompt = nil
    }

    /// Re-attaches to the adopted tmux pane behind the current detached/killed session,
    /// switching this store seamlessly to the returned session ID on success.
    /// If the tmux session no longer exists, populates `recreatePrompt` so the UI can
    /// prompt the user to recreate and attach.
    @discardableResult
    public func reattachAdoptedSession() async -> NativeTerminalSessionInfo? {
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: isLocked),
              let profile = activeProfile,
              let targetID = adoptTargetID,
              !targetID.isEmpty,
              !isReattaching else {
            return nil
        }
        let gen = stateGeneration
        let targetHost = activeHostID
        let targetCwd = cwd
        let targetTitle = title
        let targetSessionName = adoptSessionName
        let targetCols = cols
        let targetRows = rows
        isReattaching = true
        errorMessage = nil
        defer {
            if stateGeneration == gen {
                isReattaching = false
            }
        }
        do {
            let created = try await service.reattachAdoptedSession(
                profile: profile,
                hostID: targetHost,
                agent: "shell",
                cwd: targetCwd,
                cols: targetCols,
                rows: targetRows,
                adoptTargetID: targetID
            )
            guard !isLocked, stateGeneration == gen else { return nil }
            isReattaching = false
            recreatePrompt = nil
            attach(
                profile: profile,
                sessionID: created.id,
                hostID: targetHost,
                title: created.title.isEmpty ? targetTitle : created.title,
                agentDisplayName: agentDisplayName,
                cwd: created.cwd.isEmpty ? targetCwd : created.cwd,
                isLive: !created.isTerminalStatus,
                adopted: created.adopted,
                adoptTargetID: created.adoptTargetID ?? targetID,
                adoptSessionName: created.adoptSessionName ?? targetSessionName,
                skipPermissionsEnabled: created.skipPermissions
            )
            return created
        } catch let err as NativeTerminalError {
            guard !isLocked, stateGeneration == gen else { return nil }
            switch err {
            case .unauthorized:
                disconnectAndWipe()
                onUnauthorized?()
            case .missingAdoptTarget:
                let name = AdoptedTmuxSessionHelper.extractSessionName(
                    adoptSessionName: targetSessionName,
                    title: targetTitle
                )
                recreatePrompt = AdoptedTmuxRecreatePrompt(sessionName: name, cwd: targetCwd)
            default:
                errorMessage = err.localizedDescription
            }
            return nil
        } catch {
            guard !isLocked, stateGeneration == gen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    /// Recreates a vanished adopted tmux session and attaches to it immediately.
    @discardableResult
    public func recreateAndAttachAdoptedSession() async -> NativeTerminalSessionInfo? {
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: isLocked),
              let profile = activeProfile,
              let prompt = recreatePrompt,
              !isReattaching else {
            return nil
        }
        let gen = stateGeneration
        let targetHost = activeHostID
        let targetID = adoptTargetID
        let targetTitle = title
        isReattaching = true
        errorMessage = nil
        defer {
            if stateGeneration == gen {
                isReattaching = false
            }
        }
        do {
            let created = try await service.recreateAndAttachAdoptedSession(
                profile: profile,
                hostID: targetHost,
                sessionName: prompt.sessionName,
                cwd: prompt.cwd
            )
            guard !isLocked, stateGeneration == gen else { return nil }
            isReattaching = false
            recreatePrompt = nil
            attach(
                profile: profile,
                sessionID: created.id,
                hostID: targetHost,
                title: created.title.isEmpty ? targetTitle : created.title,
                agentDisplayName: agentDisplayName,
                cwd: created.cwd.isEmpty ? prompt.cwd : created.cwd,
                isLive: !created.isTerminalStatus,
                adopted: created.adopted,
                adoptTargetID: created.adoptTargetID ?? targetID,
                adoptSessionName: created.adoptSessionName ?? prompt.sessionName,
                skipPermissionsEnabled: created.skipPermissions
            )
            return created
        } catch let err as NativeTerminalError where err == .unauthorized {
            guard !isLocked, stateGeneration == gen else { return nil }
            disconnectAndWipe()
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == gen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    // MARK: - Native Touch Selection Mode (Freeze Scrollback)

    public func enterSelectionMode() {
        guard !isLocked, AppLockPolicy.allowsNativeTerminalPresentation(isLocked: isLocked) else { return }
        let total = engine.totalLineCount
        let maxSnapshotLines = min(total, 1_500)
        let startRow = max(0, total - maxSnapshotLines)
        var snapshotLines: [TerminalLine] = []
        snapshotLines.reserveCapacity(maxSnapshotLines)
        for r in startRow..<total {
            if let line = engine.line(atAbsoluteRow: r) {
                snapshotLines.append(line)
            }
        }
        let plain = engine.extractPlainText(fromAbsoluteRow: startRow, toAbsoluteRow: max(0, total - 1))
        let tokens = TerminalSelectableTokenDetector.detect(in: plain)
        frozenSelectionSnapshot = NativeTerminalSelectionSnapshot(
            lines: snapshotLines,
            plainText: plain,
            detectedTokens: tokens
        )
        isSelectionModeActive = true
    }

    public func exitSelectionMode() {
        isSelectionModeActive = false
        frozenSelectionSnapshot = nil
    }

    // MARK: - NetworkPathObserver Instant Recovery (`afterSeq` + `ping`/`pong` Probe)

    public func recordNetworkReachability(isOnline: Bool) {
        isNetworkOnline = isOnline
    }

    /// Called on `NetworkPathObserver` recovery or Wi-Fi <-> cellular <-> VPN interface switch.
    /// Immediately cancels backoff, replaces wedged connecting sockets, and probes live sockets
    /// with `{ type: "ping" }` (reconnecting with `afterSeq` replay if no frame/pong arrives).
    public func handleNetworkPathChanged(isOnline: Bool, profile: ServerProfile?) {
        isNetworkOnline = isOnline
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: isLocked),
              activeSessionID != nil,
              fatalMessage == nil else {
            return
        }
        if let profile {
            activeProfile = profile
        }
        guard isOnline else {
            networkProbeTask?.cancel()
            networkProbeTask = nil
            return
        }

        reconnectAttempt = 0
        if reconnectTask != nil {
            reconnectTask?.cancel()
            reconnectTask = nil
            openSocket(isReconnect: true)
            return
        }

        guard socket != nil else {
            openSocket(isReconnect: hasAttachedOnce)
            return
        }

        if connectionState == .connecting || connectionState == .reconnecting {
            teardownStaleSocketAndReconnect()
            return
        }

        if connectionState == .connected {
            networkProbeTask?.cancel()
            let gen = stateGeneration
            let timeoutNs = UInt64(probeTimeoutSeconds * 1_000_000_000)
            outboundContinuation?.yield(.ping(generation: gen))
            networkProbeTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: timeoutNs)
                guard !Task.isCancelled, let self, self.stateGeneration == gen else { return }
                self.networkProbeTask = nil
                self.teardownStaleSocketAndReconnect()
            }
        }
    }

    public func reconnectNow() {
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: isLocked),
              activeSessionID != nil,
              activeProfile != nil else {
            return
        }
        fatalMessage = nil
        errorMessage = nil
        reconnectAttempt = 0
        teardownStaleSocketAndReconnect()
    }

    // MARK: - Internal WebSocket Connection & Frame Dispatch

    private func openSocket(isReconnect: Bool) {
        guard !isLocked,
              AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: isLocked),
              let profile = activeProfile,
              let sessionID = activeSessionID else {
            return
        }

        reconnectTask?.cancel()
        reconnectTask = nil
        networkProbeTask?.cancel()
        networkProbeTask = nil
        stopOutboundQueue()

        let previous = socket
        socket = nil
        previous?.close()

        let gen = stateGeneration
        connectionState = isReconnect ? .reconnecting : .connecting

        let sendCols: Int? = (adopted && !takeOverAdoptedSize) ? nil : viewportGridSize.cols
        let sendRows: Int? = (adopted && !takeOverAdoptedSize) ? nil : viewportGridSize.rows
        let sendForce = adopted && takeOverAdoptedSize
        let currentAfterSeq = lastSeq > 0 ? lastSeq : nil
        let currentEpoch = epoch
        let targetHostID = activeHostID

        Task { @MainActor [weak self] in
            guard let self, self.stateGeneration == gen, !self.isLocked else { return }
            do {
                let newSocket = try await self.service.connectTerminalSession(
                    profile: profile,
                    sessionID: sessionID,
                    hostID: targetHostID,
                    afterSeq: currentAfterSeq,
                    epoch: currentEpoch,
                    initialCols: sendCols,
                    initialRows: sendRows,
                    forceResize: sendForce,
                    onFrame: { [weak self] frame in
                        Task { @MainActor [weak self] in
                            self?.handleFrame(frame, generation: gen)
                        }
                    },
                    onClosed: { [weak self] err in
                        Task { @MainActor [weak self] in
                            self?.handleSocketClosed(error: err, generation: gen)
                        }
                    }
                )
                guard self.stateGeneration == gen, !self.isLocked else {
                    newSocket.close()
                    return
                }
                self.socket = newSocket
                self.startOutboundQueue(for: newSocket)
            } catch let err as NativeTerminalError {
                guard self.stateGeneration == gen, !self.isLocked else { return }
                self.handleConnectionFailure(err)
            } catch {
                guard self.stateGeneration == gen, !self.isLocked else { return }
                self.handleConnectionFailure(.networkError(error.localizedDescription))
            }
        }
    }

    private func teardownStaleSocketAndReconnect() {
        networkProbeTask?.cancel()
        networkProbeTask = nil
        stopOutboundQueue()
        let stale = socket
        socket = nil
        stale?.close()
        reconnectAttempt = 0
        openSocket(isReconnect: true)
    }

    private func handleFrame(_ frame: NativeTerminalWSFrame, generation: UInt64) {
        guard !isLocked, stateGeneration == generation else { return }

        // Any incoming server frame proves the TCP connection is alive.
        networkProbeTask?.cancel()
        networkProbeTask = nil

        switch frame {
        case .attached(let session, let replayData, _, let toSeq, let truncated):
            connectionState = .connected
            reconnectAttempt = 0
            errorMessage = nil
            fatalMessage = nil
            hasAttachedOnce = true
            knowsAdopted = true

            if !session.title.isEmpty {
                title = session.title
            }
            if !session.cwd.isEmpty {
                cwd = session.cwd
            }
            sessionStatus = session.status
            adopted = session.adopted
            if let nextTarget = session.adoptTargetID, !nextTarget.isEmpty {
                adoptTargetID = nextTarget
            }
            if let nextName = session.adoptSessionName, !nextName.isEmpty {
                adoptSessionName = nextName
            }
            skipPermissionsEnabled = session.skipPermissions

            if let newEpoch = session.epoch, newEpoch != epoch {
                epoch = newEpoch
                lastSeq = 0
            }

            // Mirror adopted pane size BEFORE replaying bytes (matching `TerminalPage.tsx`).
            if session.adopted && !takeOverAdoptedSize {
                applyLocalGridSize(TerminalGridSize(cols: session.cols, rows: session.rows))
            } else {
                applyLocalGridSize(viewportGridSize)
                if session.cols != viewportGridSize.cols || session.rows != viewportGridSize.rows,
                   let continuation = outboundContinuation {
                    let target = viewportGridSize
                    let force = session.adopted && takeOverAdoptedSize
                    continuation.yield(.resize(cols: target.cols, rows: target.rows, force: force))
                }
            }

            if truncated {
                engine.reset(clearScrollback: true)
                truncationNotice = "Older output was dropped from the server buffer."
            }
            if !replayData.isEmpty {
                let events = engine.feed(replayData, isReplay: true)
                applyFeedEvents(events)
            }
            lastSeq = max(lastSeq, toSeq)
            syncEnginePublishedMetrics()

        case .output(let sessionID, let seq, let data):
            guard sessionID == activeSessionID else { return }
            if seq <= lastSeq { return } // deduplicate attach overlap
            lastSeq = seq
            connectionState = .connected
            let events = engine.feed(data, isReplay: false)
            applyFeedEvents(events)
            syncEnginePublishedMetrics()

        case .status(let sessionID, let status, let session):
            guard sessionID == activeSessionID else { return }
            sessionStatus = status
            if let session {
                if !session.title.isEmpty { title = session.title }
                if !session.cwd.isEmpty { cwd = session.cwd }
                adopted = session.adopted
                if let nextTarget = session.adoptTargetID, !nextTarget.isEmpty {
                    adoptTargetID = nextTarget
                }
                if let nextName = session.adoptSessionName, !nextName.isEmpty {
                    adoptSessionName = nextName
                }
                skipPermissionsEnabled = session.skipPermissions
            }

        case .exit(let sessionID, let code, let signal):
            guard sessionID == activeSessionID else { return }
            exitCode = code
            exitSignal = signal
            if isSessionAlive {
                sessionStatus = "exited"
            }

        case .resized(let sessionID, let newCols, let newRows):
            guard sessionID == activeSessionID else { return }
            guard adopted && !takeOverAdoptedSize else { return }
            applyLocalGridSize(TerminalGridSize(cols: newCols, rows: newRows))

        case .error(let code, let message, let frameSessionID):
            if let frameSessionID, frameSessionID != activeSessionID { return }
            switch code {
            case "unauthorized":
                disconnectAndWipe()
                onUnauthorized?()
            case "terminated":
                sessionStatus = "killed"
                errorMessage = message.isEmpty ? "Session was stopped." : message
            case "session_ended":
                sessionStatus = "exited"
                errorMessage = message.isEmpty ? "Session ended." : message
            case "not_found":
                sessionStatus = "exited"
                fatalMessage = message.isEmpty ? "Terminal session no longer exists." : message
                stopOutboundQueue()
                socket?.close()
                socket = nil
                connectionState = .disconnected
            default:
                errorMessage = message
            }

        case .hint, .pong, .unknown:
            break
        }
    }

    private func applyFeedEvents(_ events: TerminalFeedEvents) {
        if let newTitle = events.windowTitle, !newTitle.isEmpty {
            title = newTitle
        }
        // OSC 52 clipboard write: never logged, strictly gated by App Lock.
        if AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: isLocked) {
            for copiedText in events.osc52ClipboardWrites {
                onOSC52ClipboardWrite?(copiedText)
            }
        }
        // Live DSR cursor position replies (empty during replay), routed through the
        // same per-socket serial outbound queue so replies never interleave user input.
        if !events.replies.isEmpty, canSendInput {
            for reply in events.replies {
                enqueueOrderedInput(reply)
            }
        }
    }

    private func applyLocalGridSize(_ size: TerminalGridSize) {
        engine.resize(cols: size.cols, rows: size.rows)
        cols = engine.cols
        rows = engine.rows
        syncEnginePublishedMetrics()
    }

    private func syncEnginePublishedMetrics() {
        cols = engine.cols
        rows = engine.rows
        scrollbackEvictedLines = engine.scrollback.totalEvictedLines
        bufferRevision = engine.revision
    }

    private func handleSocketClosed(error: NativeTerminalError?, generation: UInt64) {
        guard !isLocked, stateGeneration == generation else { return }
        networkProbeTask?.cancel()
        networkProbeTask = nil
        stopOutboundQueue()
        socket = nil

        if let error {
            handleConnectionFailure(error)
        } else {
            scheduleReconnect(generation: generation)
        }
    }

    private func handleConnectionFailure(_ error: NativeTerminalError) {
        switch error {
        case .unauthorized:
            disconnectAndWipe()
            onUnauthorized?()
        case .protocolMismatch(let detail):
            fatalMessage = NativeTerminalError.protocolMismatch(detail).errorDescription
            connectionState = .disconnected
        case .crossOriginRedirectRefused:
            fatalMessage = error.errorDescription
            connectionState = .disconnected
        case .appLocked, .notConfigured:
            connectionState = .disconnected
            errorMessage = error.errorDescription
        case .notFound, .sessionEnded, .terminated, .missingAdoptTarget:
            fatalMessage = error.errorDescription
            connectionState = .disconnected
        case .serverError, .networkError:
            errorMessage = error.errorDescription
            scheduleReconnect(generation: stateGeneration)
        }
    }

    private func scheduleReconnect(generation: UInt64) {
        guard !isLocked,
              stateGeneration == generation,
              activeSessionID != nil,
              activeProfile != nil,
              fatalMessage == nil else {
            connectionState = .disconnected
            return
        }
        reconnectTask?.cancel()
        let exponential = min(
            reconnectMaxDelaySeconds,
            reconnectBaseDelaySeconds * pow(2.0, Double(min(reconnectAttempt, 10)))
        )
        let delay = exponential * 0.75
        reconnectAttempt += 1
        connectionState = .reconnecting

        let delayNs = UInt64(max(0.05, delay) * 1_000_000_000)
        reconnectTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: delayNs)
            guard !Task.isCancelled, let self, self.stateGeneration == generation, !self.isLocked else { return }
            self.reconnectTask = nil
            self.openSocket(isReconnect: true)
        }
    }
}
