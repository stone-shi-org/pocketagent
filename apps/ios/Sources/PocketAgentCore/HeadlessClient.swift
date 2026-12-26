import Foundation

// MARK: - Same-origin redirect guard (never leak cookies across origins)

/// `URLSessionTaskDelegate` that strictly refuses any cross-origin HTTP redirect so
/// PocketAgent session cookies (`pocketagent_sid` / `pocketagent_hub_sid`) can never
/// be forwarded to a different scheme, host, or port, and handles mTLS client-certificate
/// challenges (`NSURLAuthenticationMethodClientCertificate`) strictly for `originGuard`
/// while preserving standard OS TLS server-trust verification (PA-365).
public final class SameOriginRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    public let originGuard: OriginGuard
    private let mtlsProvider: (any MTLSClientCredentialProvider)?

    private let lock = NSLock()
    private var blockedCrossOriginRedirect = false

    public init(
        originGuard: OriginGuard,
        mtlsProvider: (any MTLSClientCredentialProvider)? = nil
    ) {
        self.originGuard = originGuard
        self.mtlsProvider = mtlsProvider
        super.init()
    }

    public var didBlockCrossOriginRedirect: Bool {
        lock.lock()
        defer { lock.unlock() }
        return blockedCrossOriginRedirect
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let targetURL = request.url,
              originGuard.isSameOriginNavigation(url: targetURL) else {
            lock.lock()
            blockedCrossOriginRedirect = true
            lock.unlock()
            // Refuse redirect rather than leaking the session cookie cross-origin.
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }

    public func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        MTLSChallengeHandler.handleURLSessionChallenge(
            challenge,
            originGuard: originGuard,
            provider: mtlsProvider,
            completionHandler: completionHandler
        )
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        MTLSChallengeHandler.handleURLSessionChallenge(
            challenge,
            originGuard: originGuard,
            provider: mtlsProvider,
            completionHandler: completionHandler
        )
    }
}

// MARK: - Headless App Lock & Transport Seams

/// Evaluates whether headless execution (Siri / Shortcuts `AppIntents`) must be
/// refused because App Lock is currently enabled and locked.
public protocol HeadlessAppLockChecker: Sendable {
    func isLockedForHeadlessExecution() -> Bool
}

public struct StaticHeadlessAppLockChecker: HeadlessAppLockChecker, Sendable {
    public let locked: Bool

    public init(locked: Bool) {
        self.locked = locked
    }

    public func isLockedForHeadlessExecution() -> Bool {
        locked
    }
}

/// Evaluates App Lock dynamically on every check via a `@Sendable` closure so
/// long-running operations (such as multi-chunk meeting uploads) detect App Lock
/// engaging mid-flight.
public struct ClosureHeadlessAppLockChecker: HeadlessAppLockChecker, Sendable {
    private let check: @Sendable () -> Bool

    public init(_ check: @escaping @Sendable () -> Bool) {
        self.check = check
    }

    public func isLockedForHeadlessExecution() -> Bool {
        check()
    }
}

/// Errors returned by `HeadlessClient` (always user-friendly for Siri / Shortcuts dialogs).
public enum HeadlessClientError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case signedOut
    case notConfigured
    case invalidServerURL
    case crossOriginRedirectRefused
    case invalidInput(String)
    case noVaultAvailable
    case agentNotFound(String)
    case serverError(statusCode: Int, message: String)
    case networkUnavailable(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to continue."
        case .signedOut:
            return "Unlock PocketAgent to continue — please sign in first."
        case .notConfigured:
            return "Open PocketAgent to connect a server first."
        case .invalidServerURL:
            return "The configured PocketAgent server URL is invalid."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .invalidInput(let message):
            return message
        case .noVaultAvailable:
            return "No Notes vault is available yet. Open PocketAgent while online once to load your vaults."
        case .agentNotFound(let name):
            return "No Pocket Agent named \"\(name)\" was found."
        case .serverError(let statusCode, let message):
            return message.isEmpty ? "Server returned HTTP \(statusCode)." : message
        case .networkUnavailable(let message):
            return message.isEmpty ? "Could not reach your PocketAgent server." : message
        }
    }
}

/// Destinations supported by headless `CaptureToPocketAgentIntent`.
public enum HeadlessCaptureDestination: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case daily
    case inbox
    case clip

    public var captureDestination: CaptureDestination {
        switch self {
        case .daily: return .dailyNote
        case .inbox: return .inboxNote
        case .clip: return .notesClip
        }
    }

    public var displayName: String {
        switch self {
        case .daily: return "Daily Note"
        case .inbox: return "Inbox"
        case .clip: return "Notes Clip"
        }
    }
}

/// Result of a headless `CaptureToPocketAgentIntent` run.
public enum HeadlessCaptureResult: Equatable, Sendable {
    case sent(destination: HeadlessCaptureDestination, deduplicated: Bool, dialog: String)
    case queuedOffline(destination: HeadlessCaptureDestination, itemID: UUID, dialog: String)

    public var dialog: String {
        switch self {
        case .sent(_, _, let dialog), .queuedOffline(_, _, let dialog):
            return dialog
        }
    }
}

/// Counts-only summary returned by `CheckPocketAgentStatusIntent`.
///
/// Privacy invariant: contains only server name/kind and numeric counts — never
/// prompts, chat titles, terminal commands, diffs, or file paths.
public struct HeadlessStatusSummary: Equatable, Sendable {
    public let serverName: String
    public let serverKind: ServerKind
    public let runningAgents: Int
    public let pendingApprovals: Int
    public let unreadCount: Int
    public let queuedCount: Int
    public let onlineHosts: Int
    public let totalHosts: Int

    public init(
        serverName: String,
        serverKind: ServerKind,
        runningAgents: Int,
        pendingApprovals: Int,
        unreadCount: Int = 0,
        queuedCount: Int = 0,
        onlineHosts: Int = 1,
        totalHosts: Int = 1
    ) {
        self.serverName = serverName
        self.serverKind = serverKind
        self.runningAgents = max(0, runningAgents)
        self.pendingApprovals = max(0, pendingApprovals)
        self.unreadCount = max(0, unreadCount)
        self.queuedCount = max(0, queuedCount)
        self.onlineHosts = max(0, onlineHosts)
        self.totalHosts = max(0, totalHosts)
    }

    public var spokenSummary: String {
        var parts: [String] = []
        if runningAgents == 0 && pendingApprovals == 0 {
            if unreadCount > 0 {
                let suffix = unreadCount == 1 ? "unread update" : "unread updates"
                parts.append("No agents running, no approvals waiting, \(unreadCount) \(suffix)")
            } else {
                parts.append("All clear — no agents running and no approvals waiting")
            }
        } else {
            if runningAgents == 0 {
                parts.append("No agents running")
            } else if runningAgents == 1 {
                parts.append("1 agent running")
            } else {
                parts.append("\(runningAgents) agents running")
            }

            if pendingApprovals == 0 {
                parts.append("no approvals waiting")
            } else if pendingApprovals == 1 {
                parts.append("1 waiting for approval")
            } else {
                parts.append("\(pendingApprovals) waiting for approval")
            }
        }

        var sentence = parts.joined(separator: ", ") + "."
        if serverKind == .hub && totalHosts > 0 && onlineHosts < totalHosts {
            let offline = totalHosts - onlineHosts
            sentence += offline == 1 ? " 1 host is offline." : " \(offline) hosts are offline."
        }
        return sentence
    }
}

/// Result of a headless `AskPocketAgentIntent` turn.
///
/// Invariant: headless Siri intents NEVER auto-approve any tool call and NEVER
/// invoke raw shell commands.
public struct HeadlessAskResult: Equatable, Sendable {
    public static let approvalNeededMessage = "Approval needed — open PocketAgent to review."

    public let chatID: String
    public let agentName: String
    public let snippet: String
    public let needsApproval: Bool
    public let timedOut: Bool
    public let dialog: String

    public init(
        chatID: String,
        agentName: String,
        snippet: String,
        needsApproval: Bool,
        timedOut: Bool = false,
        dialog: String
    ) {
        self.chatID = chatID
        self.agentName = agentName
        self.snippet = snippet
        self.needsApproval = needsApproval
        self.timedOut = timedOut
        self.dialog = dialog
    }
}

/// Parsed outcome of a Pocket Agent SSE stream (`POST /api/planner/chats/:id/messages`).
public struct HeadlessPlannerStreamOutcome: Equatable, Sendable {
    public var completedTexts: [String] = []
    public var streamingDelta: String = ""
    public var needsApproval: Bool = false
    public var turnComplete: Bool = false
    public var errorNotice: String?

    public init() {}

    /// Consumes a single SSE line (e.g. `data: {...}`).
    /// Returns `true` to continue reading or `false` once a terminal/approval event arrives.
    @discardableResult
    public mutating func consumeSSELine(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("data:") else { return true }
        let jsonString = String(trimmed.dropFirst(5)).trimmingCharacters(in: .whitespaces)
        guard !jsonString.isEmpty,
              let data = jsonString.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let kind = raw["kind"] as? String else {
            return true
        }

        switch kind {
        case "permission_request", "browser_help_request":
            // Never auto-approve anything from a headless intent; stop immediately.
            needsApproval = true
            return false

        case "tool_use":
            // Discard interim pre-tool scratchpad deltas (mirrors server `SpokenTextPipeline`).
            streamingDelta = ""
            return true

        case "text_delta":
            if let text = raw["text"] as? String {
                streamingDelta += text
            }
            return true

        case "text":
            let interim = (raw["interim"] as? Bool) ?? false
            if !interim, let text = raw["text"] as? String {
                let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !clean.isEmpty {
                    completedTexts.append(clean)
                    streamingDelta = ""
                }
            }
            return true

        case "notice":
            if (raw["level"] as? String) == "error",
               let text = raw["text"] as? String,
               !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                errorNotice = text.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            return true

        case "turn_complete":
            turnComplete = true
            return false

        default:
            return true
        }
    }

    public func bestResponseText() -> String {
        if !completedTexts.isEmpty {
            return completedTexts.joined(separator: "\n\n")
        }
        return streamingDelta.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Truncates a response into a crisp spoken/displayed snippet by Unicode scalar
    /// so emoji / supplementary-plane characters are never split.
    public static func formatSnippet(_ raw: String, maxCodePoints: Int = 360) -> String {
        let collapsed = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !collapsed.isEmpty else { return "" }

        var scalars = String.UnicodeScalarView()
        var count = 0
        var truncated = false
        for scalar in collapsed.unicodeScalars {
            if count >= maxCodePoints {
                truncated = true
                break
            }
            scalars.append(scalar)
            count += 1
        }
        let result = String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
        return truncated ? "\(result)…" : result
    }
}

/// Transport seam for `HeadlessClient` enforcing same-origin request checks and
/// cross-origin redirect refusal.
public protocol HeadlessHTTPTransport: Sendable {
    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse)
    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse
}

/// Production `URLSession`-backed transport for headless Siri / Shortcuts intents.
///
/// Explicitly disables automatic cookie storage (`httpShouldHandleCookies = false`),
/// omits `Origin` (matching PocketAgent's `isOriginAllowed` native-client contract),
/// validates target URLs against `OriginGuard` before dispatch, and refuses any
/// cross-origin redirect via `SameOriginRedirectDelegate`.
public struct URLSessionHeadlessTransport: HeadlessHTTPTransport, @unchecked Sendable {
    public static let defaultMaxSSEBytes = 512 * 1024

    private let configuration: URLSessionConfiguration

    public init(configuration: URLSessionConfiguration? = nil) {
        if let configuration {
            self.configuration = configuration
        } else {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.httpShouldSetCookies = false
            cfg.httpCookieAcceptPolicy = .never
            cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
            cfg.timeoutIntervalForRequest = 15
            cfg.timeoutIntervalForResource = 22
            self.configuration = cfg
        }
    }

    public func data(
        for request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url, originGuard.isSameOriginNavigation(url: url) else {
            throw HeadlessClientError.crossOriginRedirectRefused
        }
        let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        do {
            let (data, response) = try await session.data(for: request)
            if delegate.didBlockCrossOriginRedirect {
                throw HeadlessClientError.crossOriginRedirectRefused
            }
            guard let http = response as? HTTPURLResponse else {
                throw HeadlessClientError.networkUnavailable("No HTTP response from server.")
            }
            if (300...399).contains(http.statusCode),
               let location = http.value(forHTTPHeaderField: "Location"),
               let redirectURL = URL(string: location, relativeTo: url)?.absoluteURL,
               !originGuard.isSameOriginNavigation(url: redirectURL) {
                throw HeadlessClientError.crossOriginRedirectRefused
            }
            return (data, http)
        } catch let error as HeadlessClientError {
            throw error
        } catch {
            if delegate.didBlockCrossOriginRedirect {
                throw HeadlessClientError.crossOriginRedirectRefused
            }
            throw error
        }
    }

    public func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int = URLSessionHeadlessTransport.defaultMaxSSEBytes,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        guard let url = request.url, originGuard.isSameOriginNavigation(url: url) else {
            throw HeadlessClientError.crossOriginRedirectRefused
        }
        let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
        let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }

        do {
            let (bytes, response) = try await session.bytes(for: request)
            if delegate.didBlockCrossOriginRedirect {
                throw HeadlessClientError.crossOriginRedirectRefused
            }
            guard let http = response as? HTTPURLResponse else {
                throw HeadlessClientError.networkUnavailable("No HTTP response from server.")
            }
            if (300...399).contains(http.statusCode),
               let location = http.value(forHTTPHeaderField: "Location"),
               let redirectURL = URL(string: location, relativeTo: url)?.absoluteURL,
               !originGuard.isSameOriginNavigation(url: redirectURL) {
                throw HeadlessClientError.crossOriginRedirectRefused
            }
            guard (200...299).contains(http.statusCode) else {
                return http
            }
            var totalBytes = 0
            for try await line in bytes.lines {
                totalBytes += line.utf8.count + 1
                if totalBytes > maxBytes {
                    break
                }
                if !onLine(line) {
                    break
                }
            }
            return http
        } catch let error as HeadlessClientError {
            throw error
        } catch {
            if delegate.didBlockCrossOriginRedirect {
                throw HeadlessClientError.crossOriginRedirectRefused
            }
            throw error
        }
    }
}

/// Pure request builders for headless `AppIntents` against existing PocketAgent routes.
public enum HeadlessRequestBuilder {
    public static func statusSummaryRequest(
        for profile: ServerProfile,
        hostID: String? = nil,
        cookieHeader: String
    ) -> URLRequest? {
        if let cleanHost = PocketAgentEntitySanitizer.sanitizeID(hostID), profile.kind == .hub {
            guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
                  let url = URL(
                      string: "\(normalized)\(CaptureRequestBuilder.hostPrefix(for: cleanHost))/api/agents/summary"
                  ) else {
                return nil
            }
            var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
            req.httpMethod = "GET"
            req.httpShouldHandleCookies = false
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
            return req
        }
        return WidgetSummaryClient.makeRequest(for: profile, cookieHeader: cookieHeader)
    }

    public static func listPlannerWorkspacesRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(CaptureRequestBuilder.hostPrefix(for: hostID))/api/planner/workspaces") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    public static func createPlannerChatRequest(
        baseURLString: String,
        hostID: String?,
        workspaceID: String?,
        title: String?,
        cookieHeader: String
    ) -> URLRequest? {
        struct Body: Encodable {
            let workspaceId: String?
            let title: String?
        }
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(CaptureRequestBuilder.hostPrefix(for: hostID))/api/planner/chats"),
              let encoded = try? JSONEncoder().encode(Body(workspaceId: workspaceID, title: title)) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }

    public static func sendPlannerMessageRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        content: String,
        cookieHeader: String
    ) -> URLRequest? {
        CaptureRequestBuilder.sendPlannerMessageRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            chatID: chatID,
            content: content,
            attachmentIDs: [],
            cookieHeader: cookieHeader
        )
    }
}

/// Foundation-only headless client powering background Siri & Shortcuts `AppIntents`:
/// - `CheckPocketAgentStatusIntent` (`GET /api/agents/summary` or `/api/hub/agents/summary`)
/// - `CaptureToPocketAgentIntent` (direct clip/capture or `OfflineCaptureQueueStore` fallback)
/// - `AskPocketAgentIntent` (starts a Pocket Agent turn, never auto-approves tool calls)
///
/// Strictly refuses execution when App Lock is locked or when signed out.
public struct HeadlessClient: Sendable {
    /// Shorter wall-clock budget for `AskPocketAgentIntent` SSE streams so background
    /// Siri / Shortcuts invocations return a helpful status message before iOS cuts them off.
    public static let defaultAskStreamTimeoutSeconds: TimeInterval = 18

    public let transport: HeadlessHTTPTransport
    public let cookieProvider: SessionCookieProvider
    public let lockChecker: HeadlessAppLockChecker
    public let queueStore: OfflineCaptureQueueStore?
    public let hintsStore: SharedCaptureHintsStore?
    public let askStreamTimeoutSeconds: TimeInterval

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider,
        lockChecker: HeadlessAppLockChecker,
        queueStore: OfflineCaptureQueueStore? = nil,
        hintsStore: SharedCaptureHintsStore? = nil,
        askStreamTimeoutSeconds: TimeInterval = HeadlessClient.defaultAskStreamTimeoutSeconds
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.lockChecker = lockChecker
        self.queueStore = queueStore
        self.hintsStore = hintsStore
        self.askStreamTimeoutSeconds = max(0.05, askStreamTimeoutSeconds)
    }

    // MARK: - 1. Check Status

    public func checkStatus(
        profile: ServerProfile?,
        hostID: String? = nil,
        hostDisplayName: String? = nil
    ) async throws -> HeadlessStatusSummary {
        let (activeProfile, originGuard, cookieHeader) = try await requireAuthenticatedContext(profile: profile)
        let targetHostID = activeProfile.kind == .hub
            ? PocketAgentEntitySanitizer.sanitizeID(hostID)
            : nil
        guard let request = HeadlessRequestBuilder.statusSummaryRequest(
            for: activeProfile,
            hostID: targetHostID,
            cookieHeader: cookieHeader
        ) else {
            throw HeadlessClientError.invalidServerURL
        }

        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: request, originGuard: originGuard)
        } catch let error as HeadlessClientError {
            throw error
        } catch {
            throw HeadlessClientError.networkUnavailable(error.localizedDescription)
        }

        if http.statusCode == 401 || http.statusCode == 403 {
            throw HeadlessClientError.signedOut
        }
        guard (200...299).contains(http.statusCode) else {
            throw HeadlessClientError.serverError(
                statusCode: http.statusCode,
                message: Self.extractErrorMessage(from: data) ?? "Could not fetch status."
            )
        }

        let decoder = JSONDecoder()
        if activeProfile.kind == .hub && targetHostID == nil {
            guard let hubDTO = try? decoder.decode(HubAgentSummaryResponseDTO.self, from: data) else {
                throw HeadlessClientError.serverError(
                    statusCode: http.statusCode,
                    message: "Unexpected Hub status response."
                )
            }
            let total = hubDTO.hosts.count
            let online = hubDTO.hosts.filter { $0.online && $0.status == "ok" }.count
            return HeadlessStatusSummary(
                serverName: activeProfile.name,
                serverKind: .hub,
                runningAgents: hubDTO.totals.running,
                pendingApprovals: hubDTO.totals.needYou,
                unreadCount: hubDTO.totals.unread,
                queuedCount: hubDTO.totals.queued,
                onlineHosts: online,
                totalHosts: total
            )
        } else {
            guard let dto = try? decoder.decode(AgentStatusSummaryDTO.self, from: data) else {
                throw HeadlessClientError.serverError(
                    statusCode: http.statusCode,
                    message: "Unexpected agent status response."
                )
            }
            let label = hostDisplayName?.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedName = (label?.isEmpty == false ? label! : nil) ?? targetHostID ?? activeProfile.name
            return HeadlessStatusSummary(
                serverName: resolvedName,
                serverKind: activeProfile.kind == .unknown ? .standalone : (targetHostID != nil ? .standalone : activeProfile.kind),
                runningAgents: dto.running,
                pendingApprovals: dto.needYou,
                unreadCount: dto.unread,
                queuedCount: dto.queued,
                onlineHosts: 1,
                totalHosts: 1
            )
        }
    }

    // MARK: - 2. Capture to PocketAgent

    public func capture(
        profile: ServerProfile?,
        text: String,
        urlString: String? = nil,
        destination: HeadlessCaptureDestination = .daily,
        hostID: String? = nil,
        vaultID: String? = nil,
        now: Date = Date()
    ) async throws -> HeadlessCaptureResult {
        let (activeProfile, originGuard, cookieHeader) = try await requireAuthenticatedContext(profile: profile)

        let extracted = SharePayloadExtractor.extract(
            urls: urlString.map { [$0] } ?? [],
            texts: [text]
        )

        if destination == .clip && !extracted.hasValidURL {
            throw HeadlessClientError.invalidInput("Notes Clip requires a valid http:// or https:// URL.")
        }
        let bodyText: String
        if destination == .clip {
            bodyText = extracted.text
        } else {
            bodyText = SharePayloadExtractor.composeBodyText(
                urlString: extracted.urlString,
                sharedText: extracted.text,
                userNote: "",
                title: nil
            )
        }
        if destination != .clip && bodyText.isEmpty {
            throw HeadlessClientError.invalidInput("Provide text or a URL to capture.")
        }

        let explicitHostID = activeProfile.kind == .hub
            ? PocketAgentEntitySanitizer.sanitizeID(hostID)
            : nil
        let explicitVaultID = PocketAgentEntitySanitizer.sanitizeID(vaultID)

        let resolvedTarget: (hostID: String?, vaultID: String?)
        if let explicitVaultID {
            let resolvedHost: String?
            if let explicitHostID {
                resolvedHost = explicitHostID
            } else {
                resolvedHost = await resolveTargetHostID(
                    profile: activeProfile,
                    originGuard: originGuard,
                    cookieHeader: cookieHeader
                )
            }
            resolvedTarget = (resolvedHost, explicitVaultID)
        } else {
            resolvedTarget = await resolveHostAndVault(
                profile: activeProfile,
                explicitHostID: explicitHostID,
                originGuard: originGuard,
                cookieHeader: cookieHeader
            )
        }
        guard let vaultID = resolvedTarget.vaultID else {
            throw HeadlessClientError.noVaultAvailable
        }

        let captureUUID = UUID()
        let captureID = "siri-\(captureUUID.uuidString.lowercased())"

        let request: URLRequest?
        switch destination {
        case .clip:
            guard let validURL = extracted.urlString else {
                throw HeadlessClientError.invalidInput("Notes Clip requires a valid http:// or https:// URL.")
            }
            request = CaptureRequestBuilder.clipURLRequest(
                baseURLString: activeProfile.urlString,
                hostID: resolvedTarget.hostID,
                vaultID: vaultID,
                urlString: validURL,
                note: bodyText.isEmpty ? nil : bodyText,
                cookieHeader: cookieHeader
            )
        case .daily, .inbox:
            request = CaptureRequestBuilder.noteCaptureRequest(
                baseURLString: activeProfile.urlString,
                hostID: resolvedTarget.hostID,
                vaultID: vaultID,
                target: destination == .daily ? "daily" : "inbox",
                captureID: captureID,
                text: bodyText,
                title: nil,
                attachmentIDs: [],
                cookieHeader: cookieHeader
            )
        }

        guard let request else {
            throw HeadlessClientError.invalidServerURL
        }

        do {
            let (data, http) = try await transport.data(for: request, originGuard: originGuard)
            if http.statusCode == 401 || http.statusCode == 403 {
                throw HeadlessClientError.signedOut
            }
            if (200...299).contains(http.statusCode) {
                struct DedupResp: Decodable { let deduplicated: Bool? }
                let deduped = (try? JSONDecoder().decode(DedupResp.self, from: data))?.deduplicated == true
                let dialog: String
                if deduped {
                    dialog = "Already saved in \(destination.displayName)."
                } else {
                    switch destination {
                    case .clip: dialog = "Clipped to Notes."
                    case .daily: dialog = "Added to your Daily Note."
                    case .inbox: dialog = "Saved to Notes Inbox."
                    }
                }
                return .sent(destination: destination, deduplicated: deduped, dialog: dialog)
            }
            if http.statusCode == 408 || http.statusCode == 429 || http.statusCode >= 500 {
                return try enqueueOfflineCapture(
                    profile: activeProfile,
                    hostID: resolvedTarget.hostID,
                    vaultID: vaultID,
                    destination: destination,
                    captureUUID: captureUUID,
                    captureID: captureID,
                    urlString: extracted.urlString,
                    text: bodyText,
                    now: now
                )
            }
            throw HeadlessClientError.serverError(
                statusCode: http.statusCode,
                message: Self.extractErrorMessage(from: data) ?? "Capture failed (\(http.statusCode))."
            )
        } catch let error as HeadlessClientError {
            throw error
        } catch {
            // Unreachable / offline -> queue into OfflineCaptureQueueStore if available.
            return try enqueueOfflineCapture(
                profile: activeProfile,
                hostID: resolvedTarget.hostID,
                vaultID: vaultID,
                destination: destination,
                captureUUID: captureUUID,
                captureID: captureID,
                urlString: extracted.urlString,
                text: bodyText,
                now: now
            )
        }
    }

    // MARK: - 3. Ask Pocket Agent

    public func askPocketAgent(
        profile: ServerProfile?,
        prompt: String,
        agentName: String? = nil,
        workspaceID: String? = nil,
        hostID: String? = nil
    ) async throws -> HeadlessAskResult {
        let (activeProfile, originGuard, cookieHeader) = try await requireAuthenticatedContext(profile: profile)
        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPrompt.isEmpty else {
            throw HeadlessClientError.invalidInput("Ask a question or enter a prompt.")
        }

        let resolvedHostID: String?
        if activeProfile.kind == .hub,
           let explicitHost = PocketAgentEntitySanitizer.sanitizeID(hostID) {
            resolvedHostID = explicitHost
        } else {
            resolvedHostID = await resolveTargetHostID(
                profile: activeProfile,
                originGuard: originGuard,
                cookieHeader: cookieHeader
            )
        }

        // 1. Resolve Pocket Agent workspace (explicit AppEntity `workspaceID`, `agentName`, or default).
        let workspace: PlannerWorkspaceSummary?
        if let cleanWorkspaceID = PocketAgentEntitySanitizer.sanitizeID(workspaceID) {
            let cleanName = PocketAgentEntitySanitizer.sanitizeDisplayName(agentName) ?? "Pocket Agent"
            workspace = PlannerWorkspaceSummary(id: cleanWorkspaceID, name: cleanName, isDefault: nil)
        } else {
            workspace = try await resolvePlannerWorkspace(
                profile: activeProfile,
                originGuard: originGuard,
                hostID: resolvedHostID,
                requestedName: agentName,
                cookieHeader: cookieHeader
            )
        }
        let hostID = resolvedHostID

        // 2. Create a fresh chat so Siri never collides (409 busy) with an open interactive turn.
        let chatTitle = "Siri: \(HeadlessPlannerStreamOutcome.formatSnippet(trimmedPrompt, maxCodePoints: 48))"
        guard let createReq = HeadlessRequestBuilder.createPlannerChatRequest(
            baseURLString: activeProfile.urlString,
            hostID: hostID,
            workspaceID: workspace?.id,
            title: chatTitle,
            cookieHeader: cookieHeader
        ) else {
            throw HeadlessClientError.invalidServerURL
        }

        let (createData, createHTTP): (Data, HTTPURLResponse)
        do {
            (createData, createHTTP) = try await transport.data(for: createReq, originGuard: originGuard)
        } catch let error as HeadlessClientError {
            throw error
        } catch {
            throw HeadlessClientError.networkUnavailable(error.localizedDescription)
        }

        if createHTTP.statusCode == 401 || createHTTP.statusCode == 403 {
            throw HeadlessClientError.signedOut
        }
        guard (200...299).contains(createHTTP.statusCode) else {
            throw HeadlessClientError.serverError(
                statusCode: createHTTP.statusCode,
                message: Self.extractErrorMessage(from: createData) ?? "Could not start Pocket Agent chat."
            )
        }
        struct CreateChatResp: Decodable { let id: String }
        guard let created = try? JSONDecoder().decode(CreateChatResp.self, from: createData) else {
            throw HeadlessClientError.serverError(
                statusCode: createHTTP.statusCode,
                message: "Unexpected response when creating Pocket Agent chat."
            )
        }

        // 3. Send the prompt and stream SSE events (never auto-approving any tool calls).
        guard let msgReq = HeadlessRequestBuilder.sendPlannerMessageRequest(
            baseURLString: activeProfile.urlString,
            hostID: hostID,
            chatID: created.id,
            content: trimmedPrompt,
            cookieHeader: cookieHeader
        ) else {
            throw HeadlessClientError.invalidServerURL
        }

        let resolvedAgentName = workspace?.name ?? "Pocket Agent"
        let box = LockedStreamOutcome()
        let streamOutcome: AskStreamTaskOutcome
        do {
            streamOutcome = try await withThrowingTaskGroup(of: AskStreamTaskOutcome.self) { group in
                let streamTransport = self.transport
                let timeoutSeconds = self.askStreamTimeoutSeconds
                group.addTask {
                    let http = try await streamTransport.streamSSE(
                        for: msgReq,
                        originGuard: originGuard,
                        maxBytes: URLSessionHeadlessTransport.defaultMaxSSEBytes
                    ) { line in
                        box.consume(line)
                    }
                    return .completed(statusCode: http.statusCode)
                }
                group.addTask {
                    let nanos = UInt64(max(0.05, timeoutSeconds) * 1_000_000_000)
                    try await Task.sleep(nanoseconds: nanos)
                    return .timedOut
                }
                let first = try await group.next() ?? .timedOut
                group.cancelAll()
                return first
            }
        } catch let error as HeadlessClientError {
            throw error
        } catch {
            let partial = box.snapshot()
            if partial.needsApproval {
                return HeadlessAskResult(
                    chatID: created.id,
                    agentName: resolvedAgentName,
                    snippet: "",
                    needsApproval: true,
                    timedOut: false,
                    dialog: HeadlessAskResult.approvalNeededMessage
                )
            }
            let nsError = error as NSError
            if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorTimedOut {
                return HeadlessAskResult(
                    chatID: created.id,
                    agentName: resolvedAgentName,
                    snippet: HeadlessPlannerStreamOutcome.formatSnippet(partial.bestResponseText()),
                    needsApproval: false,
                    timedOut: true,
                    dialog: "\(resolvedAgentName) is still working — open PocketAgent to check."
                )
            }
            throw HeadlessClientError.networkUnavailable(error.localizedDescription)
        }

        let msgStatusCode: Int
        switch streamOutcome {
        case .timedOut:
            let partial = box.snapshot()
            if partial.needsApproval {
                return HeadlessAskResult(
                    chatID: created.id,
                    agentName: resolvedAgentName,
                    snippet: "",
                    needsApproval: true,
                    timedOut: false,
                    dialog: HeadlessAskResult.approvalNeededMessage
                )
            }
            return HeadlessAskResult(
                chatID: created.id,
                agentName: resolvedAgentName,
                snippet: HeadlessPlannerStreamOutcome.formatSnippet(partial.bestResponseText()),
                needsApproval: false,
                timedOut: true,
                dialog: "\(resolvedAgentName) is still working — open PocketAgent to check."
            )
        case .completed(let statusCode):
            msgStatusCode = statusCode
        }

        if msgStatusCode == 401 || msgStatusCode == 403 {
            throw HeadlessClientError.signedOut
        }
        guard (200...299).contains(msgStatusCode) else {
            throw HeadlessClientError.serverError(
                statusCode: msgStatusCode,
                message: "Pocket Agent could not process the request (HTTP \(msgStatusCode))."
            )
        }

        let outcome = box.snapshot()

        if outcome.needsApproval {
            return HeadlessAskResult(
                chatID: created.id,
                agentName: resolvedAgentName,
                snippet: "",
                needsApproval: true,
                timedOut: false,
                dialog: HeadlessAskResult.approvalNeededMessage
            )
        }

        let snippet = HeadlessPlannerStreamOutcome.formatSnippet(outcome.bestResponseText())
        if !snippet.isEmpty {
            return HeadlessAskResult(
                chatID: created.id,
                agentName: resolvedAgentName,
                snippet: snippet,
                needsApproval: false,
                timedOut: false,
                dialog: snippet
            )
        }
        if let err = outcome.errorNotice {
            return HeadlessAskResult(
                chatID: created.id,
                agentName: resolvedAgentName,
                snippet: "",
                needsApproval: false,
                timedOut: false,
                dialog: "Pocket Agent reported an error: \(HeadlessPlannerStreamOutcome.formatSnippet(err, maxCodePoints: 180))"
            )
        }
        return HeadlessAskResult(
            chatID: created.id,
            agentName: resolvedAgentName,
            snippet: "",
            needsApproval: false,
            timedOut: !outcome.turnComplete,
            dialog: outcome.turnComplete
                ? "\(resolvedAgentName) finished. Open PocketAgent to view details."
                : "\(resolvedAgentName) is still working — open PocketAgent to view the reply."
        )
    }

    // MARK: - Private Helpers

    private func requireAuthenticatedContext(
        profile: ServerProfile?
    ) async throws -> (ServerProfile, OriginGuard, String) {
        guard !lockChecker.isLockedForHeadlessExecution() else {
            throw HeadlessClientError.appLocked
        }
        guard let profile else {
            throw HeadlessClientError.notConfigured
        }
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            throw HeadlessClientError.invalidServerURL
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw HeadlessClientError.signedOut
        }
        return (profile, originGuard, cookieHeader)
    }

    private func resolveTargetHostID(
        profile: ServerProfile,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async -> String? {
        guard profile.kind == .hub else { return nil }
        let cached = hintsStore?.load(forProfileID: profile.id)
        if let lastHost = cached?.lastHostID, !lastHost.isEmpty {
            return lastHost
        }
        if let defaultCached = cached?.hosts.first(where: { $0.enabled && $0.isDefault })?.id
            ?? cached?.hosts.first(where: \.enabled)?.id {
            return defaultCached
        }
        guard let req = CaptureRequestBuilder.listHubHostsRequest(
            baseURLString: profile.urlString,
            cookieHeader: cookieHeader
        ),
              let (data, http) = try? await transport.data(for: req, originGuard: originGuard),
              (200...299).contains(http.statusCode) else {
            return nil
        }
        struct HostsEnv: Decodable { let hosts: [SharedHostHint] }
        let hosts = (try? JSONDecoder().decode(HostsEnv.self, from: data))?.hosts.filter(\.enabled) ?? []
        return hosts.first(where: \.isDefault)?.id ?? hosts.first?.id
    }

    private func resolveHostAndVault(
        profile: ServerProfile,
        explicitHostID: String? = nil,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async -> (hostID: String?, vaultID: String?) {
        let cached = hintsStore?.load(forProfileID: profile.id)
        let hostID: String?
        if let explicitHostID, profile.kind == .hub {
            hostID = explicitHostID
        } else {
            hostID = await resolveTargetHostID(
                profile: profile,
                originGuard: originGuard,
                cookieHeader: cookieHeader
            )
        }
        let cachedVaults = cached?.vaults(forHostID: hostID) ?? []
        if let lastVault = cached?.lastVaultID,
           cachedVaults.contains(where: { $0.id == lastVault }) {
            return (hostID, lastVault)
        }
        if let firstCached = cachedVaults.first?.id {
            return (hostID, firstCached)
        }
        // Fallback: query live vaults when no cached vault hint exists yet.
        guard let req = CaptureRequestBuilder.listVaultsRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ),
              let (data, http) = try? await transport.data(for: req, originGuard: originGuard),
              (200...299).contains(http.statusCode) else {
            return (hostID, nil)
        }
        struct VaultsEnv: Decodable { let vaults: [SharedVaultHint] }
        let vaults = (try? JSONDecoder().decode(VaultsEnv.self, from: data))?.vaults ?? []
        return (hostID, vaults.first?.id)
    }

    private struct PlannerWorkspaceSummary: Decodable {
        let id: String
        let name: String
        let isDefault: Bool?
    }

    private func resolvePlannerWorkspace(
        profile: ServerProfile,
        originGuard: OriginGuard,
        hostID: String?,
        requestedName: String?,
        cookieHeader: String
    ) async throws -> PlannerWorkspaceSummary? {
        let trimmedName = requestedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard let req = HeadlessRequestBuilder.listPlannerWorkspacesRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            if !trimmedName.isEmpty {
                throw HeadlessClientError.invalidServerURL
            }
            return nil
        }

        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: req, originGuard: originGuard)
        } catch let error as HeadlessClientError {
            throw error
        } catch {
            throw HeadlessClientError.networkUnavailable(error.localizedDescription)
        }

        if http.statusCode == 401 || http.statusCode == 403 {
            throw HeadlessClientError.signedOut
        }
        guard (200...299).contains(http.statusCode) else {
            if !trimmedName.isEmpty {
                throw HeadlessClientError.serverError(
                    statusCode: http.statusCode,
                    message: Self.extractErrorMessage(from: data) ?? "Could not list Pocket Agents."
                )
            }
            return nil
        }

        struct WorkspacesEnv: Decodable { let workspaces: [PlannerWorkspaceSummary] }
        let workspaces = (try? JSONDecoder().decode(WorkspacesEnv.self, from: data))?.workspaces ?? []

        if !trimmedName.isEmpty {
            let needle = trimmedName.lowercased()
            if let exact = workspaces.first(where: { $0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == needle }) {
                return exact
            }
            let prefixMatches = workspaces.filter { $0.name.lowercased().hasPrefix(needle) }
            if prefixMatches.count == 1 {
                return prefixMatches[0]
            }
            let containsMatches = workspaces.filter { $0.name.lowercased().contains(needle) }
            if containsMatches.count == 1 {
                return containsMatches[0]
            }
            throw HeadlessClientError.agentNotFound(trimmedName)
        }

        return workspaces.first(where: { $0.isDefault == true }) ?? workspaces.first
    }

    private func enqueueOfflineCapture(
        profile: ServerProfile,
        hostID: String?,
        vaultID: String,
        destination: HeadlessCaptureDestination,
        captureUUID: UUID,
        captureID: String,
        urlString: String?,
        text: String,
        now: Date
    ) throws -> HeadlessCaptureResult {
        guard let queueStore else {
            throw HeadlessClientError.networkUnavailable("PocketAgent server is unreachable.")
        }
        let draft = CaptureDraft(
            id: captureUUID,
            captureID: captureID,
            profileID: profile.id,
            hostID: hostID,
            vaultID: vaultID,
            destination: destination.captureDestination,
            urlString: urlString,
            text: text,
            originSerialized: profile.origin?.serialized,
            serverLabel: profile.name
        )
        switch queueStore.enqueue(draft, now: now) {
        case .enqueued(let item):
            return .queuedOffline(
                destination: destination,
                itemID: item.id,
                dialog: "Saved offline — will send to \(destination.displayName) when back online."
            )
        case .deduplicated(let item):
            return .queuedOffline(
                destination: destination,
                itemID: item.id,
                dialog: "Already queued offline for \(destination.displayName)."
            )
        case .rejected(let reason):
            throw HeadlessClientError.invalidInput(reason.errorDescription ?? "Could not queue offline capture.")
        }
    }

    private static func extractErrorMessage(from data: Data) -> String? {
        struct ErrorEnv: Decodable {
            struct Inner: Decodable { let message: String? }
            let error: Inner?
        }
        guard let parsed = try? JSONDecoder().decode(ErrorEnv.self, from: data),
              let msg = parsed.error?.message?.trimmingCharacters(in: .whitespacesAndNewlines),
              !msg.isEmpty else {
            return nil
        }
        return msg
    }
}

private enum AskStreamTaskOutcome: Sendable {
    case completed(statusCode: Int)
    case timedOut
}

private final class LockedStreamOutcome: @unchecked Sendable {
    private let lock = NSLock()
    private var outcome = HeadlessPlannerStreamOutcome()

    func consume(_ line: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return outcome.consumeSSELine(line)
    }

    func snapshot() -> HeadlessPlannerStreamOutcome {
        lock.lock()
        defer { lock.unlock() }
        return outcome
    }
}
