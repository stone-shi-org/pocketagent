import Combine
import Foundation

// MARK: - macOS Ops Console Tabs & Requests (PA-421)

/// Sections inside the native macOS Cron, Webhooks & CI Build Ops Console (`PA-421`).
/// Foundation-only mirror of iOS `NativeOpsConsoleTab` so `MacAppState`, `MacShellWindowView`,
/// and unit tests share a single enum without importing `PocketAgentUI`.
public enum MacOpsConsoleTab: String, CaseIterable, Identifiable, Codable, Equatable, Hashable, Sendable {
    case cron
    case webhooks
    case ciBuilds

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .cron: return "Cron Jobs"
        case .webhooks: return "Webhooks"
        case .ciBuilds: return "CI Builds"
        }
    }
}

/// Request identifying the initial tab and optional Hub host for `MacNativeCronWebhooksView`.
public struct MacOpsConsoleRequest: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { "\(tab.rawValue):\(hostID ?? "default")" }
    public let tab: MacOpsConsoleTab
    public let hostID: String?

    public init(tab: MacOpsConsoleTab = .cron, hostID: String? = nil) {
        self.tab = tab
        let trimmed = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.hostID = (trimmed?.isEmpty == false) ? trimmed : nil
    }
}

// MARK: - Strictly Memory-Only Diff & Artifact Store (PA-421)

/// Strictly in-memory store backing `MacNativeDiffViewerView` (`PA-421`, mirrors iOS
/// `NativeDiffViewerStore` from `PA-362`).
///
/// Privacy & App Lock invariants:
/// - Never persists diff text, file paths, or artifact lists to disk, `UserDefaults`,
///   App Group, CoreSpotlight, or logs.
/// - Clears immediately on dismiss, App Lock, logout, server switch, or server deletion.
/// - Uses a monotonic `generation` token and post-await lock/auth guards so stale or
///   cross-server async responses are strictly discarded.
@MainActor
public final class MacDiffViewerStore: ObservableObject {
    @Published public private(set) var document: GitDiffDocument = .empty
    @Published public private(set) var cwd: String = ""
    @Published public private(set) var statusText: String = ""
    @Published public private(set) var artifacts: [DiffViewerArtifactItem] = []
    @Published public private(set) var artifactsSupported: Bool = false
    @Published public private(set) var isLoadingDiff: Bool = false
    @Published public private(set) var isLoadingArtifacts: Bool = false
    @Published public private(set) var diffError: String?
    @Published public private(set) var artifactsError: String?
    @Published public private(set) var requiresWebLogin: Bool = false
    @Published public private(set) var isLocked: Bool = false

    private let service: DiffViewerService
    private let cache = DiffViewerMemoryCache()
    private var generation: UInt64 = 0

    public init(service: DiffViewerService) {
        self.service = service
    }

    public var cachedEntryCount: Int {
        cache.count
    }

    public func clearAll() {
        generation &+= 1
        cache.clearAll()
        document = .empty
        cwd = ""
        statusText = ""
        artifacts = []
        artifactsSupported = false
        isLoadingDiff = false
        isLoadingArtifacts = false
        diffError = nil
        artifactsError = nil
        requiresWebLogin = false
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
        request: DiffViewerOpenRequest,
        isLocked lockedOverride: Bool? = nil,
        forceRefresh: Bool = false
    ) async {
        let effectiveLocked = lockedOverride ?? isLocked
        if effectiveLocked != isLocked {
            isLocked = effectiveLocked
        }
        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: effectiveLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            diffError = DiffViewerClientError.notConfigured.errorDescription
            return
        }

        let cacheKey = cache.key(profileID: profile.id, request: request)
        if !forceRefresh, let cached = cache.get(forKey: cacheKey) {
            document = cached.document
            cwd = cached.cwd
            statusText = cached.statusText
            artifacts = cached.artifacts
            artifactsSupported = cached.artifactsSupported
            diffError = nil
            artifactsError = nil
            requiresWebLogin = false
            isLoadingDiff = false
            isLoadingArtifacts = false
            return
        }

        generation &+= 1
        let capturedGen = generation
        let shouldLoadDiff = request.kind == .session
        isLoadingDiff = shouldLoadDiff
        isLoadingArtifacts = true
        diffError = nil
        artifactsError = nil
        requiresWebLogin = false

        async let diffTask: Result<SessionDiffResponseDTO, Error>? = shouldLoadDiff
            ? await captureResult {
                try await self.service.fetchDiff(profile: profile, request: request, maxChars: 120_000)
            }
            : nil

        async let artifactsTask: Result<(supported: Bool, items: [DiffViewerArtifactItem]), Error> = captureResult {
            try await self.service.fetchArtifacts(profile: profile, request: request)
        }

        let diffOutcome = await diffTask
        let artifactsOutcome = await artifactsTask

        guard generation == capturedGen, !isLocked else { return }

        var parsedDoc = GitDiffDocument.empty
        var resolvedCwd = ""
        var resolvedStatus = ""
        var diffSucceeded = !shouldLoadDiff
        var sawSignedOut = false

        if let diffOutcome {
            switch diffOutcome {
            case .success(let dto):
                resolvedCwd = dto.cwd
                resolvedStatus = dto.status
                parsedDoc = GitDiffParser.parse(
                    dto.diff,
                    statusFiles: dto.files,
                    serverTruncated: dto.truncated
                )
                diffSucceeded = true
                diffError = nil
            case .failure(let error):
                parsedDoc = .empty
                if let clientErr = error as? DiffViewerClientError, case .signedOut = clientErr {
                    sawSignedOut = true
                }
                diffError = error.localizedDescription
            }
        }

        var loadedArtifacts: [DiffViewerArtifactItem] = []
        var loadedSupported = false
        var artifactsSucceeded = false

        switch artifactsOutcome {
        case .success(let res):
            loadedSupported = res.supported
            loadedArtifacts = res.items
            artifactsSucceeded = true
            artifactsError = nil
        case .failure(let error):
            if let clientErr = error as? DiffViewerClientError, case .signedOut = clientErr {
                sawSignedOut = true
            }
            artifactsError = error.localizedDescription
        }

        document = parsedDoc
        cwd = resolvedCwd
        statusText = resolvedStatus
        artifacts = loadedArtifacts
        artifactsSupported = loadedSupported
        requiresWebLogin = sawSignedOut
        isLoadingDiff = false
        isLoadingArtifacts = false

        if diffSucceeded || artifactsSucceeded {
            cache.set(
                DiffViewerCacheEntry(
                    cwd: resolvedCwd,
                    statusText: resolvedStatus,
                    document: parsedDoc,
                    artifacts: loadedArtifacts,
                    artifactsSupported: loadedSupported
                ),
                forKey: cacheKey
            )
        }
    }

    private func captureResult<T: Sendable>(
        _ operation: @Sendable () async throws -> T
    ) async -> Result<T, Error> {
        do {
            return .success(try await operation())
        } catch {
            return .failure(error)
        }
    }
}

// MARK: - Pure macOS M1E Routing, Selection & Quick Look Validation Helpers

/// Validation error returned when an artifact cannot be opened in macOS Quick Look.
public struct MacQuickLookValidationError: Error, Equatable, Hashable, LocalizedError, Sendable {
    public let message: String

    public init(_ message: String) {
        self.message = message
    }

    public var errorDescription: String? { message }
}

/// Foundation-only pure helpers driving `MacNativeDiffViewerView`, `MacNativeCodeReaderView`,
/// `MacQuickLookPresenter`, `MacNativeCiLogView`, and `MacNativeCronWebhooksView` (`PA-421`).
public enum MacOpsPolicy {
    /// Desktop macOS diff viewer defaults to side-by-side split mode (toggleable to unified).
    public static let defaultDiffSideBySide = true

    /// Builds a `FileBrowserOpenRequest` for a `FastPathTargetSelection`, when applicable.
    public static func resolveFileBrowserRequest(
        for target: FastPathTargetSelection?
    ) -> FileBrowserOpenRequest? {
        guard let target else { return nil }
        switch target {
        case .codingSession(let sid, let hid, _, _, let cwd, _, _):
            guard NativeChromeValidator.isValidOpaqueID(sid) else { return nil }
            let safeHost = hid.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
            return FileBrowserOpenRequest(
                source: .session(
                    sessionID: sid,
                    hostID: safeHost,
                    title: target.displayTitle,
                    cwd: cwd,
                    transport: .structured
                )
            )
        case .terminalSession(let sid, let hid, _, _, let cwd, _, _, _):
            guard NativeChromeValidator.isValidOpaqueID(sid) else { return nil }
            let safeHost = hid.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
            return FileBrowserOpenRequest(
                source: .session(
                    sessionID: sid,
                    hostID: safeHost,
                    title: target.displayTitle,
                    cwd: cwd,
                    transport: .terminal
                )
            )
        case .conversation(_, let hid, _, _, let cwd):
            guard let cwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !cwd.isEmpty else { return nil }
            let safeHost = hid.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
            return FileBrowserOpenRequest(
                source: .workspace(
                    cwd: cwd,
                    hostID: safeHost,
                    name: target.displayTitle,
                    askAgentSessionID: nil,
                    askAgentTransport: nil
                )
            )
        case .plannerChat, .notesVault, .docWorkspace:
            return nil
        }
    }

    /// Builds a `FileBrowserOpenRequest` for a sidebar project row.
    /// Attaches the most recent live structured (or terminal) session for **Ask Agent** pre-fill
    /// without ever auto-sending or starting a session.
    public static func resolveFileBrowserRequest(
        for project: FleetProjectItem
    ) -> FileBrowserOpenRequest? {
        let trimmedCwd = project.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty, !trimmedCwd.unicodeScalars.contains("\0") else { return nil }
        let safeHost = project.hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        let liveStructured = project.chats.first { $0.isLive && !$0.isTerminal && $0.sessionID != nil }
        let liveTerminal = project.chats.first { $0.isLive && $0.isTerminal && $0.sessionID != nil }
        let attached = liveStructured ?? liveTerminal
        let attachedSessionID = attached?.sessionID.flatMap {
            NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil
        }
        let attachedTransport: DiffViewerSessionTransport? = attached.map {
            $0.isTerminal ? .terminal : .structured
        }
        return FileBrowserOpenRequest(
            source: .workspace(
                cwd: trimmedCwd,
                hostID: safeHost,
                name: project.name.isEmpty ? (trimmedCwd as NSString).lastPathComponent : project.name,
                askAgentSessionID: attachedSessionID,
                askAgentTransport: attachedSessionID != nil ? attachedTransport : nil
            )
        )
    }

    /// Builds a `FileBrowserOpenRequest` for a Mission Control card (`codingSession` or `terminalSession`).
    public static func resolveFileBrowserRequest(
        for card: MissionControlCard
    ) -> FileBrowserOpenRequest? {
        guard card.kind == .codingSession || card.kind == .terminalSession,
              NativeChromeValidator.isValidOpaqueID(card.itemID) else {
            return nil
        }
        let safeHost = card.hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        return FileBrowserOpenRequest(
            source: .session(
                sessionID: card.itemID,
                hostID: safeHost,
                title: card.displayTitle,
                cwd: card.cwd,
                transport: card.kind == .terminalSession ? .terminal : .structured
            )
        )
    }

    /// Builds a `FileBrowserOpenRequest` for a `FleetSessionItem`.
    public static func resolveFileBrowserRequest(
        for session: FleetSessionItem
    ) -> FileBrowserOpenRequest? {
        guard NativeChromeValidator.isValidOpaqueID(session.sessionID) else { return nil }
        let safeHost = session.hostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        return FileBrowserOpenRequest(
            source: .session(
                sessionID: session.sessionID,
                hostID: safeHost,
                title: session.displayTitle,
                cwd: session.cwd.isEmpty ? nil : session.cwd,
                transport: session.isTerminal ? .terminal : .structured
            )
        )
    }

    /// Resolves a `DiffViewerOpenRequest` for the `⌘⇧D` menu command from the active
    /// window's native selection or `WKWebView` URL fragment.
    public static func resolveDiffRequest(
        fromInspectorURL url: URL?,
        selectedTarget: FastPathTargetSelection?,
        isShowingNativeFastPath: Bool
    ) -> DiffViewerOpenRequest? {
        if isShowingNativeFastPath, let req = selectedTarget?.diffViewerRequest {
            return req
        }
        return MacInspectorRouteParser.parse(url: url).diffRequest
    }

    /// Resolves a `FileBrowserOpenRequest` for the `⌘⇧O` menu command from the active
    /// window's native selection or `WKWebView` URL fragment.
    public static func resolveFileBrowserRequest(
        fromInspectorURL url: URL?,
        selectedTarget: FastPathTargetSelection?,
        isShowingNativeFastPath: Bool
    ) -> FileBrowserOpenRequest? {
        if isShowingNativeFastPath, let req = resolveFileBrowserRequest(for: selectedTarget) {
            return req
        }
        let parsed = MacInspectorRouteParser.parse(url: url)
        guard let sessionID = parsed.sessionID,
              parsed.kind == .session,
              NativeChromeValidator.isValidOpaqueID(sessionID) else {
            return nil
        }
        return FileBrowserOpenRequest(
            source: .session(
                sessionID: sessionID,
                hostID: parsed.hostID,
                title: "Workspace Files",
                cwd: nil,
                transport: nil
            )
        )
    }

    /// Maps an `AttentionCIFailureItem` (from `MacAttentionInboxView` or `MacMenuBarView`)
    /// into a `CiLogViewerRequest` for `MacNativeCiLogView`.
    public static func ciLogRequest(from item: AttentionCIFailureItem) -> CiLogViewerRequest {
        CiLogViewerRequest(
            watchID: item.watchID,
            hostID: item.hostID,
            hostLabel: item.hostLabel,
            repoName: item.repoName,
            branch: item.branch,
            buildKey: item.buildKey,
            state: .failed,
            chatRoute: item.chatRoute,
            sessionID: item.sessionID,
            chatID: item.chatID
        )
    }

    /// Wraps `current + delta` cleanly across `0..<count` for Prev/Next hunk navigation.
    public static func stepHunkIndex(current: Int, delta: Int, count: Int) -> Int? {
        guard count > 0 else { return nil }
        return ((current + delta) % count + count) % count
    }

    /// Computes the next line (or bounded range) selection in `MacNativeCodeReaderView`.
    /// - Clicking the already-selected single line clears selection.
    /// - When `extendRange` is true (e.g. Shift-click) or a single anchor exists within
    ///   `maxSpan` lines and a different line is clicked, selects `anchor...tappedLine`.
    /// - Otherwise starts a new single-line selection at `tappedLine`.
    public static func nextLineSelection(
        currentStart: Int?,
        currentEnd: Int?,
        tappedLine: Int,
        extendRange: Bool,
        maxSpan: Int = 80
    ) -> (start: Int?, end: Int?) {
        let clampedTap = max(1, tappedLine)
        let spanLimit = max(1, maxSpan)
        if !extendRange && currentStart == clampedTap && currentEnd == nil {
            return (nil, nil)
        }
        if let start = currentStart, clampedTap != start {
            if extendRange || (currentEnd == nil && abs(clampedTap - start) <= spanLimit) {
                if abs(clampedTap - start) <= spanLimit {
                    return (start, clampedTap)
                }
                let cappedEnd = clampedTap > start ? start + spanLimit : max(1, start - spanLimit)
                return (start, cappedEnd)
            }
        }
        return (clampedTap, nil)
    }

    /// True when an **Ask Agent** diff/code reference targets the currently active native
    /// PTY terminal session and may be inserted via sanitized bracketed paste (never executed).
    public static func shouldAcceptAskAgentForTerminal(
        payload: DiffViewerAskAgentPayload,
        activeTarget: FastPathTargetSelection?,
        isLocked: Bool
    ) -> Bool {
        guard !isLocked,
              payload.kind == .session,
              AppLockPolicy.allowsNativeTerminalInput(isLocked: isLocked),
              let activeTarget else {
            return false
        }
        if case .terminalSession(let sid, let hid, _, _, _, _, _, _) = activeTarget {
            return sid == payload.sessionId && hid == payload.hostId
        }
        return false
    }

    /// Validates and builds a read-only same-origin `QuickLookRequest` for a session or
    /// planner artifact before handing it to `MacQuickLookPresenter`.
    public static func resolveQuickLookRequest(
        for item: DiffViewerArtifactItem,
        profile: ServerProfile?,
        requestIDPrefix: String = "mac_ql_"
    ) -> Result<QuickLookRequest, MacQuickLookValidationError> {
        guard let profile,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return .failure(MacQuickLookValidationError("Server origin is unavailable."))
        }
        guard let rawMime = item.mimeType,
              let mimeType = QuickLookMimeAllowlist.normalize(rawMime) else {
            return .failure(MacQuickLookValidationError("Quick Look preview is not supported for \(item.displayName)."))
        }
        let validatedURL: String
        do {
            validatedURL = try QuickLookRequestValidator.validateSameOriginURL(
                item.fileURLString,
                originGuard: originGuard
            )
        } catch {
            return .failure(MacQuickLookValidationError("Refused cross-origin or invalid artifact URL."))
        }
        let safeFilename: String
        do {
            safeFilename = try QuickLookRequestValidator.sanitizeFilename(
                item.displayName,
                mimeType: mimeType
            )
        } catch {
            return .failure(MacQuickLookValidationError("Artifact filename is invalid for Quick Look preview."))
        }
        let suffix = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))
        let requestID = "\(requestIDPrefix)\(suffix)"
        return .success(QuickLookRequest(
            requestId: requestID,
            url: validatedURL,
            filename: safeFilename,
            mimeType: mimeType,
            allowMarkup: false
        ))
    }

    /// Resolves the initial host ID for `MacNativeCronWebhooksView`.
    /// Standalone servers always use `nil`; Hub servers preserve a non-empty enabled
    /// candidate host ID and otherwise return `nil` so the user explicitly picks a host
    /// (never hitting Hub-local `/api/cron/jobs` or `/api/webhooks`).
    public static func resolveOpsHostID(
        for profile: ServerProfile?,
        candidateHostID: String?,
        availableHosts: [FleetHostItem]
    ) -> String? {
        guard let profile, profile.kind == .hub else { return nil }
        guard let trimmed = candidateHostID?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              NativeChromeValidator.isValidOpaqueID(trimmed) else {
            return nil
        }
        if availableHosts.isEmpty {
            return trimmed
        }
        return availableHosts.first(where: { $0.id == trimmed && $0.enabled })?.id
    }

    /// Formats a byte count compactly for artifact and file rows without locale surprises.
    public static func formatByteCount(_ size: Int) -> String {
        let safe = max(0, size)
        if safe < 1024 { return "\(safe) B" }
        let kb = Double(safe) / 1024.0
        if kb < 1024.0 { return String(format: "%.1f KB", kb) }
        return String(format: "%.2f MB", kb / 1024.0)
    }
}
