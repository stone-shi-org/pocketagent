import Foundation

/// Hard privacy and memory bounds for the native `⌘K` Command Palette (`PA-352`).
///
/// The command palette index lives strictly in memory (never written to disk,
/// `UserDefaults`, or App Group containers) and carries only non-sensitive titles,
/// closed-enum kinds, optional short labels, and opaque hash routes.
public enum CommandPaletteLimits {
    public static let maxServerIDLength = 128
    public static let maxItemIDLength = 128
    public static let maxTitleLength = 120
    public static let maxSubtitleLength = 80
    public static let maxRouteLength = 512
    public static let maxItemsPerSync = 150
    public static let maxBufferedServers = 16
    public static let maxDisplayedResults = 40
    public static let maxQueryLength = 120
}

/// Closed set of entity kinds supported by `syncCommandPaletteIndex` and
/// the native `⌘K` Command Palette.
public enum CommandPaletteItemKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case server
    case host
    case session
    case note
    case agent
    case action

    public var displayLabel: String {
        switch self {
        case .server: return "Server"
        case .host: return "Host"
        case .session: return "Session"
        case .note: return "Note"
        case .agent: return "Pocket Agent"
        case .action: return "Action"
        }
    }

    public var systemImage: String {
        switch self {
        case .server: return "server.rack"
        case .host: return "desktopcomputer"
        case .session: return "terminal"
        case .note: return "doc.text"
        case .agent: return "sparkles"
        case .action: return "bolt.fill"
        }
    }

    /// Base tie-break priority when fuzzy match scores are equal (lower = earlier).
    public var defaultPriority: Int {
        switch self {
        case .action: return 0
        case .server: return 1
        case .host: return 2
        case .session: return 3
        case .note: return 4
        case .agent: return 5
        }
    }
}

/// Native quick actions built directly into the `⌘K` Command Palette.
public enum CommandPaletteBuiltInAction: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case globalSearch = "global-search"
    case quickCapture = "quick-capture"
    case switchServer = "switch-server"
    case newWindow = "new-window"
    case openApprovals = "open-approvals"
    case openOfflineReader = "open-offline-reader"

    public var itemID: String {
        "builtin:\(rawValue)"
    }

    public var title: String {
        switch self {
        case .globalSearch: return "Search all transcripts & notes…"
        case .quickCapture: return "Quick Capture"
        case .switchServer: return "Switch Server"
        case .newWindow: return "New iPad Window"
        case .openApprovals: return "Open Approvals"
        case .openOfflineReader: return "Open Offline Reader"
        }
    }

    public var subtitle: String {
        switch self {
        case .globalSearch: return "Full-text search Fleet chat transcripts & Notes vaults (⌘⇧F)"
        case .quickCapture: return "Capture a note, clip, or voice memo"
        case .switchServer: return "Switch PocketAgent server or settings"
        case .newWindow: return "Open another PocketAgent window"
        case .openApprovals: return "Review running agents and pending approvals"
        case .openOfflineReader: return "Read cached notes and study lessons offline"
        }
    }

    public var systemImage: String {
        switch self {
        case .globalSearch: return "magnifyingglass.circle.fill"
        case .quickCapture: return "plus.circle.fill"
        case .switchServer: return "server.rack"
        case .newWindow: return "macwindow.badge.plus"
        case .openApprovals: return "checkmark.shield"
        case .openOfflineReader: return "book.closed"
        }
    }

    public var supportsOpenInNewWindow: Bool {
        switch self {
        case .openApprovals:
            return true
        case .globalSearch, .quickCapture, .switchServer, .newWindow, .openOfflineReader:
            return false
        }
    }
}

/// Single validated, non-sensitive command palette entry (title + opaque route only).
public struct CommandPaletteItem: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let kind: CommandPaletteItemKind
    public let title: String
    public let subtitle: String?
    public let route: String
    /// Present only on natively synthesized built-in quick actions (never accepted over JS bridge).
    public let builtInAction: CommandPaletteBuiltInAction?
    /// Present only on natively synthesized saved-server rows (never accepted over JS bridge).
    public let serverProfileID: UUID?

    public init(
        id: String,
        kind: CommandPaletteItemKind,
        title: String,
        subtitle: String? = nil,
        route: String,
        builtInAction: CommandPaletteBuiltInAction? = nil,
        serverProfileID: UUID? = nil
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.subtitle = subtitle
        self.route = route
        self.builtInAction = builtInAction
        self.serverProfileID = serverProfileID
    }

    public var supportsOpenInNewWindow: Bool {
        if let builtInAction {
            return builtInAction.supportsOpenInNewWindow
        }
        return true
    }
}

/// Validated `syncCommandPaletteIndex` bridge payload.
public struct CommandPaletteSyncRequest: Codable, Equatable, Hashable, Sendable {
    public let serverId: String
    public let items: [CommandPaletteItem]

    public init(serverId: String, items: [CommandPaletteItem]) {
        self.serverId = serverId
        self.items = items
    }
}

/// Reason attached to `pocketagent:native-command-palette-resync`.
public enum CommandPaletteResyncReason: String, Codable, Equatable, Hashable, Sendable {
    case unlocked
    case opened
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-command-palette-resync')`.
public struct CommandPaletteResyncEventPayload: Codable, Equatable, Sendable {
    public let reason: CommandPaletteResyncReason

    public init(reason: CommandPaletteResyncReason) {
        self.reason = reason
    }
}

/// Strictly validates `syncCommandPaletteIndex` payloads.
///
/// - Rejects envelope/structural violations: unexpected extra keys on the envelope
///   or any item (preventing note bodies, transcripts, prompts, secrets, or terminal
///   logs from crossing the bridge), invalid `serverId`, non-array `items`,
///   `items.count > maxItemsPerSync`, or non-dictionary item elements.
/// - Skips individual items whose values fail validation (invalid ID, unknown kind,
///   empty/multi-line/oversized/secret-like title, unsafe/oversized/sensitive-query
///   route) rather than rejecting the whole batch.
public enum CommandPaletteRequestValidator {
    public static let allowedTopLevelKeys: Set<String> = [
        "type",
        "serverId",
        "items",
    ]

    public static let allowedItemKeys: Set<String> = [
        "id",
        "kind",
        "title",
        "subtitle",
        "route",
    ]

    public static func isValidServerID(_ value: String) -> Bool {
        SpotlightRequestValidator.isValidServerID(value)
    }

    public static func isValidItemID(_ value: String) -> Bool {
        guard !value.isEmpty,
              value.utf8.count <= CommandPaletteLimits.maxItemIDLength,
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

    public static func normalizeSingleLineText(_ raw: String, maxScalars: Int) -> String? {
        guard raw.rangeOfCharacter(from: .controlCharacters) == nil,
              raw.rangeOfCharacter(from: .newlines) == nil else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.unicodeScalars.count <= maxScalars,
              trimmed.count <= maxScalars,
              !SpotlightRequestValidator.looksLikeSecret(trimmed) else {
            return nil
        }
        return trimmed
    }

    public static func normalizeRoute(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= CommandPaletteLimits.maxRouteLength,
              trimmed.utf8.count <= CommandPaletteLimits.maxRouteLength,
              let normalized = DeepLinkRouter.normalizeHashRoute(trimmed),
              normalized.count <= CommandPaletteLimits.maxRouteLength,
              normalized.utf8.count <= CommandPaletteLimits.maxRouteLength,
              !SpotlightRequestValidator.containsSensitiveQueryParameter(normalized) else {
            return nil
        }
        return normalized
    }

    public static func decodeRequest(from rawJSON: [String: Any]) throws -> CommandPaletteSyncRequest {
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
        guard rawItems.count <= CommandPaletteLimits.maxItemsPerSync else {
            throw BridgeMessageError.invalidField("items")
        }

        var validated: [CommandPaletteItem] = []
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
                  let kind = CommandPaletteItemKind(rawValue: rawKind) else {
                continue
            }

            guard let rawTitle = itemDict["title"] as? String,
                  let title = normalizeSingleLineText(rawTitle, maxScalars: CommandPaletteLimits.maxTitleLength) else {
                continue
            }

            let subtitle: String?
            if let rawSubtitle = itemDict["subtitle"], !(rawSubtitle is NSNull) {
                guard let subtitleString = rawSubtitle as? String else {
                    continue
                }
                let trimmedSub = subtitleString.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmedSub.isEmpty {
                    subtitle = nil
                } else if let cleanSub = normalizeSingleLineText(
                    trimmedSub,
                    maxScalars: CommandPaletteLimits.maxSubtitleLength
                ) {
                    subtitle = cleanSub
                } else {
                    continue
                }
            } else {
                subtitle = nil
            }

            guard let rawRoute = itemDict["route"] as? String,
                  let route = normalizeRoute(rawRoute) else {
                continue
            }

            if seenIDs.insert(itemID).inserted {
                validated.append(CommandPaletteItem(
                    id: itemID,
                    kind: kind,
                    title: title,
                    subtitle: subtitle,
                    route: route
                ))
            }
        }

        return CommandPaletteSyncRequest(serverId: serverID, items: validated)
    }
}

/// Ranked fuzzy search match for a `CommandPaletteItem`.
public struct CommandPaletteScoredItem: Equatable, Sendable {
    public let item: CommandPaletteItem
    public let score: Int

    public init(item: CommandPaletteItem, score: Int) {
        self.item = item
        self.score = score
    }
}

/// Deterministic, case- and diacritic-insensitive fuzzy matcher and ranker for
/// the native `⌘K` Command Palette.
public enum CommandPaletteFuzzyMatcher {
    /// Ranks `items` against `rawQuery`, returning at most `limit` results.
    ///
    /// - Empty queries return items in their input order (built-in actions, servers,
    ///   then web-synced items by priority) capped at `limit`.
    /// - Non-empty queries support multi-token queries (every whitespace-separated
    ///   token must match either title, subtitle, or kind label) and prefer exact
    ///   title matches > title prefix > word-boundary/acronym > contiguous substring >
    ///   ordered fuzzy subsequence > subtitle/kind match.
    public static func rank(
        items: [CommandPaletteItem],
        query rawQuery: String,
        limit: Int = CommandPaletteLimits.maxDisplayedResults
    ) -> [CommandPaletteScoredItem] {
        guard limit > 0, !items.isEmpty else { return [] }

        let boundedQuery = String(rawQuery.unicodeScalars.prefix(CommandPaletteLimits.maxQueryLength))
        let normalizedQuery = fold(boundedQuery).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalizedQuery.isEmpty else {
            return items.prefix(limit).enumerated().map { idx, item in
                CommandPaletteScoredItem(item: item, score: max(1, 10_000 - idx))
            }
        }

        let tokens = normalizedQuery
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
            .filter { !$0.isEmpty }
        guard !tokens.isEmpty else {
            return items.prefix(limit).enumerated().map { idx, item in
                CommandPaletteScoredItem(item: item, score: max(1, 10_000 - idx))
            }
        }

        var scored: [(entry: CommandPaletteScoredItem, originalIndex: Int)] = []
        scored.reserveCapacity(min(items.count, limit))

        for (index, item) in items.enumerated() {
            guard let totalScore = scoreItem(item, fullQuery: normalizedQuery, tokens: tokens) else {
                continue
            }
            scored.append((CommandPaletteScoredItem(item: item, score: totalScore), index))
        }

        scored.sort { lhs, rhs in
            if lhs.entry.score != rhs.entry.score {
                return lhs.entry.score > rhs.entry.score
            }
            if lhs.entry.item.kind.defaultPriority != rhs.entry.item.kind.defaultPriority {
                return lhs.entry.item.kind.defaultPriority < rhs.entry.item.kind.defaultPriority
            }
            if lhs.entry.item.title.count != rhs.entry.item.title.count {
                return lhs.entry.item.title.count < rhs.entry.item.title.count
            }
            if lhs.originalIndex != rhs.originalIndex {
                return lhs.originalIndex < rhs.originalIndex
            }
            return lhs.entry.item.title.localizedCaseInsensitiveCompare(rhs.entry.item.title) == .orderedAscending
        }

        return scored.prefix(limit).map(\.entry)
    }

    private static func scoreItem(
        _ item: CommandPaletteItem,
        fullQuery: String,
        tokens: [String]
    ) -> Int? {
        let titleFolded = fold(item.title)
        let subtitleFolded = item.subtitle.map(fold) ?? ""
        let kindFolded = fold(item.kind.displayLabel)

        var total = 0
        for token in tokens {
            let titleScore = scoreField(token: token, field: titleFolded, weightMultiplier: 3)
            let subtitleScore = subtitleFolded.isEmpty
                ? nil
                : scoreField(token: token, field: subtitleFolded, weightMultiplier: 1)
            let kindScore = scoreField(token: token, field: kindFolded, weightMultiplier: 1)
            let bestTokenScore = [titleScore, subtitleScore, kindScore].compactMap { $0 }.max()
            guard let bestTokenScore else {
                return nil
            }
            total += bestTokenScore
        }

        // Whole-query bonuses on title for crisp top-1 ranking.
        if titleFolded == fullQuery {
            total += 5_000
        } else if titleFolded.hasPrefix(fullQuery) {
            total += 2_500
        } else if tokens.count > 1, titleFolded.contains(fullQuery) {
            total += 1_200
        }

        return total
    }

    private static func scoreField(
        token: String,
        field: String,
        weightMultiplier: Int
    ) -> Int? {
        guard !token.isEmpty, !field.isEmpty else { return nil }

        if field == token {
            return 1_000 * weightMultiplier
        }
        if field.hasPrefix(token) {
            let tightness = max(0, 120 - (field.count - token.count))
            return (720 + tightness) * weightMultiplier
        }
        if let range = field.range(of: token) {
            let startOffset = field.distance(from: field.startIndex, to: range.lowerBound)
            let isWordBoundary: Bool
            if range.lowerBound == field.startIndex {
                isWordBoundary = true
            } else {
                let prev = field[field.index(before: range.lowerBound)]
                isWordBoundary = isSeparator(prev)
            }
            let base = isWordBoundary ? 560 : 400
            let positionBonus = max(0, 80 - min(startOffset, 80))
            return (base + positionBonus) * weightMultiplier
        }

        // Acronym / ordered fuzzy subsequence matching.
        let tokenChars = Array(token)
        let fieldChars = Array(field)
        var tIdx = 0
        var runLength = 0
        var boundaryHits = 0
        var consecutiveBonus = 0
        var firstMatchPos = -1
        var lastMatchPos = -1

        for fIdx in 0..<fieldChars.count {
            guard tIdx < tokenChars.count else { break }
            if fieldChars[fIdx] == tokenChars[tIdx] {
                if firstMatchPos == -1 { firstMatchPos = fIdx }
                let atBoundary = fIdx == 0 || isSeparator(fieldChars[fIdx - 1])
                if atBoundary {
                    boundaryHits += 1
                }
                if lastMatchPos == fIdx - 1 {
                    runLength += 1
                    consecutiveBonus += 25 * runLength
                } else {
                    runLength = 1
                }
                lastMatchPos = fIdx
                tIdx += 1
            }
        }

        guard tIdx == tokenChars.count else {
            return nil
        }

        let span = max(1, lastMatchPos - firstMatchPos + 1)
        let densityPenalty = max(0, (span - tokenChars.count) * 4)
        let earlyBonus = max(0, 40 - min(firstMatchPos, 40))
        let rawScore = max(
            10,
            180 + (boundaryHits * 45) + consecutiveBonus + earlyBonus - densityPenalty
        )
        return rawScore * weightMultiplier
    }

    private static func isSeparator(_ ch: Character) -> Bool {
        ch.isWhitespace || ch == "-" || ch == "_" || ch == "/" || ch == "." || ch == ":" || ch == "(" || ch == "["
    }

    private static func fold(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: .current)
    }
}

/// Strictly in-memory state machine governing per-server command palette items,
/// App Lock deferral (never exposed while locked), and immediate wipe on logout,
/// server switch, or server deletion.
public struct CommandPaletteIndexState: Equatable, Sendable {
    public private(set) var isLocked: Bool
    public private(set) var loggedOutServerIDs: Set<String>

    private var activeItemsByServer: [String: [CommandPaletteItem]]
    private var activeServerOrder: [String]
    private var pendingByServer: [String: CommandPaletteSyncRequest]
    private var pendingServerOrder: [String]

    public init(isLocked: Bool = false) {
        self.isLocked = isLocked
        self.loggedOutServerIDs = []
        self.activeItemsByServer = [:]
        self.activeServerOrder = []
        self.pendingByServer = [:]
        self.pendingServerOrder = []
    }

    public var pendingServerCount: Int {
        pendingByServer.count
    }

    public func pendingRequest(forServerID serverID: String) -> CommandPaletteSyncRequest? {
        pendingByServer[serverID.lowercased()]
    }

    /// Returns active web-synced items for `serverID`, or `[]` whenever locked
    /// or the server is signed out.
    public func visibleItems(forServerID serverID: String?) -> [CommandPaletteItem] {
        guard !isLocked, let serverID else { return [] }
        let key = serverID.lowercased()
        guard !loggedOutServerIDs.contains(key) else { return [] }
        return activeItemsByServer[key] ?? []
    }

    /// Applies an incoming validated `syncCommandPaletteIndex` payload.
    ///
    /// - When unlocked and authenticated: stores immediately in memory (capped to
    ///   `CommandPaletteLimits.maxItemsPerSync`).
    /// - When locked: buffers latest-wins in memory only (never visible while locked).
    /// - When logged out: drops without buffering.
    @discardableResult
    public mutating func receiveSync(
        _ request: CommandPaletteSyncRequest,
        forServerID serverID: String
    ) -> Bool {
        let key = serverID.lowercased()
        guard !loggedOutServerIDs.contains(key) else {
            return false
        }
        let boundedItems = Array(request.items.prefix(CommandPaletteLimits.maxItemsPerSync))
        let boundedReq = CommandPaletteSyncRequest(serverId: key, items: boundedItems)

        if isLocked {
            storePending(boundedReq, forNormalizedKey: key)
            return false
        }
        removePending(forNormalizedKey: key)
        storeActive(boundedItems, forNormalizedKey: key)
        return true
    }

    /// Explicitly buffers a request deferred by `AppLockPolicy` while locked.
    public mutating func deferSync(
        _ request: CommandPaletteSyncRequest,
        forServerID serverID: String
    ) {
        let key = serverID.lowercased()
        guard !loggedOutServerIDs.contains(key) else { return }
        let boundedItems = Array(request.items.prefix(CommandPaletteLimits.maxItemsPerSync))
        let boundedReq = CommandPaletteSyncRequest(serverId: key, items: boundedItems)
        storePending(boundedReq, forNormalizedKey: key)
    }

    /// Updates lock state. Never exposes items while locked; on unlock, drains
    /// buffered latest-wins syncs into memory and returns whether the web app
    /// should be asked to resync.
    @discardableResult
    public mutating func setLocked(_ locked: Bool) -> Bool {
        let wasLocked = isLocked
        isLocked = locked
        guard !locked else { return false }
        let hadPending = !pendingByServer.isEmpty
        drainPending()
        return wasLocked || hadPending
    }

    public mutating func handleLogin(serverID: String) {
        loggedOutServerIDs.remove(serverID.lowercased())
    }

    /// Immediately clears both active items and deferred pending buffers for a logged-out server.
    public mutating func handleLogout(serverID: String) {
        let key = serverID.lowercased()
        loggedOutServerIDs.insert(key)
        removeActive(forNormalizedKey: key)
        removePending(forNormalizedKey: key)
    }

    /// Immediately clears active items and pending buffers for a server being switched away from.
    public mutating func handleServerSwitched(fromServerID serverID: String) {
        let key = serverID.lowercased()
        removeActive(forNormalizedKey: key)
        removePending(forNormalizedKey: key)
    }

    /// Immediately clears active items, pending buffers, and logout bookkeeping for a deleted server.
    public mutating func handleServerDeleted(serverID: String) {
        let key = serverID.lowercased()
        loggedOutServerIDs.remove(key)
        removeActive(forNormalizedKey: key)
        removePending(forNormalizedKey: key)
    }

    public mutating func clearAll() {
        activeItemsByServer.removeAll()
        activeServerOrder.removeAll()
        pendingByServer.removeAll()
        pendingServerOrder.removeAll()
    }

    private mutating func storeActive(_ items: [CommandPaletteItem], forNormalizedKey key: String) {
        activeItemsByServer[key] = items
        activeServerOrder.removeAll { $0 == key }
        activeServerOrder.append(key)
        while activeServerOrder.count > CommandPaletteLimits.maxBufferedServers {
            let evicted = activeServerOrder.removeFirst()
            activeItemsByServer.removeValue(forKey: evicted)
        }
    }

    private mutating func removeActive(forNormalizedKey key: String) {
        activeItemsByServer.removeValue(forKey: key)
        activeServerOrder.removeAll { $0 == key }
    }

    private mutating func storePending(
        _ request: CommandPaletteSyncRequest,
        forNormalizedKey key: String
    ) {
        pendingByServer[key] = request
        pendingServerOrder.removeAll { $0 == key }
        pendingServerOrder.append(key)
        while pendingServerOrder.count > CommandPaletteLimits.maxBufferedServers {
            let evicted = pendingServerOrder.removeFirst()
            pendingByServer.removeValue(forKey: evicted)
        }
    }

    private mutating func removePending(forNormalizedKey key: String) {
        pendingByServer.removeValue(forKey: key)
        pendingServerOrder.removeAll { $0 == key }
    }

    private mutating func drainPending() {
        for key in pendingServerOrder {
            guard !loggedOutServerIDs.contains(key),
                  let req = pendingByServer[key] else {
                continue
            }
            storeActive(req.items, forNormalizedKey: key)
        }
        pendingByServer.removeAll()
        pendingServerOrder.removeAll()
    }
}
