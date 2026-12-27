import Combine
import Foundation

// MARK: - CI Build Log & Cron / Webhook Ops Models (PA-395, Strictly In-Memory)

public enum OpsCiBuildState: String, Codable, Equatable, Hashable, Sendable {
    case waiting
    case queued
    case running
    case passed
    case failed
    case cancelled
    case noBuild = "no-build"
    case unknown

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? ""
        self = OpsCiBuildState(rawValue: raw) ?? .unknown
    }

    public var displayLabel: String {
        switch self {
        case .waiting: return "Waiting"
        case .queued: return "Queued"
        case .running: return "Running"
        case .passed: return "Passed"
        case .failed: return "Failed"
        case .cancelled: return "Cancelled"
        case .noBuild: return "No Build"
        case .unknown: return "Unknown"
        }
    }
}

/// Summary row for an agent CI build watch (`GET [/api/hub]/api/ci/agent-builds`).
public struct OpsCiBuildWatchItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let watchID: String
    public let hostID: String?
    public let hostLabel: String?
    public let repoName: String
    public let branch: String
    public let sha: String
    public let state: OpsCiBuildState
    public let primaryBuildKey: String?
    public let primaryCiUrl: String?
    public let chatKind: String
    public let sessionID: String?
    public let conversationID: String?
    public let chatID: String?
    public let chatTitle: String
    public let chatRoute: String
    public let pushedAtMs: Int64
    public let startedAtMs: Int64?
    public let finishedAtMs: Int64?
    public let unseen: Bool

    public init(
        watchID: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        repoName: String,
        branch: String,
        sha: String,
        state: OpsCiBuildState,
        primaryBuildKey: String? = nil,
        primaryCiUrl: String? = nil,
        chatKind: String = "session",
        sessionID: String? = nil,
        conversationID: String? = nil,
        chatID: String? = nil,
        chatTitle: String = "",
        chatRoute: String = "#/",
        pushedAtMs: Int64 = 0,
        startedAtMs: Int64? = nil,
        finishedAtMs: Int64? = nil,
        unseen: Bool = false
    ) {
        self.id = "\(hostID ?? "local"):\(watchID)"
        self.watchID = watchID
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.repoName = repoName
        self.branch = branch
        self.sha = sha
        self.state = state
        self.primaryBuildKey = primaryBuildKey
        self.primaryCiUrl = primaryCiUrl
        self.chatKind = chatKind
        self.sessionID = sessionID
        self.conversationID = conversationID
        self.chatID = chatID
        self.chatTitle = chatTitle
        self.chatRoute = chatRoute
        self.pushedAtMs = pushedAtMs
        self.startedAtMs = startedAtMs
        self.finishedAtMs = finishedAtMs
        self.unseen = unseen
    }

    public var shortSha: String {
        String(sha.prefix(8))
    }

    public var logViewerRequest: CiLogViewerRequest {
        CiLogViewerRequest(
            watchID: watchID,
            hostID: hostID,
            hostLabel: hostLabel,
            repoName: repoName,
            branch: branch,
            buildKey: primaryBuildKey,
            state: state,
            chatRoute: chatRoute,
            sessionID: sessionID,
            chatID: chatID
        )
    }
}

/// Request identifying a CI build watch to inspect in `NativeCiLogView`.
public struct CiLogViewerRequest: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { "\(hostID ?? "local"):\(watchID):\(buildKey ?? "")" }
    public let watchID: String
    public let hostID: String?
    public let hostLabel: String?
    public let repoName: String
    public let branch: String
    public let buildKey: String?
    public let state: OpsCiBuildState
    public let chatRoute: String
    public let sessionID: String?
    public let chatID: String?

    public init(
        watchID: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        repoName: String,
        branch: String,
        buildKey: String? = nil,
        state: OpsCiBuildState = .failed,
        chatRoute: String = "#/",
        sessionID: String? = nil,
        chatID: String? = nil
    ) {
        self.watchID = watchID
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.repoName = repoName
        self.branch = branch
        self.buildKey = buildKey
        self.state = state
        self.chatRoute = chatRoute
        self.sessionID = sessionID
        self.chatID = chatID
    }
}

/// Wire response matching `CiBuildLogsResponse` from `GET /api/ci/agent-builds/:id/logs`.
public struct CiBuildLogsResponseDTO: Codable, Equatable, Sendable {
    public let watchId: String
    public let buildKey: String
    public let kind: String
    public let state: OpsCiBuildState
    public let repoName: String
    public let branch: String
    public let sha: String
    public let ciUrl: String?
    public let jobs: [String]
    public let logs: String
    public let truncated: Bool
    public let lineCount: Int
    public let byteCount: Int
    public let fetchedAt: Int64

    public init(
        watchId: String,
        buildKey: String,
        kind: String,
        state: OpsCiBuildState,
        repoName: String,
        branch: String,
        sha: String,
        ciUrl: String?,
        jobs: [String],
        logs: String,
        truncated: Bool,
        lineCount: Int,
        byteCount: Int,
        fetchedAt: Int64
    ) {
        self.watchId = watchId
        self.buildKey = buildKey
        self.kind = kind
        self.state = state
        self.repoName = repoName
        self.branch = branch
        self.sha = sha
        self.ciUrl = ciUrl
        self.jobs = jobs
        self.logs = logs
        self.truncated = truncated
        self.lineCount = lineCount
        self.byteCount = byteCount
        self.fetchedAt = fetchedAt
    }
}

/// Wire response matching `SendCiFailureResponse` from `POST /api/ci/agent-builds/:id/send-failure`.
public struct CiSendFailureOutcomeDTO: Codable, Equatable, Sendable {
    public let ok: Bool
    public let watchId: String
    public let buildKey: String
    public let chatKind: String
    public let sessionId: String?
    public let chatId: String?
    public let resumed: Bool
    public let delivery: String
    public let position: Int?
    public let truncated: Bool
    public let lineCount: Int
    public let byteCount: Int
    public let jobs: [String]

    public func targetHashRoute(hostID: String?) -> String {
        if chatKind == "planner", let chatId, !chatId.isEmpty {
            return FastPathRouteBuilder.plannerChatHash(chatID: chatId, hostID: hostID)
        }
        if let sessionId, !sessionId.isEmpty {
            return FastPathRouteBuilder.sessionHash(sessionID: sessionId, hostID: hostID)
        }
        return FastPathRouteBuilder.homeHash(hostID: hostID)
    }
}

// MARK: - CI Log Line Parsing, Error Jump & Excerpt Extraction

public enum CiLogLineSeverity: String, Equatable, Hashable, Sendable {
    case normal
    case warning
    case error
}

public struct CiLogLine: Identifiable, Equatable, Hashable, Sendable {
    public var id: Int { lineNumber }
    public let lineNumber: Int
    public let text: String
    public let severity: CiLogLineSeverity

    public init(lineNumber: Int, text: String, severity: CiLogLineSeverity) {
        self.lineNumber = lineNumber
        self.text = text
        self.severity = severity
    }
}

public enum CiLogAnalyzer {
    private static let errorNeedles: [String] = [
        "error:", "error ", "fatal:", "panic:", "fail ", "failed", "failure",
        "assertionerror", "typeerror", "referenceerror", "syntaxerror", "rangeerror",
        "exception", "traceback", "err!", "exit code ", "exited with code ",
        "command failed", "tsc exited", "npm err", "pnpm err", "✗", "✘", "× ",
    ]

    private static let warningNeedles: [String] = [
        "warn:", "warning:", "[warn]", "deprecated",
    ]

    public static func parseLines(from rawLogs: String) -> [CiLogLine] {
        guard !rawLogs.isEmpty else { return [] }
        let normalized = rawLogs.replacingOccurrences(of: "\r\n", with: "\n")
        return normalized.components(separatedBy: "\n").enumerated().map { idx, text in
            CiLogLine(
                lineNumber: idx + 1,
                text: text,
                severity: classifySeverity(text)
            )
        }
    }

    public static func classifySeverity(_ line: String) -> CiLogLineSeverity {
        let lower = line.lowercased()
        // Ignore benign "0 errors" / "0 failed" summary lines.
        if lower.contains("0 errors") || lower.contains("0 failed") || lower.contains("0 failures") {
            return .normal
        }
        for needle in errorNeedles where lower.contains(needle) {
            return .error
        }
        for needle in warningNeedles where lower.contains(needle) {
            return .warning
        }
        return .normal
    }

    public static func errorLineNumbers(in lines: [CiLogLine]) -> [Int] {
        lines.compactMap { $0.severity == .error ? $0.lineNumber : nil }
    }

    public static func filterLines(_ lines: [CiLogLine], query: String) -> [CiLogLine] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return lines }
        return lines.filter { $0.text.localizedCaseInsensitiveContains(trimmed) }
    }

    public static func extractExcerpt(
        lines: [CiLogLine],
        aroundLine: Int?,
        radius: Int = 8,
        maxChars: Int = 4_000
    ) -> String {
        guard !lines.isEmpty else { return "" }
        let selected: ArraySlice<CiLogLine>
        if let aroundLine, let centerIndex = lines.firstIndex(where: { $0.lineNumber == aroundLine }) {
            let start = max(0, centerIndex - max(0, radius))
            let end = min(lines.count - 1, centerIndex + max(0, radius))
            selected = lines[start...end]
        } else if let firstErrorIdx = lines.firstIndex(where: { $0.severity == .error }) {
            let start = max(0, firstErrorIdx - max(0, radius))
            let end = min(lines.count - 1, firstErrorIdx + max(0, radius))
            selected = lines[start...end]
        } else {
            let tailCount = min(lines.count, max(1, radius * 2 + 1))
            selected = lines[(lines.count - tailCount)...]
        }

        let joined = selected.map { "\($0.lineNumber): \($0.text)" }.joined(separator: "\n")
        if joined.count <= maxChars {
            return joined
        }
        return String(joined.prefix(max(16, maxChars - 1))) + "…"
    }
}

// MARK: - Cron Job & Webhook Ops Models (Zero Secrets)

/// Wire model matching `CronJob` in `packages/protocol/src/cron.ts`.
public struct OpsCronJobItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public var enabled: Bool
    public let cronExpr: String
    public let timeZone: String
    public let cwd: String
    public let workspaceLabel: String
    public let agent: String
    public let agentDisplayName: String
    public let docWorkspaceId: String?
    public let docWorkspaceName: String?
    public let worktreeMode: String
    public let model: String?
    public let skipPermissionsEnabled: Bool
    public let prompt: String
    public let overlapPolicy: String
    public let createdAt: Int64
    public let updatedAt: Int64
    public let nextRunAt: Int64?
    public let lastRunAt: Int64?
    public let lastError: String?
    public let lastRunStatus: String?

    public init(
        id: String,
        name: String,
        enabled: Bool,
        cronExpr: String,
        timeZone: String,
        cwd: String,
        workspaceLabel: String,
        agent: String,
        agentDisplayName: String,
        docWorkspaceId: String? = nil,
        docWorkspaceName: String? = nil,
        worktreeMode: String = "none",
        model: String? = nil,
        skipPermissionsEnabled: Bool = true,
        prompt: String = "",
        overlapPolicy: String = "skip",
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0,
        nextRunAt: Int64? = nil,
        lastRunAt: Int64? = nil,
        lastError: String? = nil,
        lastRunStatus: String? = nil
    ) {
        self.id = id
        self.name = name
        self.enabled = enabled
        self.cronExpr = cronExpr
        self.timeZone = timeZone
        self.cwd = cwd
        self.workspaceLabel = workspaceLabel
        self.agent = agent
        self.agentDisplayName = agentDisplayName
        self.docWorkspaceId = docWorkspaceId
        self.docWorkspaceName = docWorkspaceName
        self.worktreeMode = worktreeMode
        self.model = model
        self.skipPermissionsEnabled = skipPermissionsEnabled
        self.prompt = prompt
        self.overlapPolicy = overlapPolicy
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.nextRunAt = nextRunAt
        self.lastRunAt = lastRunAt
        self.lastError = lastError
        self.lastRunStatus = lastRunStatus
    }
}

/// Wire model matching `CronJobRun` in `packages/protocol/src/cron.ts`.
public struct OpsCronRunItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let jobId: String?
    public let jobName: String
    public let agent: String
    public let status: String
    public let trigger: String
    public let scheduledFor: Int64
    public let startedAt: Int64
    public let finishedAt: Int64?
    public let sessionId: String?
    public let agentSessionId: String?
    public let cwd: String?
    public let error: String?

    public init(
        id: String,
        jobId: String?,
        jobName: String,
        agent: String,
        status: String,
        trigger: String,
        scheduledFor: Int64,
        startedAt: Int64,
        finishedAt: Int64? = nil,
        sessionId: String? = nil,
        agentSessionId: String? = nil,
        cwd: String? = nil,
        error: String? = nil
    ) {
        self.id = id
        self.jobId = jobId
        self.jobName = jobName
        self.agent = agent
        self.status = status
        self.trigger = trigger
        self.scheduledFor = scheduledFor
        self.startedAt = startedAt
        self.finishedAt = finishedAt
        self.sessionId = sessionId
        self.agentSessionId = agentSessionId
        self.cwd = cwd
        self.error = error
    }

    /// Follows `docs/architecture/automation.md` and `CronJobEditorPage.openRun`:
    /// - For Pocket Agent / planner runs (`agent == "pocketagent"`, `agent.hasPrefix("pocket:")`,
    ///   or `sessionId` prefixed with `"planner_"`), the server records
    ///   `session_id = "planner_<chatId>"` and `agent_session_id = "<chatId>"`
    ///   (`apps/server/src/cron/index.ts`). Route to the unprefixed planner chat ID
    ///   (preferring `agentSessionId`, falling back to `sessionId` with `"planner_"` stripped).
    /// - For coding agent runs, prefer `sessionId`, fall back to `agentSessionId`, else `nil`.
    public func transcriptHashRoute(hostID: String?) -> String? {
        let trimmedSessionID = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedAgentSessionID = agentSessionId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let isPlannerRun = agent == "pocketagent"
            || agent.hasPrefix("pocket:")
            || (trimmedSessionID?.hasPrefix("planner_") ?? false)

        if isPlannerRun {
            let rawChatID: String?
            if let trimmedAgentSessionID, !trimmedAgentSessionID.isEmpty {
                rawChatID = trimmedAgentSessionID
            } else if let trimmedSessionID, !trimmedSessionID.isEmpty {
                rawChatID = trimmedSessionID
            } else {
                rawChatID = nil
            }
            if let rawChatID {
                let chatID = rawChatID.hasPrefix("planner_")
                    ? String(rawChatID.dropFirst("planner_".count))
                    : rawChatID
                if !chatID.isEmpty {
                    return FastPathRouteBuilder.plannerChatHash(chatID: chatID, hostID: hostID)
                }
            }
            return nil
        }

        if let trimmedSessionID, !trimmedSessionID.isEmpty {
            return FastPathRouteBuilder.sessionHash(sessionID: trimmedSessionID, hostID: hostID)
        }
        if let trimmedAgentSessionID, !trimmedAgentSessionID.isEmpty {
            return FastPathRouteBuilder.conversationHash(conversationID: trimmedAgentSessionID, hostID: hostID)
        }
        return nil
    }
}

public struct OpsWebhookDeliveryCounts: Codable, Equatable, Hashable, Sendable {
    public let total: Int
    public let ran: Int
    public let filtered: Int
    public let rejected: Int
    public let queued: Int

    public init(total: Int = 0, ran: Int = 0, filtered: Int = 0, rejected: Int = 0, queued: Int = 0) {
        self.total = total
        self.ran = ran
        self.filtered = filtered
        self.rejected = rejected
        self.queued = queued
    }
}

/// Strictly non-secret wire model matching `Webhook` in `packages/protocol/src/webhooks.ts`.
/// Deliberately omits all secret/token fields and has zero reveal/rotate APIs.
public struct OpsWebhookItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let slug: String
    public let enabled: Bool
    public let type: String
    public let deliveryPath: String
    public let authMode: String
    public let hasToken: Bool
    public let secretSetAt: Int64
    public let cwd: String
    public let workspaceLabel: String
    public let hostId: String?
    public let agent: String
    public let agentDisplayName: String
    public let worktreeMode: String
    public let model: String?
    public let skipPermissionsEnabled: Bool
    public let conversationMode: String
    public let overlapPolicy: String
    public let directoryPolicy: String
    public let maxConcurrent: Int
    public let lastDeliveryAt: Int64?
    public let lastDeliveryStatus: String?
    public let lastError: String?
    public let deliveryCounts: OpsWebhookDeliveryCounts

    public init(
        id: String,
        name: String,
        slug: String,
        enabled: Bool,
        type: String,
        deliveryPath: String,
        authMode: String,
        hasToken: Bool = false,
        secretSetAt: Int64 = 0,
        cwd: String = "",
        workspaceLabel: String = "",
        hostId: String? = nil,
        agent: String = "",
        agentDisplayName: String = "",
        worktreeMode: String = "none",
        model: String? = nil,
        skipPermissionsEnabled: Bool = false,
        conversationMode: String = "per-delivery",
        overlapPolicy: String = "skip",
        directoryPolicy: String = "queue",
        maxConcurrent: Int = 2,
        lastDeliveryAt: Int64? = nil,
        lastDeliveryStatus: String? = nil,
        lastError: String? = nil,
        deliveryCounts: OpsWebhookDeliveryCounts = OpsWebhookDeliveryCounts()
    ) {
        self.id = id
        self.name = name
        self.slug = slug
        self.enabled = enabled
        self.type = type
        self.deliveryPath = deliveryPath
        self.authMode = authMode
        self.hasToken = hasToken
        self.secretSetAt = secretSetAt
        self.cwd = cwd
        self.workspaceLabel = workspaceLabel
        self.hostId = hostId
        self.agent = agent
        self.agentDisplayName = agentDisplayName
        self.worktreeMode = worktreeMode
        self.model = model
        self.skipPermissionsEnabled = skipPermissionsEnabled
        self.conversationMode = conversationMode
        self.overlapPolicy = overlapPolicy
        self.directoryPolicy = directoryPolicy
        self.maxConcurrent = maxConcurrent
        self.lastDeliveryAt = lastDeliveryAt
        self.lastDeliveryStatus = lastDeliveryStatus
        self.lastError = lastError
        self.deliveryCounts = deliveryCounts
    }
}

/// Read-only webhook delivery history row (`GET /api/webhooks/:id/deliveries`).
public struct OpsWebhookDeliveryItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let webhookId: String?
    public let webhookName: String
    public let agent: String
    public let status: String
    public let trigger: String
    public let signatureState: String
    public let event: String?
    public let issueKey: String?
    public let projectKey: String?
    public let actor: String?
    public let reason: String?
    public let skipPermissionsEnabled: Bool
    public let receivedAt: Int64
    public let startedAt: Int64?
    public let finishedAt: Int64?
    public let sessionId: String?
    public let agentSessionId: String?
    public let plannerChatId: String?
    public let remoteHostId: String?
    public let error: String?

    public func transcriptHashRoute(defaultHostID: String?) -> String? {
        let effectiveHost = remoteHostId ?? defaultHostID
        if let plannerChatId, !plannerChatId.isEmpty {
            return FastPathRouteBuilder.plannerChatHash(chatID: plannerChatId, hostID: effectiveHost)
        }
        if let sessionId, !sessionId.isEmpty {
            return FastPathRouteBuilder.sessionHash(sessionID: sessionId, hostID: effectiveHost)
        }
        if let agentSessionId, !agentSessionId.isEmpty {
            return FastPathRouteBuilder.conversationHash(conversationID: agentSessionId, hostID: effectiveHost)
        }
        return nil
    }
}

// MARK: - Authenticated Request Builders (Zero Secret-Reveal Endpoints)

public enum NativeOpsError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case confirmationRequired
    case hostSelectionRequired
    case notConfigured
    case signedOut
    case notFound(String)
    case forbidden(String)
    case conflict(String)
    case serverError(statusCode: Int, message: String)
    case networkError(String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to view or manage CI builds, cron jobs, and webhooks."
        case .confirmationRequired:
            return "Explicit confirmation is required before triggering a manual job run."
        case .hostSelectionRequired:
            return "Select a Hub host to inspect or manage scheduled jobs and webhooks."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .signedOut:
            return "Sign in required to load CI builds and automation status."
        case .notFound(let msg):
            return msg.isEmpty ? "Requested build or job was not found." : msg
        case .forbidden(let msg):
            return msg.isEmpty ? "Operation not permitted." : msg
        case .conflict(let msg):
            return msg.isEmpty ? "Resource is not in a valid state for this action." : msg
        case .serverError(let code, let msg):
            return msg.isEmpty ? "Server returned HTTP \(code)." : msg
        case .networkError(let msg):
            return msg.isEmpty ? "Could not reach your PocketAgent server." : msg
        case .decodingError(let msg):
            return msg.isEmpty ? "Unexpected server response format." : msg
        }
    }
}

public enum NativeOpsRequestBuilder {
    public static func ciBuildsRequest(
        baseURLString: String,
        serverKind: ServerKind,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let path: String
        if serverKind == .hub && (hostID == nil || hostID?.isEmpty == true) {
            path = "/api/hub/ci/agent-builds"
        } else {
            let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
            path = "\(prefix)/api/ci/agent-builds"
        }
        return AttentionInboxRequestBuilder.getRequest(
            baseURLString: baseURLString,
            path: path,
            cookieHeader: cookieHeader
        )
    }

    public static func ciBuildLogsRequest(
        baseURLString: String,
        hostID: String?,
        watchID: String,
        buildKey: String? = nil,
        maxLines: Int = 200,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(watchID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encWatch = AttentionInboxRequestBuilder.encodeSegment(watchID)
        let clampedLines = max(1, min(500, maxLines))
        var query = "maxLines=\(clampedLines)"
        if let buildKey, !buildKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            query += "&buildKey=\(AttentionInboxRequestBuilder.encodeQueryValue(buildKey.trimmingCharacters(in: .whitespacesAndNewlines)))"
        }
        return AttentionInboxRequestBuilder.getRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/ci/agent-builds/\(encWatch)/logs?\(query)",
            cookieHeader: cookieHeader
        )
    }

    public static func sendCiFailureRequest(
        baseURLString: String,
        hostID: String?,
        watchID: String,
        buildKey: String? = nil,
        cookieHeader: String
    ) -> URLRequest? {
        AttentionInboxRequestBuilder.sendCIFailureRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            watchID: watchID,
            buildKey: buildKey,
            cookieHeader: cookieHeader
        )
    }

    public static func cronJobsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return AttentionInboxRequestBuilder.getRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/cron/jobs",
            cookieHeader: cookieHeader
        )
    }

    public static func cronJobRunsRequest(
        baseURLString: String,
        hostID: String?,
        jobID: String,
        limit: Int = 25,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(jobID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encJob = AttentionInboxRequestBuilder.encodeSegment(jobID)
        let clampedLimit = max(1, min(200, limit))
        return AttentionInboxRequestBuilder.getRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/cron/jobs/\(encJob)/runs?limit=\(clampedLimit)",
            cookieHeader: cookieHeader
        )
    }

    /// Minimal pause/resume PATCH body containing STRICTLY `{"enabled": <Bool>}`.
    /// Never modifies `skipPermissions` or any other job configuration field.
    public static func patchCronJobEnabledRequest(
        baseURLString: String,
        hostID: String?,
        jobID: String,
        enabled: Bool,
        cookieHeader: String
    ) -> URLRequest? {
        struct PatchEnabledBody: Encodable {
            let enabled: Bool
        }
        guard NativeChromeValidator.isValidOpaqueID(jobID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encJob = AttentionInboxRequestBuilder.encodeSegment(jobID)
        guard let url = URL(string: "\(normalized)\(prefix)/api/cron/jobs/\(encJob)"),
              let body = try? JSONEncoder().encode(PatchEnabledBody(enabled: enabled)) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "PATCH"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = body
        return req
    }

    public static func triggerCronJobRunRequest(
        baseURLString: String,
        hostID: String?,
        jobID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(jobID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encJob = AttentionInboxRequestBuilder.encodeSegment(jobID)
        guard let url = URL(string: "\(normalized)\(prefix)/api/cron/jobs/\(encJob)/run") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = Data("{}".utf8)
        return req
    }

    public static func webhooksRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return AttentionInboxRequestBuilder.getRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/webhooks",
            cookieHeader: cookieHeader
        )
    }

    public static func webhookDeliveriesRequest(
        baseURLString: String,
        hostID: String?,
        webhookID: String,
        limit: Int = 20,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeChromeValidator.isValidOpaqueID(webhookID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encID = AttentionInboxRequestBuilder.encodeSegment(webhookID)
        let clampedLimit = max(1, min(200, limit))
        return AttentionInboxRequestBuilder.getRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/webhooks/\(encID)/deliveries?limit=\(clampedLimit)",
            cookieHeader: cookieHeader
        )
    }
}

// MARK: - Service Protocol & Authenticated Client

public protocol NativeOpsService: Sendable {
    func fetchCiBuilds(profile: ServerProfile, hostID: String?) async throws -> [OpsCiBuildWatchItem]
    func fetchCiBuildLogs(
        profile: ServerProfile,
        hostID: String?,
        watchID: String,
        buildKey: String?,
        maxLines: Int
    ) async throws -> CiBuildLogsResponseDTO
    func sendCiFailureToAgent(
        profile: ServerProfile,
        hostID: String?,
        watchID: String,
        buildKey: String?
    ) async throws -> CiSendFailureOutcomeDTO
    func fetchCronJobs(profile: ServerProfile, hostID: String?) async throws -> [OpsCronJobItem]
    func fetchCronJobRuns(
        profile: ServerProfile,
        hostID: String?,
        jobID: String,
        limit: Int
    ) async throws -> [OpsCronRunItem]
    func setCronJobEnabled(
        profile: ServerProfile,
        hostID: String?,
        jobID: String,
        enabled: Bool
    ) async throws -> OpsCronJobItem
    func triggerCronJobRun(
        profile: ServerProfile,
        hostID: String?,
        jobID: String
    ) async throws -> OpsCronRunItem
    func fetchWebhooks(profile: ServerProfile, hostID: String?) async throws -> [OpsWebhookItem]
    func fetchWebhookDeliveries(
        profile: ServerProfile,
        hostID: String?,
        webhookID: String,
        limit: Int
    ) async throws -> [OpsWebhookDeliveryItem]
}

private struct OpsServerErrorDTO: Decodable {
    struct Body: Decodable {
        let code: String?
        let message: String?
    }
    let error: Body?
}

private struct OpsCiBuildWatchDTO: Decodable {
    let id: String
    let repoName: String
    let branch: String
    let sha: String
    let pushedAt: Int64
    let chatKind: String
    let sessionId: String?
    let conversationId: String?
    let chatId: String?
    let chatTitle: String
    let state: OpsCiBuildState
    let primaryBuildKey: String?
    let primaryCiUrl: String?
    let startedAt: Int64?
    let finishedAt: Int64?
    let unseen: Bool
    let hostId: String?
    let hostLabel: String?
    let label: String?
    let chatUrl: String?
}

private struct OpsCiBuildsListDTO: Decodable {
    let items: [OpsCiBuildWatchDTO]
}

private struct OpsCronJobListDTO: Decodable {
    let jobs: [OpsCronJobItem]
}

private struct OpsCronRunListDTO: Decodable {
    let runs: [OpsCronRunItem]
}

private struct OpsWebhookListDTO: Decodable {
    let webhooks: [OpsWebhookItem]
}

private struct OpsWebhookDeliveryListDTO: Decodable {
    let deliveries: [OpsWebhookDeliveryItem]
}

public final class NativeOpsClient: NativeOpsService, @unchecked Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func fetchCiBuilds(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [OpsCiBuildWatchItem] {
        let (normalized, originGuard, cookieHeader) = try await resolveAuthContext(for: profile)
        guard let req = NativeOpsRequestBuilder.ciBuildsRequest(
            baseURLString: normalized,
            serverKind: profile.kind,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeOpsError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)
        guard let decoded = try? JSONDecoder().decode(OpsCiBuildsListDTO.self, from: data) else {
            throw NativeOpsError.decodingError("Could not decode CI builds response.")
        }
        return decoded.items.map { item in
            let itemHost = item.hostId ?? hostID
            let route: String
            if let chatUrl = item.chatUrl,
               let normalizedRoute = DeepLinkRouter.normalizeHashRoute(chatUrl) {
                route = normalizedRoute
            } else if item.chatKind == "planner", let chatId = item.chatId {
                route = FastPathRouteBuilder.plannerChatHash(chatID: chatId, hostID: itemHost)
            } else if let sessionId = item.sessionId {
                route = FastPathRouteBuilder.sessionHash(sessionID: sessionId, hostID: itemHost)
            } else if let convId = item.conversationId {
                route = FastPathRouteBuilder.conversationHash(conversationID: convId, hostID: itemHost)
            } else {
                route = FastPathRouteBuilder.homeHash(hostID: itemHost)
            }
            return OpsCiBuildWatchItem(
                watchID: item.id,
                hostID: itemHost,
                hostLabel: item.hostLabel ?? item.label,
                repoName: item.repoName,
                branch: item.branch,
                sha: item.sha,
                state: item.state,
                primaryBuildKey: item.primaryBuildKey,
                primaryCiUrl: item.primaryCiUrl,
                chatKind: item.chatKind,
                sessionID: item.sessionId,
                conversationID: item.conversationId,
                chatID: item.chatId,
                chatTitle: item.chatTitle,
                chatRoute: route,
                pushedAtMs: item.pushedAt,
                startedAtMs: item.startedAt,
                finishedAtMs: item.finishedAt,
                unseen: item.unseen
            )
        }
    }

    public func fetchCiBuildLogs(
        profile: ServerProfile,
        hostID: String?,
        watchID: String,
        buildKey: String? = nil,
        maxLines: Int = 200
    ) async throws -> CiBuildLogsResponseDTO {
        let (normalized, originGuard, cookieHeader) = try await resolveAuthContext(for: profile)
        guard let req = NativeOpsRequestBuilder.ciBuildLogsRequest(
            baseURLString: normalized,
            hostID: hostID,
            watchID: watchID,
            buildKey: buildKey,
            maxLines: maxLines,
            cookieHeader: cookieHeader
        ) else {
            throw NativeOpsError.notFound("Invalid CI build identifier.")
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(CiBuildLogsResponseDTO.self, from: data)
        } catch {
            throw NativeOpsError.decodingError("Could not decode CI build logs response.")
        }
    }

    public func sendCiFailureToAgent(
        profile: ServerProfile,
        hostID: String?,
        watchID: String,
        buildKey: String? = nil
    ) async throws -> CiSendFailureOutcomeDTO {
        let (normalized, originGuard, cookieHeader) = try await resolveAuthContext(for: profile)
        guard let req = NativeOpsRequestBuilder.sendCiFailureRequest(
            baseURLString: normalized,
            hostID: hostID,
            watchID: watchID,
            buildKey: buildKey,
            cookieHeader: cookieHeader
        ) else {
            throw NativeOpsError.notFound("Invalid CI build identifier.")
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(CiSendFailureOutcomeDTO.self, from: data)
        } catch {
            throw NativeOpsError.decodingError("Could not decode send-failure response.")
        }
    }

    public func fetchCronJobs(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [OpsCronJobItem] {
        try requireExplicitHostIfHub(profile: profile, hostID: hostID)
        let (normalized, originGuard, cookieHeader) = try await resolveAuthContext(for: profile)
        guard let req = NativeOpsRequestBuilder.cronJobsRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeOpsError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(OpsCronJobListDTO.self, from: data).jobs
        } catch {
            throw NativeOpsError.decodingError("Could not decode scheduled jobs list.")
        }
    }

    public func fetchCronJobRuns(
        profile: ServerProfile,
        hostID: String?,
        jobID: String,
        limit: Int = 25
    ) async throws -> [OpsCronRunItem] {
        try requireExplicitHostIfHub(profile: profile, hostID: hostID)
        let (normalized, originGuard, cookieHeader) = try await resolveAuthContext(for: profile)
        guard let req = NativeOpsRequestBuilder.cronJobRunsRequest(
            baseURLString: normalized,
            hostID: hostID,
            jobID: jobID,
            limit: limit,
            cookieHeader: cookieHeader
        ) else {
            throw NativeOpsError.notFound("Invalid cron job identifier.")
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(OpsCronRunListDTO.self, from: data).runs
        } catch {
            throw NativeOpsError.decodingError("Could not decode cron run history.")
        }
    }

    public func setCronJobEnabled(
        profile: ServerProfile,
        hostID: String?,
        jobID: String,
        enabled: Bool
    ) async throws -> OpsCronJobItem {
        try requireExplicitHostIfHub(profile: profile, hostID: hostID)
        let (normalized, originGuard, cookieHeader) = try await resolveAuthContext(for: profile)
        guard let req = NativeOpsRequestBuilder.patchCronJobEnabledRequest(
            baseURLString: normalized,
            hostID: hostID,
            jobID: jobID,
            enabled: enabled,
            cookieHeader: cookieHeader
        ) else {
            throw NativeOpsError.notFound("Invalid cron job identifier.")
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(OpsCronJobItem.self, from: data)
        } catch {
            throw NativeOpsError.decodingError("Could not decode updated cron job.")
        }
    }

    public func triggerCronJobRun(
        profile: ServerProfile,
        hostID: String?,
        jobID: String
    ) async throws -> OpsCronRunItem {
        try requireExplicitHostIfHub(profile: profile, hostID: hostID)
        let (normalized, originGuard, cookieHeader) = try await resolveAuthContext(for: profile)
        guard let req = NativeOpsRequestBuilder.triggerCronJobRunRequest(
            baseURLString: normalized,
            hostID: hostID,
            jobID: jobID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeOpsError.notFound("Invalid cron job identifier.")
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(OpsCronRunItem.self, from: data)
        } catch {
            throw NativeOpsError.decodingError("Could not decode triggered cron run.")
        }
    }

    public func fetchWebhooks(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> [OpsWebhookItem] {
        try requireExplicitHostIfHub(profile: profile, hostID: hostID)
        let (normalized, originGuard, cookieHeader) = try await resolveAuthContext(for: profile)
        guard let req = NativeOpsRequestBuilder.webhooksRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeOpsError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(OpsWebhookListDTO.self, from: data).webhooks
        } catch {
            throw NativeOpsError.decodingError("Could not decode webhooks list.")
        }
    }

    public func fetchWebhookDeliveries(
        profile: ServerProfile,
        hostID: String?,
        webhookID: String,
        limit: Int = 20
    ) async throws -> [OpsWebhookDeliveryItem] {
        try requireExplicitHostIfHub(profile: profile, hostID: hostID)
        let (normalized, originGuard, cookieHeader) = try await resolveAuthContext(for: profile)
        guard let req = NativeOpsRequestBuilder.webhookDeliveriesRequest(
            baseURLString: normalized,
            hostID: hostID,
            webhookID: webhookID,
            limit: limit,
            cookieHeader: cookieHeader
        ) else {
            throw NativeOpsError.notFound("Invalid webhook identifier.")
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)
        do {
            return try JSONDecoder().decode(OpsWebhookDeliveryListDTO.self, from: data).deliveries
        } catch {
            throw NativeOpsError.decodingError("Could not decode webhook deliveries.")
        }
    }

    private func requireExplicitHostIfHub(profile: ServerProfile, hostID: String?) throws {
        if profile.kind == .hub {
            let trimmed = hostID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if trimmed.isEmpty {
                throw NativeOpsError.hostSelectionRequired
            }
        }
    }

    private func resolveAuthContext(
        for profile: ServerProfile
    ) async throws -> (normalized: String, originGuard: OriginGuard, cookieHeader: String) {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeOpsError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw NativeOpsError.signedOut
        }
        return (normalized, originGuard, cookieHeader)
    }

    private func perform(
        _ req: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.data(for: req, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            switch err {
            case .appLocked: throw NativeOpsError.appLocked
            case .signedOut: throw NativeOpsError.signedOut
            case .notConfigured, .invalidServerURL: throw NativeOpsError.notConfigured
            case .crossOriginRedirectRefused:
                throw NativeOpsError.forbidden("Refused unexpected cross-origin redirect.")
            case .serverError(let code, let msg):
                throw NativeOpsError.serverError(statusCode: code, message: msg)
            case .networkUnavailable(let msg):
                throw NativeOpsError.networkError(msg)
            default:
                throw NativeOpsError.networkError(err.localizedDescription)
            }
        } catch {
            throw NativeOpsError.networkError(error.localizedDescription)
        }
    }

    private func throwIfBadStatus(_ statusCode: Int, data: Data) throws {
        guard !(200...299).contains(statusCode) else { return }
        let envelope = try? JSONDecoder().decode(OpsServerErrorDTO.self, from: data)
        let message = envelope?.error?.message ?? ""
        switch statusCode {
        case 401: throw NativeOpsError.signedOut
        case 403: throw NativeOpsError.forbidden(message)
        case 404: throw NativeOpsError.notFound(message)
        case 409: throw NativeOpsError.conflict(message)
        default: throw NativeOpsError.serverError(statusCode: statusCode, message: message)
        }
    }
}

// MARK: - Strictly Memory-Only Stores (CI Log Viewer + Cron/Webhook Ops Console)

public enum CiLogSendFailureState: Equatable, Sendable {
    case idle
    case sending
    case sent(delivery: String, targetRoute: String)
    case failed(String)
}

/// Strictly memory-only store driving `NativeCiLogView` (PA-395).
/// Zero disk persistence; immediately wiped on dismiss, App Lock, logout, or server switch.
@MainActor
public final class NativeCiLogStore: ObservableObject {
    @Published public private(set) var response: CiBuildLogsResponseDTO?
    @Published public private(set) var lines: [CiLogLine] = []
    @Published public private(set) var errorLineNumbers: [Int] = []
    @Published public private(set) var activeErrorIndex: Int = 0
    @Published public var searchQuery: String = ""
    @Published public private(set) var isLoading: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var sendState: CiLogSendFailureState = .idle
    @Published public private(set) var isLocked: Bool = false

    private let service: NativeOpsService
    private var stateGeneration: UInt64 = 0

    public init(service: NativeOpsService) {
        self.service = service
    }

    public var filteredLines: [CiLogLine] {
        guard !isLocked else { return [] }
        return CiLogAnalyzer.filterLines(lines, query: searchQuery)
    }

    public var currentErrorLineNumber: Int? {
        guard !errorLineNumbers.isEmpty, errorLineNumbers.indices.contains(activeErrorIndex) else {
            return nil
        }
        return errorLineNumbers[activeErrorIndex]
    }

    @discardableResult
    public func jumpToNextError() -> Int? {
        guard !isLocked, !errorLineNumbers.isEmpty else { return nil }
        let line = errorLineNumbers[activeErrorIndex]
        activeErrorIndex = (activeErrorIndex + 1) % errorLineNumbers.count
        return line
    }

    public func copyableExcerpt(aroundLine: Int? = nil) -> String {
        guard !isLocked else { return "" }
        let source = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? lines
            : filteredLines
        return CiLogAnalyzer.extractExcerpt(lines: source, aroundLine: aroundLine ?? currentErrorLineNumber)
    }

    public func clearAll() {
        stateGeneration &+= 1
        response = nil
        lines = []
        errorLineNumbers = []
        activeErrorIndex = 0
        searchQuery = ""
        isLoading = false
        errorMessage = nil
        sendState = .idle
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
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

    public func load(
        profile: ServerProfile?,
        request: CiLogViewerRequest,
        maxLines: Int = 200
    ) async {
        guard AppLockPolicy.allowsCiLogViewerPresentation(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            errorMessage = NativeOpsError.notConfigured.errorDescription
            return
        }

        stateGeneration &+= 1
        let capturedGen = stateGeneration
        isLoading = true
        errorMessage = nil

        do {
            let result = try await service.fetchCiBuildLogs(
                profile: profile,
                hostID: request.hostID,
                watchID: request.watchID,
                buildKey: request.buildKey,
                maxLines: maxLines
            )
            guard stateGeneration == capturedGen, !isLocked else { return }
            let parsed = CiLogAnalyzer.parseLines(from: result.logs)
            response = result
            lines = parsed
            errorLineNumbers = CiLogAnalyzer.errorLineNumbers(in: parsed)
            activeErrorIndex = 0
            isLoading = false
            errorMessage = nil
        } catch {
            guard stateGeneration == capturedGen, !isLocked else { return }
            response = nil
            lines = []
            errorLineNumbers = []
            isLoading = false
            errorMessage = error.localizedDescription
        }
    }

    public func sendFailureToAgent(
        profile: ServerProfile?,
        request: CiLogViewerRequest,
        explicitUserAction: Bool
    ) async -> CiSendFailureOutcomeDTO? {
        guard explicitUserAction,
              AppLockPolicy.allowsOpsMutation(isLocked: isLocked),
              let profile else {
            return nil
        }
        let capturedGen = stateGeneration
        sendState = .sending
        do {
            let outcome = try await service.sendCiFailureToAgent(
                profile: profile,
                hostID: request.hostID,
                watchID: request.watchID,
                buildKey: response?.buildKey ?? request.buildKey
            )
            guard stateGeneration == capturedGen, !isLocked else { return nil }
            sendState = .sent(
                delivery: outcome.delivery,
                targetRoute: outcome.targetHashRoute(hostID: request.hostID)
            )
            return outcome
        } catch {
            guard stateGeneration == capturedGen, !isLocked else { return nil }
            sendState = .failed(error.localizedDescription)
            return nil
        }
    }
}

/// Strictly memory-only store driving `NativeCronWebhooksView` (PA-395).
/// Zero disk persistence; clears all jobs, run history, webhooks, deliveries, and
/// CI build lists immediately on dismiss, App Lock, logout, or server switch.
@MainActor
public final class NativeOpsConsoleStore: ObservableObject {
    @Published public private(set) var cronJobs: [OpsCronJobItem] = []
    @Published public private(set) var runsByJobID: [String: [OpsCronRunItem]] = [:]
    @Published public private(set) var loadingRunsJobIDs: Set<String> = []
    @Published public private(set) var mutatingJobIDs: Set<String> = []

    @Published public private(set) var webhooks: [OpsWebhookItem] = []
    @Published public private(set) var deliveriesByWebhookID: [String: [OpsWebhookDeliveryItem]] = [:]
    @Published public private(set) var loadingDeliveriesWebhookIDs: Set<String> = []

    @Published public private(set) var ciBuilds: [OpsCiBuildWatchItem] = []

    @Published public var searchQuery: String = ""
    @Published public private(set) var selectedHostID: String?
    @Published public private(set) var requiresHostSelection: Bool = false
    @Published public private(set) var isLoading: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var partialWarnings: [String] = []
    @Published public private(set) var actionFeedback: String?
    @Published public private(set) var isLocked: Bool = false

    private let service: NativeOpsService
    private var stateGeneration: UInt64 = 0

    public init(service: NativeOpsService) {
        self.service = service
    }

    /// Hub profiles do not host per-machine cron jobs or webhooks directly;
    /// require an explicit backend host ID before querying or mutating them.
    public static func requiresHostSelection(for profile: ServerProfile?, hostID: String?) -> Bool {
        guard let profile, profile.kind == .hub else { return false }
        let trimmed = hostID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty
    }

    private var normalizedQuery: String {
        searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    public var filteredCronJobs: [OpsCronJobItem] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return cronJobs }
        return cronJobs.filter { job in
            job.name.lowercased().contains(q)
                || job.cronExpr.lowercased().contains(q)
                || job.workspaceLabel.lowercased().contains(q)
                || job.agentDisplayName.lowercased().contains(q)
        }
    }

    public var filteredWebhooks: [OpsWebhookItem] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return webhooks }
        return webhooks.filter { hook in
            hook.name.lowercased().contains(q)
                || hook.slug.lowercased().contains(q)
                || hook.type.lowercased().contains(q)
                || hook.workspaceLabel.lowercased().contains(q)
        }
    }

    public var filteredCiBuilds: [OpsCiBuildWatchItem] {
        guard !isLocked else { return [] }
        let q = normalizedQuery
        guard !q.isEmpty else { return ciBuilds }
        return ciBuilds.filter { build in
            build.repoName.lowercased().contains(q)
                || build.branch.lowercased().contains(q)
                || (build.primaryBuildKey?.lowercased().contains(q) ?? false)
                || build.chatTitle.lowercased().contains(q)
        }
    }

    public func clearAll() {
        stateGeneration &+= 1
        cronJobs = []
        runsByJobID = [:]
        loadingRunsJobIDs = []
        mutatingJobIDs = []
        webhooks = []
        deliveriesByWebhookID = [:]
        loadingDeliveriesWebhookIDs = []
        ciBuilds = []
        searchQuery = ""
        requiresHostSelection = false
        isLoading = false
        errorMessage = nil
        partialWarnings = []
        actionFeedback = nil
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            clearAll()
        }
    }

    public func handleServerSwitched() {
        selectedHostID = nil
        clearAll()
    }

    public func handleServerDeleted() {
        selectedHostID = nil
        clearAll()
    }

    public func clearActionFeedback() {
        actionFeedback = nil
    }

    public func refresh(profile: ServerProfile?, hostID: String?) async {
        guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            errorMessage = NativeOpsError.notConfigured.errorDescription
            return
        }

        let trimmedHost = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveHostID = (trimmedHost?.isEmpty == false) ? trimmedHost : nil
        selectedHostID = effectiveHostID
        let needsHost = Self.requiresHostSelection(for: profile, hostID: effectiveHostID)
        requiresHostSelection = needsHost

        stateGeneration &+= 1
        let capturedGen = stateGeneration
        isLoading = true
        errorMessage = nil
        partialWarnings = []

        if needsHost {
            // Never hit Hub-local `/api/cron/jobs` or `/api/webhooks` when no
            // backend host is selected; still refresh Hub-aggregate CI builds.
            cronJobs = []
            runsByJobID = [:]
            webhooks = []
            deliveriesByWebhookID = [:]
            let buildsOutcome = await captureResult {
                try await self.service.fetchCiBuilds(profile: profile, hostID: nil)
            }
            guard stateGeneration == capturedGen, !isLocked else { return }
            switch buildsOutcome {
            case .success(let items):
                ciBuilds = items
                errorMessage = nil
            case .failure(let err):
                ciBuilds = []
                errorMessage = "CI builds: \(err.localizedDescription)"
            }
            isLoading = false
            return
        }

        async let jobsRes = captureResult { try await self.service.fetchCronJobs(profile: profile, hostID: effectiveHostID) }
        async let hooksRes = captureResult { try await self.service.fetchWebhooks(profile: profile, hostID: effectiveHostID) }
        async let buildsRes = captureResult { try await self.service.fetchCiBuilds(profile: profile, hostID: effectiveHostID) }

        let (jobsOutcome, hooksOutcome, buildsOutcome) = await (jobsRes, hooksRes, buildsRes)
        guard stateGeneration == capturedGen, !isLocked else { return }

        var warnings: [String] = []
        var anySucceeded = false

        switch jobsOutcome {
        case .success(let items):
            cronJobs = items
            anySucceeded = true
        case .failure(let err):
            cronJobs = []
            warnings.append("Cron jobs: \(err.localizedDescription)")
        }

        switch hooksOutcome {
        case .success(let items):
            webhooks = items
            anySucceeded = true
        case .failure(let err):
            webhooks = []
            warnings.append("Webhooks: \(err.localizedDescription)")
        }

        switch buildsOutcome {
        case .success(let items):
            ciBuilds = items
            anySucceeded = true
        case .failure(let err):
            ciBuilds = []
            warnings.append("CI builds: \(err.localizedDescription)")
        }

        isLoading = false
        if !anySucceeded, let first = warnings.first {
            errorMessage = first
            partialWarnings = Array(warnings.dropFirst())
        } else {
            errorMessage = nil
            partialWarnings = warnings
        }
    }

    public func loadRuns(forJobID jobID: String, profile: ServerProfile?) async {
        guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: isLocked),
              let profile,
              !Self.requiresHostSelection(for: profile, hostID: selectedHostID) else {
            return
        }
        let capturedGen = stateGeneration
        loadingRunsJobIDs.insert(jobID)
        do {
            let runs = try await service.fetchCronJobRuns(
                profile: profile,
                hostID: selectedHostID,
                jobID: jobID,
                limit: 25
            )
            guard stateGeneration == capturedGen, !isLocked else { return }
            runsByJobID[jobID] = runs
            loadingRunsJobIDs.remove(jobID)
        } catch {
            guard stateGeneration == capturedGen, !isLocked else { return }
            loadingRunsJobIDs.remove(jobID)
            actionFeedback = "Could not load run history: \(error.localizedDescription)"
        }
    }

    public func loadDeliveries(forWebhookID webhookID: String, profile: ServerProfile?) async {
        guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: isLocked),
              let profile,
              !Self.requiresHostSelection(for: profile, hostID: selectedHostID) else {
            return
        }
        let capturedGen = stateGeneration
        loadingDeliveriesWebhookIDs.insert(webhookID)
        do {
            let deliveries = try await service.fetchWebhookDeliveries(
                profile: profile,
                hostID: selectedHostID,
                webhookID: webhookID,
                limit: 20
            )
            guard stateGeneration == capturedGen, !isLocked else { return }
            deliveriesByWebhookID[webhookID] = deliveries
            loadingDeliveriesWebhookIDs.remove(webhookID)
        } catch {
            guard stateGeneration == capturedGen, !isLocked else { return }
            loadingDeliveriesWebhookIDs.remove(webhookID)
            actionFeedback = "Could not load deliveries: \(error.localizedDescription)"
        }
    }

    /// Pauses or resumes a scheduled job via `PATCH /api/cron/jobs/:id` with
    /// strictly `{"enabled": enabled}` — never mutating `skipPermissions`.
    @discardableResult
    public func toggleCronJobEnabled(
        jobID: String,
        enabled: Bool,
        profile: ServerProfile?
    ) async -> Bool {
        guard AppLockPolicy.allowsOpsMutation(isLocked: isLocked),
              let profile,
              !Self.requiresHostSelection(for: profile, hostID: selectedHostID) else {
            return false
        }
        let capturedGen = stateGeneration
        mutatingJobIDs.insert(jobID)
        do {
            let updated = try await service.setCronJobEnabled(
                profile: profile,
                hostID: selectedHostID,
                jobID: jobID,
                enabled: enabled
            )
            guard stateGeneration == capturedGen, !isLocked else { return false }
            mutatingJobIDs.remove(jobID)
            if let idx = cronJobs.firstIndex(where: { $0.id == jobID }) {
                cronJobs[idx] = updated
            }
            actionFeedback = updated.enabled ? "Resumed \"\(updated.name)\"." : "Paused \"\(updated.name)\"."
            return true
        } catch {
            guard stateGeneration == capturedGen, !isLocked else { return false }
            mutatingJobIDs.remove(jobID)
            actionFeedback = error.localizedDescription
            return false
        }
    }

    /// Triggers an immediate manual run via `POST /api/cron/jobs/:id/run`.
    /// Strictly refuses unless `explicitUserConfirmed == true` and unlocked.
    @discardableResult
    public func triggerManualCronRun(
        jobID: String,
        explicitUserConfirmed: Bool,
        profile: ServerProfile?
    ) async -> OpsCronRunItem? {
        guard explicitUserConfirmed,
              AppLockPolicy.allowsOpsMutation(isLocked: isLocked),
              let profile,
              !Self.requiresHostSelection(for: profile, hostID: selectedHostID) else {
            return nil
        }
        let capturedGen = stateGeneration
        mutatingJobIDs.insert(jobID)
        do {
            let run = try await service.triggerCronJobRun(
                profile: profile,
                hostID: selectedHostID,
                jobID: jobID
            )
            guard stateGeneration == capturedGen, !isLocked else { return nil }
            mutatingJobIDs.remove(jobID)
            var existing = runsByJobID[jobID] ?? []
            existing.removeAll { $0.id == run.id }
            existing.insert(run, at: 0)
            runsByJobID[jobID] = existing
            actionFeedback = "Triggered \"\(run.jobName)\" (\(run.status))."
            return run
        } catch {
            guard stateGeneration == capturedGen, !isLocked else { return nil }
            mutatingJobIDs.remove(jobID)
            actionFeedback = error.localizedDescription
            return nil
        }
    }

    private func captureResult<T: Sendable>(
        _ op: @Sendable () async throws -> T
    ) async -> Result<T, Error> {
        do {
            return .success(try await op())
        } catch {
            return .failure(error)
        }
    }
}
