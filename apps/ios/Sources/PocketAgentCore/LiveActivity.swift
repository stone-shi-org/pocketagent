import Foundation

/// Activity kind matching `NativeLiveActivityKind` in `packages/protocol/src/push.ts`.
public enum LiveActivityKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case agent
    case ci
}

/// Lifecycle phase matching `NativeLiveActivityPhase` in `packages/protocol/src/push.ts`.
public enum LiveActivityPhase: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case queued
    case running
    case waitingApproval = "waiting_approval"
    case idle
    case completed
    case passed
    case failed
    case cancelled
    case noBuild = "no_build"

    public var isTerminal: Bool {
        switch self {
        case .completed, .passed, .failed, .cancelled, .noBuild:
            return true
        case .queued, .running, .waitingApproval, .idle:
            return false
        }
    }

    public var genericStatusLabel: String {
        switch self {
        case .queued:
            return "Build queued"
        case .running:
            return "Running"
        case .waitingApproval:
            return "Waiting for approval"
        case .idle:
            return "Waiting for input"
        case .completed:
            return "Turn complete"
        case .passed:
            return "Build passed"
        case .failed:
            return "Build failed"
        case .cancelled:
            return "Build cancelled"
        case .noBuild:
            return "No build detected"
        }
    }

    public var systemImage: String {
        switch self {
        case .queued:
            return "clock"
        case .running:
            return "bolt.fill"
        case .waitingApproval:
            return "exclamationmark.triangle.fill"
        case .idle:
            return "pause.circle"
        case .completed, .passed:
            return "checkmark.circle.fill"
        case .failed:
            return "xmark.circle.fill"
        case .cancelled, .noBuild:
            return "minus.circle"
        }
    }
}

/// Dynamic Live Activity `ContentState` matching `NativeLiveActivityContentState` in
/// `packages/protocol/src/push.ts` and `aps.content-state` sent by APNs.
///
/// Uses Unix epoch integer seconds (not `Date`) because ActivityKit decodes APNs
/// `content-state` with a default `JSONDecoder` (2001-01-01 reference date).
/// Strictly generic: never carries commands, diffs, prompts, titles, or file paths.
public struct LiveActivityContentState: Codable, Equatable, Hashable, Sendable {
    public let phase: LiveActivityPhase
    public let statusLabel: String
    public let pendingApprovals: Int
    public let progressPct: Int?
    public let startedAtEpochSec: Int?
    public let updatedAtEpochSec: Int

    public init(
        phase: LiveActivityPhase,
        statusLabel: String? = nil,
        pendingApprovals: Int = 0,
        progressPct: Int? = nil,
        startedAtEpochSec: Int? = nil,
        updatedAtEpochSec: Int = Int(Date().timeIntervalSince1970)
    ) {
        self.phase = phase
        let trimmed = statusLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.statusLabel = trimmed.isEmpty ? phase.genericStatusLabel : String(trimmed.prefix(64))
        self.pendingApprovals = max(0, min(999, pendingApprovals))
        self.progressPct = progressPct.map { max(0, min(100, $0)) }
        self.startedAtEpochSec = startedAtEpochSec.flatMap { $0 >= 0 ? $0 : nil }
        self.updatedAtEpochSec = max(0, updatedAtEpochSec)
    }

    public var startedDate: Date? {
        startedAtEpochSec.map { Date(timeIntervalSince1970: TimeInterval($0)) }
    }

    public var updatedDate: Date {
        Date(timeIntervalSince1970: TimeInterval(updatedAtEpochSec))
    }
}

/// Foundation-only mirror of static Live Activity attributes (kept on-device; never sent to APNs).
public struct LiveActivityAttributesData: Codable, Equatable, Hashable, Sendable {
    public let activityKind: LiveActivityKind
    public let targetID: String
    public let hostID: String?
    public let displayTitle: String
    public let deepLinkHash: String
    public let startedAtEpochSec: Int

    public init(
        activityKind: LiveActivityKind,
        targetID: String,
        hostID: String? = nil,
        displayTitle: String,
        deepLinkHash: String,
        startedAtEpochSec: Int = Int(Date().timeIntervalSince1970)
    ) {
        self.activityKind = activityKind
        self.targetID = targetID
        self.hostID = hostID
        self.displayTitle = displayTitle
        self.deepLinkHash = deepLinkHash
        self.startedAtEpochSec = max(0, startedAtEpochSec)
    }

    public var trackingKey: String {
        LiveActivityMapper.trackingKey(kind: activityKind, targetID: targetID, hostID: hostID)
    }
}

/// Validated `syncLiveActivity` payload received over the origin-scoped JS↔Swift bridge.
public struct LiveActivitySyncRequest: Codable, Equatable, Hashable, Sendable {
    public let activityKind: LiveActivityKind
    public let targetID: String
    public let hostID: String?
    public let displayTitle: String
    public let deepLinkHash: String
    public let phase: LiveActivityPhase
    public let pendingApprovals: Int
    public let progressPct: Int?
    public let startedAtEpochSec: Int?

    public init(
        activityKind: LiveActivityKind,
        targetID: String,
        hostID: String? = nil,
        displayTitle: String,
        deepLinkHash: String,
        phase: LiveActivityPhase,
        pendingApprovals: Int = 0,
        progressPct: Int? = nil,
        startedAtEpochSec: Int? = nil
    ) {
        self.activityKind = activityKind
        self.targetID = targetID
        self.hostID = hostID
        self.displayTitle = displayTitle
        self.deepLinkHash = deepLinkHash
        self.phase = phase
        self.pendingApprovals = max(0, min(999, pendingApprovals))
        self.progressPct = progressPct.map { max(0, min(100, $0)) }
        self.startedAtEpochSec = startedAtEpochSec.flatMap { $0 >= 0 ? $0 : nil }
    }
}

/// Validated `endLiveActivity` payload received over the origin-scoped JS↔Swift bridge.
public struct LiveActivityEndRequest: Codable, Equatable, Hashable, Sendable {
    public let activityKind: LiveActivityKind
    public let targetID: String
    public let hostID: String?
    public let phase: LiveActivityPhase?
    public let immediate: Bool

    public init(
        activityKind: LiveActivityKind,
        targetID: String,
        hostID: String? = nil,
        phase: LiveActivityPhase? = nil,
        immediate: Bool = false
    ) {
        self.activityKind = activityKind
        self.targetID = targetID
        self.hostID = hostID
        self.phase = phase
        self.immediate = immediate
    }
}

/// Wire body for `POST /api/push/native/live-activity/register`.
public struct LiveActivityRegisterRequest: Codable, Equatable, Sendable {
    public let platform: String
    public let pushToken: String
    public let activityKind: LiveActivityKind
    public let targetId: String
    public let hostId: String?
    public let environment: NativePushEnvironment
    public let bundleId: String
    public let relayUrl: String?

    public init(
        pushToken: String,
        activityKind: LiveActivityKind,
        targetID: String,
        hostID: String? = nil,
        environment: NativePushEnvironment,
        bundleID: String = NativePushConfig.defaultBundleID,
        relayURL: String? = nil
    ) {
        self.platform = "ios"
        self.pushToken = pushToken.lowercased()
        self.activityKind = activityKind
        self.targetId = targetID
        self.hostId = hostID
        self.environment = environment
        self.bundleId = bundleID
        self.relayUrl = relayURL
    }
}

/// Wire body for `POST /api/push/native/live-activity/unregister`.
public struct LiveActivityUnregisterRequest: Codable, Equatable, Sendable {
    public let platform: String
    public let pushToken: String

    public init(pushToken: String) {
        self.platform = "ios"
        self.pushToken = pushToken.lowercased()
    }
}

public enum LiveActivityConfig {
    public static let registerPath = "/api/push/native/live-activity/register"
    public static let unregisterPath = "/api/push/native/live-activity/unregister"
    public static let topicSuffix = ".push-type.liveactivity"
    public static let endDismissalDelaySeconds: TimeInterval = 300
    public static let maxDisplayTitleLength = 120
}

/// Pure mapping, validation, deep-link, and HTTP request builders for Live Activities.
public enum LiveActivityMapper {
    public static func trackingKey(kind: LiveActivityKind, targetID: String, hostID: String?) -> String {
        "\(kind.rawValue)|\(hostID ?? "")|\(targetID)"
    }

    public static func phase(fromCiBuildState raw: String) -> LiveActivityPhase? {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "waiting", "queued":
            return .queued
        case "running":
            return .running
        case "passed":
            return .passed
        case "failed":
            return .failed
        case "cancelled":
            return .cancelled
        case "no-build", "no_build":
            return .noBuild
        default:
            return nil
        }
    }

    public static func phase(fromAgentState raw: String, awaitingApproval: Bool = false) -> LiveActivityPhase {
        if awaitingApproval { return .waitingApproval }
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "approval", "waiting_approval", "waiting-approval":
            return .waitingApproval
        case "running", "busy", "resuming":
            return .running
        case "completed", "done", "turn-complete":
            return .completed
        default:
            return .idle
        }
    }

    public static func isValidOpaqueID(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.count <= 128, raw != ".", raw != ".." else { return false }
        return raw.unicodeScalars.allSatisfy { s in
            (s.value >= 0x30 && s.value <= 0x39)
                || (s.value >= 0x41 && s.value <= 0x5a)
                || (s.value >= 0x61 && s.value <= 0x7a)
                || s.value == 0x2e || s.value == 0x5f || s.value == 0x3a || s.value == 0x2d
        }
    }

    public static func sanitizeDisplayTitle(_ raw: String, fallbackKind: LiveActivityKind) -> String {
        let cleaned = raw
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\t", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else {
            return fallbackKind == .ci ? "CI Build" : "PocketAgent"
        }
        return String(cleaned.prefix(LiveActivityConfig.maxDisplayTitleLength))
    }

    public static func deepLinkURL(deepLinkHash: String, hostID: String? = nil) -> URL {
        let normalized = DeepLinkRouter.normalizeHashRoute(deepLinkHash) ?? "#/"
        var comps = URLComponents()
        comps.scheme = "pocketagent"
        comps.host = "open"
        var items = [URLQueryItem(name: "route", value: normalized)]
        if let hostID, isValidOpaqueID(hostID), DeepLinkRouter.extractHostID(from: normalized) == nil {
            items.append(URLQueryItem(name: "host", value: hostID))
        }
        comps.queryItems = items
        return comps.url ?? URL(string: "pocketagent://agents")!
    }

    public static func registerRequest(
        baseURLString: String,
        body: LiveActivityRegisterRequest,
        cookieHeader: String
    ) -> URLRequest? {
        makeJSONPost(
            baseURLString: baseURLString,
            path: LiveActivityConfig.registerPath,
            body: body,
            cookieHeader: cookieHeader
        )
    }

    public static func unregisterRequest(
        baseURLString: String,
        body: LiveActivityUnregisterRequest,
        cookieHeader: String
    ) -> URLRequest? {
        makeJSONPost(
            baseURLString: baseURLString,
            path: LiveActivityConfig.unregisterPath,
            body: body,
            cookieHeader: cookieHeader
        )
    }

    private static func makeJSONPost<T: Encodable>(
        baseURLString: String,
        path: String,
        body: T,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)"),
              let encoded = try? JSONEncoder().encode(body) else {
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
}
