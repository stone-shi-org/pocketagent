import Foundation

/// Constants shared between CoreSpotlight indexing (`PocketAgentUI`) and
/// Foundation-only deep-link parsing / tests (`PocketAgentCore`).
public enum SpotlightConstants {
    /// Matches Apple's `CSSearchableItemActionType` (`CoreSpotlight`).
    public static let searchableItemActionType = "com.apple.corespotlightitem"
    /// Matches Apple's `CSSearchableItemActivityIdentifier` (`CoreSpotlight`).
    public static let searchableItemActivityIdentifierKey = "kCSSearchableItemActivityIdentifier"
    /// Per-server Spotlight domain prefix: `com.shifamily.pocketagent.server.<serverId>`.
    public static let domainPrefix = "com.shifamily.pocketagent.server."
    /// UserDefaults key for the opt-in Spotlight toggle (strictly `false` by default).
    public static let enabledDefaultsKey = "com.shifamily.pocketagent.spotlight.enabled.v1"
    /// UserDefaults key tracking indexed server domain identifiers so disabling
    /// Spotlight can explicitly wipe every previously indexed domain.
    public static let trackedDomainsDefaultsKey = "com.shifamily.pocketagent.spotlight.domains.v1"
}

/// Hard caps and privacy bounds for on-device CoreSpotlight indexing.
public enum SpotlightLimits {
    public static let maxServerIDLength = 128
    public static let maxItemIDLength = 128
    public static let maxTitleLength = 120
    public static let maxRouteLength = 512
    public static let maxItemsPerSync = 100
}

/// Closed set of non-sensitive entity kinds allowed in on-device Spotlight search.
///
/// Only saved Server/Hub display names, recent Note titles, and Project/Workspace
/// names are indexed — never note bodies, transcripts, prompts, secrets, or terminal output.
public enum SpotlightItemKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case server
    case note
    case project
    case workspace

    /// Fixed generic category label used as Spotlight's `contentDescription` so
    /// no free-text snippet or body content is ever placed into the index.
    public var categoryDescription: String {
        switch self {
        case .server:
            return "PocketAgent Server"
        case .note:
            return "PocketAgent Note"
        case .project:
            return "PocketAgent Project"
        case .workspace:
            return "PocketAgent Workspace"
        }
    }
}

/// Single validated, strictly non-sensitive Spotlight entry (title + opaque hash route only).
public struct SpotlightItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let kind: SpotlightItemKind
    public let title: String
    public let route: String

    public init(
        id: String,
        kind: SpotlightItemKind,
        title: String,
        route: String
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.route = route
    }
}

/// Validated `syncSpotlightItems` bridge payload.
public struct SpotlightSyncRequest: Codable, Equatable, Hashable, Sendable {
    public let serverId: String
    public let items: [SpotlightItem]

    public init(serverId: String, items: [SpotlightItem]) {
        self.serverId = serverId
        self.items = items
    }
}

/// Parsed target extracted from a CoreSpotlight `CSSearchableItemActionType` `NSUserActivity`.
public struct SpotlightActivityTarget: Codable, Equatable, Hashable, Sendable {
    public let serverID: String
    public let route: String
    public let kind: SpotlightItemKind?
    public let itemID: String?

    public init(
        serverID: String,
        route: String,
        kind: SpotlightItemKind? = nil,
        itemID: String? = nil
    ) {
        self.serverID = serverID
        self.route = route
        self.kind = kind
        self.itemID = itemID
    }
}

/// Builds and parses per-server Spotlight domain identifiers and opaque item identifiers.
public enum SpotlightDomain {
    public static func identifier(forServerID serverID: String) -> String {
        "\(SpotlightConstants.domainPrefix)\(serverID)"
    }

    public static func identifier(forProfileID profileID: UUID) -> String {
        identifier(forServerID: profileID.uuidString.lowercased())
    }

    public static func uniqueIdentifier(serverID: String, item: SpotlightItem) -> String {
        var components = URLComponents()
        components.scheme = "pocketagent"
        components.host = "spotlight"
        components.queryItems = [
            URLQueryItem(name: "server", value: serverID),
            URLQueryItem(name: "kind", value: item.kind.rawValue),
            URLQueryItem(name: "item", value: item.id),
            URLQueryItem(name: "route", value: item.route),
        ]
        return components.string ?? "pocketagent://spotlight"
    }

    public static func parseActivityIdentifier(_ identifier: String) -> SpotlightActivityTarget? {
        let trimmed = identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let url = URL(string: trimmed),
              url.scheme?.lowercased() == "pocketagent",
              url.host?.lowercased() == "spotlight",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let queryItems = components.queryItems else {
            return nil
        }

        func value(for name: String) -> String? {
            guard let raw = queryItems.first(where: { $0.name == name })?.value else { return nil }
            let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return clean.isEmpty ? nil : clean
        }

        guard let serverID = value(for: "server"),
              SpotlightRequestValidator.isValidServerID(serverID),
              let rawRoute = value(for: "route"),
              rawRoute.count <= SpotlightLimits.maxRouteLength,
              rawRoute.utf8.count <= SpotlightLimits.maxRouteLength,
              let normalizedRoute = DeepLinkRouter.normalizeHashRoute(rawRoute),
              normalizedRoute.count <= SpotlightLimits.maxRouteLength,
              normalizedRoute.utf8.count <= SpotlightLimits.maxRouteLength,
              !SpotlightRequestValidator.containsSensitiveQueryParameter(normalizedRoute) else {
            return nil
        }

        let kind = value(for: "kind").flatMap(SpotlightItemKind.init(rawValue:))
        let itemID = value(for: "item").flatMap { SpotlightRequestValidator.isValidItemID($0) ? $0 : nil }

        return SpotlightActivityTarget(
            serverID: serverID,
            route: normalizedRoute,
            kind: kind,
            itemID: itemID
        )
    }
}

/// Strictly validates `syncSpotlightItems` payloads, rejecting extra/sensitive fields
/// (note bodies, transcripts, prompts, secrets, terminal output), oversized arrays,
/// unsafe routes, and secret-like strings.
public enum SpotlightRequestValidator {
    public static let allowedTopLevelKeys: Set<String> = [
        "type",
        "serverId",
        "items",
    ]

    public static let allowedItemKeys: Set<String> = [
        "id",
        "kind",
        "title",
        "route",
    ]

    private static let sensitiveCredentialPrefixes = [
        "pah_",
        "pam_",
        "pan_",
        "phm_",
        "pax_",
        "pab_",
        "pad_",
    ]

    private static let sensitiveQueryParamNames: Set<String> = [
        "token",
        "secret",
        "password",
        "passwd",
        "apikey",
        "api_key",
        "auth",
        "authorization",
        "cookie",
        "session",
        "sid",
    ]

    public static func isValidServerID(_ value: String) -> Bool {
        guard !value.isEmpty,
              value.utf8.count <= SpotlightLimits.maxServerIDLength,
              !value.contains("..") else {
            return false
        }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "_" || scalar == "." || scalar == "-"
        }
    }

    public static func isValidItemID(_ value: String) -> Bool {
        guard !value.isEmpty,
              value.utf8.count <= SpotlightLimits.maxItemIDLength,
              !value.contains("..") else {
            return false
        }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar >= "A" && scalar <= "Z")
                || (scalar >= "a" && scalar <= "z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "_" || scalar == "." || scalar == ":" || scalar == "-" || scalar == "/"
        }
    }

    /// Rejects titles containing control characters, newlines (multi-line bodies),
    /// or recognizable PocketAgent / PEM / Bearer secrets.
    public static func normalizeTitle(_ raw: String) throws -> String {
        guard raw.rangeOfCharacter(from: .controlCharacters) == nil,
              raw.rangeOfCharacter(from: .newlines) == nil else {
            throw BridgeMessageError.invalidField("title")
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= SpotlightLimits.maxTitleLength else {
            throw BridgeMessageError.invalidField("title")
        }
        guard !looksLikeSecret(trimmed) else {
            throw BridgeMessageError.invalidField("title")
        }
        return trimmed
    }

    public static func looksLikeSecret(_ text: String) -> Bool {
        let lower = text.lowercased()
        if lower.contains("-----begin ") || lower.contains("bearer ") {
            return true
        }
        let tokens = text.split { ch in
            ch.isWhitespace || ch == "=" || ch == ":" || ch == "\"" || ch == "'" || ch == "(" || ch == ")"
        }
        for token in tokens {
            let s = String(token)
            let sLower = s.lowercased()
            for prefix in sensitiveCredentialPrefixes where sLower.hasPrefix(prefix) && s.count >= 12 {
                return true
            }
            if (sLower.hasPrefix("sk-") || sLower.hasPrefix("ghp_") || sLower.hasPrefix("xoxb-")) && s.count >= 20 {
                return true
            }
        }
        return false
    }

    public static func containsSensitiveQueryParameter(_ route: String) -> Bool {
        guard let qIndex = route.firstIndex(of: "?") else { return false }
        let query = String(route[route.index(after: qIndex)...])
        for pair in query.split(separator: "&") {
            let name = pair.split(separator: "=", maxSplits: 1).first.map(String.init) ?? ""
            if sensitiveQueryParamNames.contains(name.lowercased()) {
                return true
            }
        }
        return false
    }

    /// Parses and validates a `syncSpotlightItems` JSON dictionary.
    ///
    /// - Rejects envelope/structural violations: disallowed extra keys at either
    ///   envelope or item level (such as `body`, `content`, `transcript`, `prompt`,
    ///   `secret`, `token`, `terminalOutput`), invalid `serverId`, non-array `items`,
    ///   `items.count > maxItemsPerSync`, or non-dictionary item entries.
    /// - Skips individual items whose values fail validation (oversized `> 512`-char
    ///   routes, secret-like or multi-line titles, unknown kinds, invalid IDs, or
    ///   unsafe/sensitive-query routes) so one bad entry never discards valid sibling
    ///   items in the same batch.
    public static func decodeRequest(from rawJSON: [String: Any]) throws -> SpotlightSyncRequest {
        for key in rawJSON.keys.sorted() where !allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }

        guard let rawServerID = rawJSON["serverId"] as? String else {
            throw BridgeMessageError.invalidField("serverId")
        }
        let serverID = rawServerID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidServerID(serverID) else {
            throw BridgeMessageError.invalidField("serverId")
        }

        guard let rawItems = rawJSON["items"] as? [Any] else {
            throw BridgeMessageError.invalidField("items")
        }
        guard rawItems.count <= SpotlightLimits.maxItemsPerSync else {
            throw BridgeMessageError.invalidField("items")
        }

        var validated: [SpotlightItem] = []
        validated.reserveCapacity(rawItems.count)
        var seenIDs = Set<String>()

        for entry in rawItems {
            guard let itemDict = entry as? [String: Any] else {
                throw BridgeMessageError.invalidField("items")
            }
            for key in itemDict.keys.sorted() where !allowedItemKeys.contains(key) {
                throw BridgeMessageError.disallowedField(key)
            }

            guard let rawID = itemDict["id"] as? String else {
                continue
            }
            let itemID = rawID.trimmingCharacters(in: .whitespacesAndNewlines)
            guard isValidItemID(itemID) else {
                continue
            }

            guard let rawKind = itemDict["kind"] as? String,
                  let kind = SpotlightItemKind(rawValue: rawKind) else {
                continue
            }

            guard let rawTitle = itemDict["title"] as? String,
                  let title = try? normalizeTitle(rawTitle) else {
                continue
            }

            guard let rawRoute = itemDict["route"] as? String else {
                continue
            }
            let trimmedRoute = rawRoute.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedRoute.isEmpty,
                  trimmedRoute.count <= SpotlightLimits.maxRouteLength,
                  trimmedRoute.utf8.count <= SpotlightLimits.maxRouteLength,
                  let normalizedRoute = DeepLinkRouter.normalizeHashRoute(trimmedRoute),
                  normalizedRoute.count <= SpotlightLimits.maxRouteLength,
                  normalizedRoute.utf8.count <= SpotlightLimits.maxRouteLength,
                  !containsSensitiveQueryParameter(normalizedRoute) else {
                continue
            }

            if seenIDs.insert(itemID).inserted {
                validated.append(SpotlightItem(
                    id: itemID,
                    kind: kind,
                    title: title,
                    route: normalizedRoute
                ))
            }
        }

        return SpotlightSyncRequest(serverId: serverID, items: validated)
    }
}

/// Reason attached to `pocketagent:native-spotlight-resync` events dispatched to the
/// web app once Spotlight is enabled and App Lock is unlocked.
public enum SpotlightResyncReason: String, Codable, Equatable, Hashable, Sendable {
    case enabled
    case unlocked
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-spotlight-resync')`.
public struct SpotlightResyncEventPayload: Codable, Equatable, Sendable {
    public let reason: SpotlightResyncReason

    public init(reason: SpotlightResyncReason) {
        self.reason = reason
    }
}

/// Single buffered per-server `SpotlightSyncRequest` drained when Spotlight becomes ready.
public struct SpotlightPendingFlush: Equatable, Sendable {
    public let serverID: String
    public let request: SpotlightSyncRequest

    public init(serverID: String, request: SpotlightSyncRequest) {
        self.serverID = serverID
        self.request = request
    }
}

/// Result of toggling opt-in Spotlight indexing in `SpotlightSyncState`.
public struct SpotlightToggleTransition: Equatable, Sendable {
    public let shouldWipeAll: Bool
    public let flushed: [SpotlightPendingFlush]
    public let shouldRequestWebResync: Bool

    public init(
        shouldWipeAll: Bool,
        flushed: [SpotlightPendingFlush],
        shouldRequestWebResync: Bool
    ) {
        self.shouldWipeAll = shouldWipeAll
        self.flushed = flushed
        self.shouldRequestWebResync = shouldRequestWebResync
    }
}

/// Result of an App Lock state transition in `SpotlightSyncState`.
public struct SpotlightLockTransition: Equatable, Sendable {
    public let shouldSyncServerProfiles: Bool
    public let flushed: [SpotlightPendingFlush]
    public let shouldRequestWebResync: Bool

    public init(
        shouldSyncServerProfiles: Bool,
        flushed: [SpotlightPendingFlush],
        shouldRequestWebResync: Bool
    ) {
        self.shouldSyncServerProfiles = shouldSyncServerProfiles
        self.flushed = flushed
        self.shouldRequestWebResync = shouldRequestWebResync
    }
}

/// Pure, Foundation-only, strictly in-memory state machine governing opt-in
/// Spotlight indexing, App Lock deferral, per-server latest-wins pending sync
/// buffering (never persisted), and logout / toggle-off / server-switch / deletion
/// invalidation.
public struct SpotlightSyncState: Equatable, Sendable {
    public static let maxBufferedServers = 16

    public private(set) var isEnabled: Bool
    public private(set) var isLocked: Bool
    public private(set) var loggedOutServerIDs: Set<String>

    private var pendingRequestsByServer: [String: SpotlightSyncRequest]
    private var pendingServerOrder: [String]

    public init(isEnabled: Bool = false, isLocked: Bool = false) {
        self.isEnabled = isEnabled
        self.isLocked = isLocked
        self.loggedOutServerIDs = []
        self.pendingRequestsByServer = [:]
        self.pendingServerOrder = []
    }

    public var pendingServerCount: Int {
        pendingRequestsByServer.count
    }

    public func pendingRequest(forServerID serverID: String) -> SpotlightSyncRequest? {
        pendingRequestsByServer[serverID.lowercased()]
    }

    /// True iff saved server display names may be indexed for `serverID` right now.
    /// Respects the opt-in toggle, App Lock, and per-server logout state so later
    /// edits to the server list never re-index a logged-out server or index while locked.
    public func canIndexServerProfile(serverID: String) -> Bool {
        isEnabled && !isLocked && !loggedOutServerIDs.contains(serverID.lowercased())
    }

    /// Handles an incoming validated `syncSpotlightItems` message from the web app.
    ///
    /// - Returns the request to index immediately when enabled, unlocked, and not logged out.
    /// - Returns `nil` and buffers the latest request in memory when disabled or locked
    ///   (so enabling the toggle or unlocking applies it immediately without dropping it).
    /// - Drops the request without buffering when the server is logged out.
    public mutating func receiveWebSync(
        _ request: SpotlightSyncRequest,
        forServerID serverID: String
    ) -> SpotlightSyncRequest? {
        let key = serverID.lowercased()
        guard !loggedOutServerIDs.contains(key) else {
            return nil
        }
        if isEnabled && !isLocked {
            removePending(forNormalizedServerID: key)
            return request
        }
        storePending(request, forNormalizedServerID: key)
        return nil
    }

    /// Buffers a `syncSpotlightItems` request deferred by `AppLockPolicy` while locked.
    /// Never indexes immediately, and drops the request if the server is logged out.
    public mutating func deferWebSync(
        _ request: SpotlightSyncRequest,
        forServerID serverID: String
    ) {
        let key = serverID.lowercased()
        guard !loggedOutServerIDs.contains(key) else {
            return
        }
        storePending(request, forNormalizedServerID: key)
    }

    /// Applies an opt-in toggle change.
    ///
    /// - Disabling clears every buffered pending request and signals an immediate full wipe.
    /// - Enabling while locked keeps pending requests buffered until unlock (zero indexing).
    /// - Enabling while unlocked drains buffered requests and signals a web resync event.
    public mutating func setEnabled(
        _ enabled: Bool,
        isLocked lockedOverride: Bool? = nil
    ) -> SpotlightToggleTransition {
        if let lockedOverride {
            isLocked = lockedOverride
        }
        isEnabled = enabled
        if !enabled {
            pendingRequestsByServer.removeAll()
            pendingServerOrder.removeAll()
            return SpotlightToggleTransition(
                shouldWipeAll: true,
                flushed: [],
                shouldRequestWebResync: false
            )
        }
        guard !isLocked else {
            return SpotlightToggleTransition(
                shouldWipeAll: false,
                flushed: [],
                shouldRequestWebResync: false
            )
        }
        let flushed = drainPending()
        return SpotlightToggleTransition(
            shouldWipeAll: false,
            flushed: flushed,
            shouldRequestWebResync: true
        )
    }

    /// Applies an App Lock state transition.
    ///
    /// Never indexes while locked; on unlock when enabled, drains buffered requests
    /// and signals server-profile sync + web resync.
    public mutating func setLocked(_ locked: Bool) -> SpotlightLockTransition {
        let wasLocked = isLocked
        isLocked = locked
        guard !locked, isEnabled else {
            return SpotlightLockTransition(
                shouldSyncServerProfiles: false,
                flushed: [],
                shouldRequestWebResync: false
            )
        }
        let flushed = drainPending()
        let shouldResync = wasLocked || !flushed.isEmpty
        return SpotlightLockTransition(
            shouldSyncServerProfiles: true,
            flushed: flushed,
            shouldRequestWebResync: shouldResync
        )
    }

    /// Marks a server authenticated again and returns whether its server display name
    /// can be indexed right now.
    public mutating func handleLogin(serverID: String) -> Bool {
        let key = serverID.lowercased()
        loggedOutServerIDs.remove(key)
        return canIndexServerProfile(serverID: key)
    }

    /// Marks a server logged out and clears any buffered pending sync for it.
    public mutating func handleLogout(serverID: String) {
        let key = serverID.lowercased()
        loggedOutServerIDs.insert(key)
        removePending(forNormalizedServerID: key)
    }

    /// Clears any buffered pending sync belonging to a server being switched away from.
    public mutating func handleServerSwitched(fromServerID serverID: String) {
        removePending(forNormalizedServerID: serverID.lowercased())
    }

    /// Clears buffered pending sync and logout bookkeeping for a deleted server.
    public mutating func handleServerDeleted(serverID: String) {
        let key = serverID.lowercased()
        loggedOutServerIDs.remove(key)
        removePending(forNormalizedServerID: key)
    }

    private mutating func storePending(
        _ request: SpotlightSyncRequest,
        forNormalizedServerID key: String
    ) {
        pendingRequestsByServer[key] = request
        pendingServerOrder.removeAll { $0 == key }
        pendingServerOrder.append(key)
        while pendingServerOrder.count > Self.maxBufferedServers {
            let evicted = pendingServerOrder.removeFirst()
            pendingRequestsByServer.removeValue(forKey: evicted)
        }
    }

    private mutating func removePending(forNormalizedServerID key: String) {
        pendingRequestsByServer.removeValue(forKey: key)
        pendingServerOrder.removeAll { $0 == key }
    }

    private mutating func drainPending() -> [SpotlightPendingFlush] {
        var result: [SpotlightPendingFlush] = []
        result.reserveCapacity(pendingServerOrder.count)
        for key in pendingServerOrder {
            guard !loggedOutServerIDs.contains(key),
                  let request = pendingRequestsByServer[key] else {
                continue
            }
            result.append(SpotlightPendingFlush(serverID: key, request: request))
        }
        pendingRequestsByServer.removeAll()
        pendingServerOrder.removeAll()
        return result
    }
}
