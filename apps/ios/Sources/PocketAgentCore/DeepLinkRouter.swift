import Foundation

/// Active server context used to map `pocketagent://` links and `AppIntents`
/// onto PocketAgent's exact hash routes (`apps/web/src/hooks/useHashRoute.ts`).
public struct DeepLinkContext: Equatable, Sendable {
    public let serverKind: ServerKind
    public let defaultHostID: String?
    public let lastInkBreakoutHash: String?
    public let defaultVaultID: String?

    public init(
        serverKind: ServerKind,
        defaultHostID: String? = nil,
        lastInkBreakoutHash: String? = nil,
        defaultVaultID: String? = nil
    ) {
        self.serverKind = serverKind
        self.defaultHostID = defaultHostID
        self.lastInkBreakoutHash = lastInkBreakoutHash
        self.defaultVaultID = defaultVaultID
    }
}

/// Resolved in-app hash navigation emitted by `DeepLinkRouter`.
public struct ResolvedRoute: Equatable, Sendable {
    /// Canonical PocketAgent hash route starting with `#/` (or `#/h/<id>`), or
    /// empty string when an action preserves the current SPA route (e.g. `.voiceMode`).
    public let hashRoute: String
    public let action: DeepLinkAction?
    public let prefersNewWindowOnIPad: Bool

    public init(
        hashRoute: String,
        action: DeepLinkAction? = nil,
        prefersNewWindowOnIPad: Bool = false
    ) {
        self.hashRoute = hashRoute
        self.action = action
        self.prefersNewWindowOnIPad = prefersNewWindowOnIPad
    }
}

/// Resolved CoreSpotlight search result activity routing target.
public struct ResolvedSpotlightActivity: Equatable, Sendable {
    public let serverID: String
    public let resolvedRoute: ResolvedRoute
    public let kind: SpotlightItemKind?
    public let itemID: String?

    public init(
        serverID: String,
        resolvedRoute: ResolvedRoute,
        kind: SpotlightItemKind? = nil,
        itemID: String? = nil
    ) {
        self.serverID = serverID
        self.resolvedRoute = resolvedRoute
        self.kind = kind
        self.itemID = itemID
    }
}

/// Resolved incoming Apple Handoff Continuity target validated against saved
/// `ServerStore` profiles via `OriginGuard` (`PA-358`).
public struct ResolvedHandoffActivity: Equatable, Sendable {
    public let serverProfileID: UUID
    public let origin: Origin
    public let resolvedRoute: ResolvedRoute

    public init(
        serverProfileID: UUID,
        origin: Origin,
        resolvedRoute: ResolvedRoute
    ) {
        self.serverProfileID = serverProfileID
        self.origin = origin
        self.resolvedRoute = resolvedRoute
    }
}

/// Maps `pocketagent://open?route=...` links, `AppIntents`, Spotlight activities,
/// and notification URLs onto the exact hash routes parsed by
/// `apps/web/src/hooks/useHashRoute.ts`.
///
/// Canonical breakout routes in `useHashRoute.ts` are `#/breakout/notes/<vaultId>`
/// and `#/breakout/ink/<vaultId>`. Legacy shorthand prefixes (`#/notes-breakout/`
/// and `#/ink-breakout/`) are normalized to the canonical form.
public enum DeepLinkRouter {
    public static func resolve(
        action: QuickAction,
        context: DeepLinkContext,
        hostID: String? = nil
    ) -> ResolvedRoute {
        let safeHost = sanitizeHostID(hostID)

        switch action {
        case .openAgents:
            if let safeHost {
                return ResolvedRoute(hashRoute: "#/h/\(encodePathSegment(safeHost))/agents")
            }
            if context.serverKind == .hub {
                return ResolvedRoute(hashRoute: "#/hub/agents")
            }
            return ResolvedRoute(hashRoute: "#/agents")

        case .quickCapture:
            let hash = safeHost.map { "#/h/\(encodePathSegment($0))" } ?? "#/"
            return ResolvedRoute(hashRoute: hash, action: .quickCapture)

        case .nativeCapture:
            let hash = safeHost.map { "#/h/\(encodePathSegment($0))" } ?? "#/"
            return ResolvedRoute(hashRoute: hash, action: .nativeCapture)

        case .openInkNotebook:
            if let last = context.lastInkBreakoutHash,
               let normalized = normalizeHashRoute(last),
               isInkBreakoutHash(normalized) {
                if let safeHost {
                    let stripped = stripHostPrefix(from: normalized)
                    return ResolvedRoute(
                        hashRoute: "#/h/\(encodePathSegment(safeHost))\(stripped.dropFirst())",
                        prefersNewWindowOnIPad: true
                    )
                }
                return ResolvedRoute(hashRoute: normalized, prefersNewWindowOnIPad: true)
            }
            let fallback = safeHost.map { "#/h/\(encodePathSegment($0))" } ?? "#/"
            return ResolvedRoute(hashRoute: fallback, prefersNewWindowOnIPad: false)

        case .voiceAssist:
            let hash = safeHost.map { "#/h/\(encodePathSegment($0))" } ?? "#/"
            return ResolvedRoute(hashRoute: hash, action: .voiceAssist)

        case .voiceMode:
            // Preserve the current SPA route so an already-open Pocket chat is
            // not unmounted before `runVoiceAssist` chooses/starts voice (PA-356).
            return ResolvedRoute(hashRoute: "", action: .voiceMode)

        case .openDailyNote:
            if let safeVault = sanitizeHostID(context.defaultVaultID) {
                let encodedVault = encodePathSegment(safeVault)
                let hash: String
                if let safeHost {
                    hash = "#/h/\(encodePathSegment(safeHost))/notes/\(encodedVault)?date=today"
                } else {
                    hash = "#/notes/\(encodedVault)?date=today"
                }
                return ResolvedRoute(hashRoute: hash, action: .openDailyNote)
            }
            let hash = safeHost.map { "#/h/\(encodePathSegment($0))" } ?? "#/"
            return ResolvedRoute(hashRoute: hash, action: .openDailyNote)

        case .openInbox:
            let hash = safeHost.map { "#/h/\(encodePathSegment($0))" } ?? "#/"
            return ResolvedRoute(hashRoute: hash, action: .openInbox)

        case .scanDocument:
            let hash = safeHost.map { "#/h/\(encodePathSegment($0))" } ?? "#/"
            return ResolvedRoute(hashRoute: hash, action: .scanDocument)

        case .meetingRecorder:
            let hash = safeHost.map { "#/h/\(encodePathSegment($0))" } ?? "#/"
            return ResolvedRoute(hashRoute: hash, action: .meetingRecorder)
        }
    }

    public static func resolve(
        rawRoute: String,
        context: DeepLinkContext,
        hostID: String? = nil
    ) -> ResolvedRoute? {
        let trimmed = rawRoute.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        switch trimmed.lowercased() {
        case "agents", "approvals":
            return resolve(action: .openAgents, context: context, hostID: hostID)
        case "quick-capture", "quickcapture", "capture":
            return resolve(action: .quickCapture, context: context, hostID: hostID)
        case "native-capture", "nativecapture":
            return resolve(action: .nativeCapture, context: context, hostID: hostID)
        case "ink", "ink-notebook", "notebook":
            return resolve(action: .openInkNotebook, context: context, hostID: hostID)
        case "voice", "voice-assist":
            return resolve(action: .voiceAssist, context: context, hostID: hostID)
        case "voice-mode", "voicemode":
            return resolve(action: .voiceMode, context: context, hostID: hostID)
        case "daily-note", "daily":
            return resolve(action: .openDailyNote, context: context, hostID: hostID)
        case "inbox", "attention", "attention-inbox":
            return resolve(action: .openInbox, context: context, hostID: hostID)
        case "scan-document", "scandocument", "scan":
            return resolve(action: .scanDocument, context: context, hostID: hostID)
        case "meeting-recorder", "meetingrecorder", "record-meeting", "meeting":
            return resolve(action: .meetingRecorder, context: context, hostID: hostID)
        default:
            break
        }

        guard let normalized = normalizeHashRoute(trimmed) else { return nil }
        let safeHost = sanitizeHostID(hostID)

        let finalHash: String
        if let safeHost, !hasHostPrefix(normalized), !isHubGlobalHash(normalized) {
            let encoded = encodePathSegment(safeHost)
            finalHash = normalized == "#/" ? "#/h/\(encoded)" : "#/h/\(encoded)\(normalized.dropFirst())"
        } else if normalized == "#/agents", safeHost == nil, context.serverKind == .hub,
                  let defaultHost = sanitizeHostID(context.defaultHostID) {
            finalHash = "#/h/\(encodePathSegment(defaultHost))/agents"
        } else {
            finalHash = normalized
        }

        return ResolvedRoute(
            hashRoute: finalHash,
            prefersNewWindowOnIPad: isBreakoutHash(finalHash)
        )
    }

    public static func resolve(
        url: URL,
        context: DeepLinkContext
    ) -> ResolvedRoute? {
        guard let parsed = PocketAgentDeepLink.parse(url) else { return nil }
        switch parsed {
        case .openRoute(let rawRoute, let hostID):
            return resolve(rawRoute: rawRoute, context: context, hostID: hostID)
        case .quickAction(let action, let hostID):
            return resolve(action: action, context: context, hostID: hostID)
        case .openSwitcher, .prefillServer, .pairServer, .handoffRoute, .openDiffViewer:
            return nil
        }
    }

    /// Extracts a validated `SpotlightActivityTarget` from a CoreSpotlight
    /// `CSSearchableItemActionType` activity payload.
    public static func parseSpotlightActivity(
        activityType: String,
        userInfo: [AnyHashable: Any]?
    ) -> SpotlightActivityTarget? {
        guard activityType == SpotlightConstants.searchableItemActionType,
              let identifier = userInfo?[SpotlightConstants.searchableItemActivityIdentifierKey] as? String else {
            return nil
        }
        return SpotlightDomain.parseActivityIdentifier(identifier)
    }

    public static func parseSpotlightActivity(_ userActivity: NSUserActivity) -> SpotlightActivityTarget? {
        parseSpotlightActivity(activityType: userActivity.activityType, userInfo: userActivity.userInfo)
    }

    /// Resolves a validated `SpotlightActivityTarget` into a canonical in-app route.
    public static func resolve(
        spotlightTarget: SpotlightActivityTarget,
        context: DeepLinkContext
    ) -> ResolvedSpotlightActivity? {
        guard let resolved = resolve(rawRoute: spotlightTarget.route, context: context) else {
            return nil
        }
        return ResolvedSpotlightActivity(
            serverID: spotlightTarget.serverID,
            resolvedRoute: resolved,
            kind: spotlightTarget.kind,
            itemID: spotlightTarget.itemID
        )
    }

    public static func resolveSpotlightActivity(
        activityType: String,
        userInfo: [AnyHashable: Any]?,
        context: DeepLinkContext
    ) -> ResolvedSpotlightActivity? {
        guard let target = parseSpotlightActivity(activityType: activityType, userInfo: userInfo) else {
            return nil
        }
        return resolve(spotlightTarget: target, context: context)
    }

    public static func resolveSpotlightActivity(
        _ userActivity: NSUserActivity,
        context: DeepLinkContext
    ) -> ResolvedSpotlightActivity? {
        guard let target = parseSpotlightActivity(userActivity) else { return nil }
        return resolve(spotlightTarget: target, context: context)
    }

    /// Validates and extracts a `HandoffActivityTarget` from an incoming
    /// `com.shifamily.pocketagent.view-route` `NSUserActivity` against saved
    /// `ServerStore` profiles via `OriginGuard` (never accepting unknown origins).
    public static func parseHandoffActivity(
        _ userActivity: NSUserActivity,
        savedProfiles: [ServerProfile]
    ) -> Result<HandoffActivityTarget, HandoffIncomingValidationError> {
        HandoffCodec.validateIncoming(userActivity, savedProfiles: savedProfiles)
    }

    /// Resolves a validated `HandoffActivityTarget` into a canonical in-app route.
    public static func resolve(
        handoffTarget: HandoffActivityTarget,
        context: DeepLinkContext
    ) -> ResolvedHandoffActivity? {
        guard let resolved = resolve(rawRoute: handoffTarget.hashRoute, context: context) else {
            return nil
        }
        return ResolvedHandoffActivity(
            serverProfileID: handoffTarget.serverProfileID,
            origin: handoffTarget.origin,
            resolvedRoute: resolved
        )
    }

    public static func resolveHandoffActivity(
        _ userActivity: NSUserActivity,
        savedProfiles: [ServerProfile],
        contextForProfile: (ServerProfile) -> DeepLinkContext
    ) -> Result<ResolvedHandoffActivity, HandoffIncomingValidationError> {
        switch parseHandoffActivity(userActivity, savedProfiles: savedProfiles) {
        case .failure(let error):
            return .failure(error)
        case .success(let target):
            guard let profile = savedProfiles.first(where: { $0.id == target.serverProfileID }) else {
                return .failure(.untrustedOrigin)
            }
            guard let resolved = resolve(
                handoffTarget: target,
                context: contextForProfile(profile)
            ) else {
                return .failure(.unsafeRoute)
            }
            return .success(resolved)
        }
    }

    /// Normalizes a raw route (`#/agents`, `/#/agents`, `/agents`, `s/123`) into
    /// a safe canonical `#/...` hash, rejecting external schemes and unsafe paths.
    public static func normalizeHashRoute(_ raw: String) -> String? {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty,
              value.rangeOfCharacter(from: .controlCharacters) == nil,
              value.rangeOfCharacter(from: .newlines) == nil,
              !value.contains("\\") else {
            return nil
        }

        if value.hasPrefix("/#") {
            value = String(value.dropFirst())
        }

        // Reject protocol-relative URLs and explicit schemes (http:, javascript:, data:, file:, etc.).
        if value.hasPrefix("//") {
            return nil
        }
        if !value.hasPrefix("#") && !value.hasPrefix("/") {
            let head = value.prefix { $0 != "/" && $0 != "?" && $0 != "#" }
            if head.contains(":") {
                return nil
            }
            value = "/\(value)"
        } else if value.hasPrefix("#") {
            value = String(value.dropFirst())
            if value.hasPrefix("//") {
                return nil
            }
            if !value.hasPrefix("/") {
                let head = value.prefix { $0 != "/" && $0 != "?" && $0 != "#" }
                if head.contains(":") {
                    return nil
                }
                value = value.isEmpty ? "/" : "/\(value)"
            }
        }

        // Reject `..` path traversal segments before the query string.
        let pathPart = value.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? value
        let queryPart = value.contains("?") ? String(value[value.firstIndex(of: "?")!...]) : ""
        let segments = pathPart.split(separator: "/", omittingEmptySubsequences: true)
        if segments.contains(where: { $0 == ".." }) {
            return nil
        }

        let canonicalPath = canonicalizeBreakoutPath(pathPart)
        return "#\(canonicalPath)\(queryPart)"
    }

    /// Combines a normalized server base URL with a canonical hash route or `/code/` path.
    public static func buildURL(baseURLString: String, hashOrPath: String) -> URL? {
        guard let normalizedBase = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let trimmed = hashOrPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              !trimmed.hasPrefix("//") else {
            return nil
        }

        if trimmed.hasPrefix("/code/") || trimmed == "/code" {
            return URL(string: "\(normalizedBase)\(trimmed)")
        }
        if let hash = normalizeHashRoute(trimmed) {
            return URL(string: "\(normalizedBase)/\(hash)")
        }
        return nil
    }

    /// Extracts a `#/...` hash route from a same-origin URL (e.g. from a notification payload).
    public static func extractHashRoute(from urlString: String, allowedOrigin: Origin?) -> String? {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("#") || trimmed.hasPrefix("/#") || trimmed.hasPrefix("/") {
            return normalizeHashRoute(trimmed)
        }
        guard let url = URL(string: trimmed),
              let origin = Origin(url: url) else {
            return nil
        }
        if let allowedOrigin, origin != allowedOrigin {
            return nil
        }
        if let fragment = url.fragment, !fragment.isEmpty {
            return normalizeHashRoute("#\(fragment)")
        }
        return "#/"
    }

    /// True if `hash` points to a Notes or Ink breakout view (with or without `#/h/<id>`).
    public static func isBreakoutHash(_ hash: String) -> Bool {
        let stripped = stripHostPrefix(from: hash)
        let path = stripped.split(separator: "?", maxSplits: 1).first.map(String.init) ?? stripped
        return path.hasPrefix("#/breakout/notes/")
            || path.hasPrefix("#/breakout/ink/")
            || path.hasPrefix("#/notes-breakout/")
            || path.hasPrefix("#/ink-breakout/")
    }

    /// True if `hash` points specifically to an Ink breakout view (with or without `#/h/<id>`).
    public static func isInkBreakoutHash(_ hash: String) -> Bool {
        let stripped = stripHostPrefix(from: hash)
        let path = stripped.split(separator: "?", maxSplits: 1).first.map(String.init) ?? stripped
        return path.hasPrefix("#/breakout/ink/") || path.hasPrefix("#/ink-breakout/")
    }

    /// Extracts `#/h/<hostId>`'s host identifier from a hash route, if present.
    public static func extractHostID(from hash: String) -> String? {
        guard hash.hasPrefix("#/h/") else { return nil }
        let after = hash.dropFirst(4)
        let rawID = after.prefix { $0 != "/" && $0 != "?" }
        guard !rawID.isEmpty else { return nil }
        let decoded = rawID.removingPercentEncoding ?? String(rawID)
        return sanitizeHostID(decoded)
    }

    public static func isHubGlobalHash(_ hash: String) -> Bool {
        let path = hash.split(separator: "?", maxSplits: 1).first.map(String.init) ?? hash
        return path == "#/hub" || path.hasPrefix("#/hub/")
    }

    private static func hasHostPrefix(_ hash: String) -> Bool {
        extractHostID(from: hash) != nil
    }

    private static func stripHostPrefix(from hash: String) -> String {
        guard hash.hasPrefix("#/h/") else { return hash }
        let after = hash.dropFirst(4)
        if let slash = after.firstIndex(of: "/") {
            return "#\(after[slash...])"
        }
        return "#/"
    }

    private static func canonicalizeBreakoutPath(_ path: String) -> String {
        if path.hasPrefix("/notes-breakout/") {
            return "/breakout/notes/" + path.dropFirst("/notes-breakout/".count)
        }
        if path.hasPrefix("/ink-breakout/") {
            return "/breakout/ink/" + path.dropFirst("/ink-breakout/".count)
        }
        if path.hasPrefix("/h/") {
            let after = path.dropFirst(3)
            if let slash = after.firstIndex(of: "/") {
                let hostSeg = after[..<slash]
                let rest = String(after[slash...])
                if rest.hasPrefix("/notes-breakout/") {
                    return "/h/\(hostSeg)/breakout/notes/" + rest.dropFirst("/notes-breakout/".count)
                }
                if rest.hasPrefix("/ink-breakout/") {
                    return "/h/\(hostSeg)/breakout/ink/" + rest.dropFirst("/ink-breakout/".count)
                }
            }
        }
        return path
    }

    private static func sanitizeHostID(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed != ".",
              trimmed != "..",
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("?"),
              !trimmed.contains("#"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil else {
            return nil
        }
        return trimmed
    }

    private static func encodePathSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}

/// Persists per-server last-visited Ink notebook route and host segment for `AppIntents`.
public final class LastRouteStore: @unchecked Sendable {
    private let defaults: UserDefaults
    private let keyPrefix: String

    public init(defaults: UserDefaults = .standard, keyPrefix: String = "com.shifamily.pocketagent.lastRoute.v1.") {
        self.defaults = defaults
        self.keyPrefix = keyPrefix
    }

    public func lastInkBreakoutHash(for profileID: UUID) -> String? {
        defaults.string(forKey: "\(keyPrefix)ink.\(profileID.uuidString)")
    }

    public func setLastInkBreakoutHash(_ hash: String?, for profileID: UUID) {
        let key = "\(keyPrefix)ink.\(profileID.uuidString)"
        if let hash, let normalized = DeepLinkRouter.normalizeHashRoute(hash), DeepLinkRouter.isInkBreakoutHash(normalized) {
            defaults.set(normalized, forKey: key)
        } else if hash == nil {
            defaults.removeObject(forKey: key)
        }
    }

    public func lastHostID(for profileID: UUID) -> String? {
        defaults.string(forKey: "\(keyPrefix)host.\(profileID.uuidString)")
    }

    public func setLastHostID(_ hostID: String?, for profileID: UUID) {
        let key = "\(keyPrefix)host.\(profileID.uuidString)"
        if let hostID, !hostID.isEmpty {
            defaults.set(hostID, forKey: key)
        } else {
            defaults.removeObject(forKey: key)
        }
    }

    /// Observes a committed URL and updates cached Ink breakout and host segment metadata.
    public func record(url: URL, for profileID: UUID) {
        guard let fragment = url.fragment, !fragment.isEmpty else { return }
        let hash = fragment.hasPrefix("#") ? fragment : "#\(fragment)"
        if let normalized = DeepLinkRouter.normalizeHashRoute(hash) {
            if DeepLinkRouter.isInkBreakoutHash(normalized) {
                setLastInkBreakoutHash(normalized, for: profileID)
            }
            if let hostID = DeepLinkRouter.extractHostID(from: normalized) {
                setLastHostID(hostID, for: profileID)
            }
        }
    }
}

/// Sanitizes `WKDownload` suggested filenames so they stay strictly within a temp directory.
public enum FilenameSanitizer {
    public static func sanitize(_ suggested: String?, fallback: String = "download") -> String {
        guard let suggested else { return fallback }
        let replaced = suggested.replacingOccurrences(of: "\\", with: "/")
        let last = (replaced as NSString).lastPathComponent
        let cleaned = last
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .filter { !$0.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) || $0 == "\0" }) }
        guard !cleaned.isEmpty, cleaned != ".", cleaned != ".." else {
            return fallback
        }
        return String(cleaned.prefix(200))
    }
}
