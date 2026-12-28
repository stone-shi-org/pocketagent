import Combine
import Foundation

// MARK: - Canonical macOS PaidRelease Extension Identifiers (PA-428)

/// Canonical bundle identifiers, widget kinds, and supported widget families for the
/// `PaidRelease`-only macOS extensions embedded strictly inside `PocketAgentMacPaid`.
///
/// Free `PocketAgentMac` (`FreeDev` / `FreeRelease`) never embeds these extensions and
/// stays free of App Group, Keychain Access Group, Sandbox, and Hardened Runtime entitlements.
public enum MacPaidExtensionIdentifiers {
    public static let widgetsBundleID = "com.shifamily.pocketagent.macos.widgets"
    public static let shareBundleID = "com.shifamily.pocketagent.macos.share"
    public static let statusWidgetKind = "com.shifamily.pocketagent.macos.status"
    public static let supportedWidgetFamilies: [String] = [
        "systemSmall",
        "systemMedium",
        "systemLarge",
    ]
    public static let shareCaptureIDPrefix = "macos-"
}

// MARK: - Pinned Shortcut Validation (NEVER Approve/Deny)

/// Result of parsing a raw pinned-shortcut identifier against the strict closed allowlist.
public enum MacWidgetPinnedShortcutResolution: Equatable, Hashable, Sendable {
    case allowed(WidgetPinnedShortcut)
    case refusedUnsafeAction(String)
    case unknown(String)

    public var shortcutOrNone: WidgetPinnedShortcut {
        switch self {
        case .allowed(let shortcut):
            return shortcut
        case .refusedUnsafeAction, .unknown:
            return .none
        }
    }

    public var isRefusedUnsafeAction: Bool {
        if case .refusedUnsafeAction = self { return true }
        return false
    }
}

/// Strict allowlist guard for macOS Desktop & Notification Center widget shortcuts.
///
/// Security invariant: widgets may ONLY open safe read/capture destinations
/// (`None`, `Open Approvals`, `Open Daily Note`, `Open Ink Notebook`) and NEVER
/// expose Approve, Deny, shell-command, or any other mutating/destructive action.
public enum MacWidgetPinnedShortcutPolicy {
    private static let unsafeActionTokens: [String] = [
        "approve",
        "deny",
        "allow",
        "reject",
        "auto-approve",
        "autoapprove",
        "resolve",
        "decision",
        "execute",
        "exec",
        "shell",
        "terminal",
        "command",
        "delete",
        "remove",
        "kill",
        "stop",
        "restart",
        "skip-permissions",
        "skippermissions",
    ]

    /// Maps an external/persisted raw shortcut string onto the closed 4-case allowlist,
    /// explicitly flagging any approval/mutation string as `.refusedUnsafeAction`.
    public static func resolve(rawValue: String) -> MacWidgetPinnedShortcutResolution {
        let normalized = rawValue
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "-")
        guard !normalized.isEmpty else {
            return .unknown(rawValue)
        }

        switch normalized {
        case "none":
            return .allowed(.none)
        case "open-approvals", "openapprovals":
            return .allowed(.openApprovals)
        case "open-daily-note", "opendailynote":
            return .allowed(.openDailyNote)
        case "open-ink-notebook", "openinknotebook":
            return .allowed(.openInkNotebook)
        default:
            break
        }

        // Explicitly reject any approve/deny/mutating token (note: "open-approvals"
        // is already matched exactly above; "approve", "deny", "approve-all", etc. are refused).
        let tokens = Set(normalized.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init))
        for unsafe in unsafeActionTokens {
            if normalized == unsafe || tokens.contains(unsafe) || normalized.contains(unsafe) {
                return .refusedUnsafeAction(rawValue)
            }
        }
        return .unknown(rawValue)
    }

    /// Returns `true` only for allowlisted `pocketagent://` read/open/capture URLs
    /// safe to launch from a Desktop or Notification Center widget.
    public static func isSafeWidgetDeepLink(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "pocketagent",
              let parsed = PocketAgentDeepLink.parse(url),
              case .quickAction(let action, _) = parsed else {
            return false
        }
        switch action {
        case .openAgents, .nativeCapture, .quickCapture, .openDailyNote, .openInkNotebook, .openInbox:
            return true
        case .voiceAssist, .voiceMode, .scanDocument, .meetingRecorder:
            return false
        }
    }
}

// MARK: - Fail-Closed Desktop Widget Display Model (Counts Only)

/// Closed enum of interactive actions that `PocketAgentMacStatusWidget` may render.
/// Intentionally omits any Approve/Deny or state-mutating action.
public enum MacWidgetInteractiveAction: Equatable, Hashable, Sendable {
    case refreshSummary
    case openQuickCapture
    case openAgents
    case openPinnedShortcut(WidgetPinnedShortcut)
}

/// Pure Foundation presentation projection for macOS Desktop & Notification Center widgets.
///
/// Privacy & fail-closed invariants:
/// - Whenever `isLocked` is `true`, or `snapshot.reachability` is `.locked`,
///   `.unauthenticated`, or `.unconfigured`, all numeric counts, host totals, and CI
///   badges are hidden (`showsCounts == false`, count properties `nil`), and pinned
///   shortcuts are suppressed so taps open PocketAgent to unlock/sign in.
/// - Never carries terminal logs, transcripts, chat titles, prompts, or secrets.
public struct MacWidgetDisplayModel: Equatable, Hashable, Sendable {
    public let serverTitle: String
    public let reachability: WidgetReachability
    public let statusCaption: String
    public let isRestricted: Bool
    public let showsCounts: Bool
    public let restrictedHeadline: String?
    public let restrictedSubtitle: String?

    public let pendingApprovals: Int?
    public let activeAgents: Int?
    public let activeCodingAgents: Int?
    public let activePocketAgents: Int?
    public let unreadCount: Int?
    public let queuedCount: Int?
    public let hostSummaryLabel: String?
    public let ciSummaryLabel: String?
    public let ciHasFailure: Bool

    public let pinnedShortcut: WidgetPinnedShortcut
    public let allowsPinnedShortcutTap: Bool
    public let quickCaptureURL: URL
    public let defaultTapURL: URL
    public let allowedActions: [MacWidgetInteractiveAction]
    public let fetchedAt: Date

    public init(
        snapshot: WidgetSummarySnapshot,
        configuration: WidgetStatusConfiguration = WidgetStatusConfiguration(),
        isLocked: Bool = false
    ) {
        let effectiveReachability: WidgetReachability = isLocked ? .locked : snapshot.reachability
        let restricted: Bool
        switch effectiveReachability {
        case .locked, .unauthenticated, .unconfigured:
            restricted = true
        case .online, .degraded, .offline:
            restricted = false
        }

        self.reachability = effectiveReachability
        self.isRestricted = restricted
        self.showsCounts = !restricted
        self.pinnedShortcut = configuration.pinnedShortcut
        self.allowsPinnedShortcutTap = !restricted && configuration.pinnedShortcut.isActionable
        self.quickCaptureURL = WidgetDeepLinks.nativeCaptureURL()
        self.fetchedAt = snapshot.fetchedAt

        if effectiveReachability == .locked {
            // Hide even the server label on a locked desktop widget.
            self.serverTitle = "PocketAgent"
            self.statusCaption = WidgetReachability.locked.shortLabel
            self.restrictedHeadline = "PocketAgent Locked"
            self.restrictedSubtitle = "Unlock PocketAgent to view live status."
        } else if effectiveReachability == .unauthenticated {
            self.serverTitle = snapshot.serverName.isEmpty ? "PocketAgent" : snapshot.serverName
            self.statusCaption = WidgetReachability.unauthenticated.shortLabel
            self.restrictedHeadline = "Sign in required"
            self.restrictedSubtitle = "Open PocketAgent and sign in to view counts."
        } else if effectiveReachability == .unconfigured {
            self.serverTitle = "PocketAgent"
            self.statusCaption = WidgetReachability.unconfigured.shortLabel
            self.restrictedHeadline = "Connect a server"
            self.restrictedSubtitle = "Open PocketAgent to connect your server or Hub."
        } else {
            self.serverTitle = snapshot.serverName.isEmpty ? "PocketAgent" : snapshot.serverName
            if effectiveReachability == .offline,
               let err = snapshot.lastErrorMessage, !err.isEmpty {
                self.statusCaption = err
            } else {
                self.statusCaption = effectiveReachability.shortLabel
            }
            self.restrictedHeadline = nil
            self.restrictedSubtitle = nil
        }

        if restricted {
            self.pendingApprovals = nil
            self.activeAgents = nil
            self.activeCodingAgents = nil
            self.activePocketAgents = nil
            self.unreadCount = nil
            self.queuedCount = nil
            self.hostSummaryLabel = nil
            self.ciSummaryLabel = nil
            self.ciHasFailure = false
            self.defaultTapURL = WidgetDeepLinks.agentsURL()
            self.allowedActions = [.refreshSummary, .openAgents, .openQuickCapture]
        } else {
            self.pendingApprovals = snapshot.pendingApprovals
            self.activeAgents = snapshot.activeAgents
            self.activeCodingAgents = snapshot.activeCodingAgents
            self.activePocketAgents = snapshot.activePocketAgents
            self.unreadCount = snapshot.unreadCount
            self.queuedCount = snapshot.queuedCount
            if snapshot.serverKind == .hub && snapshot.totalHosts > 0 {
                self.hostSummaryLabel = "\(snapshot.onlineHosts)/\(snapshot.totalHosts) hosts"
            } else {
                self.hostSummaryLabel = nil
            }
            if snapshot.ciStatusKnown {
                if snapshot.ciFailedCount > 0 {
                    self.ciSummaryLabel = "\(snapshot.ciFailedCount) CI failed"
                    self.ciHasFailure = true
                } else if snapshot.ciRunningCount > 0 {
                    self.ciSummaryLabel = "\(snapshot.ciRunningCount) CI running"
                    self.ciHasFailure = false
                } else if snapshot.ciPassedCount > 0 {
                    self.ciSummaryLabel = "CI ok (\(snapshot.ciPassedCount))"
                    self.ciHasFailure = false
                } else {
                    self.ciSummaryLabel = nil
                    self.ciHasFailure = false
                }
            } else {
                self.ciSummaryLabel = nil
                self.ciHasFailure = false
            }

            if configuration.pinnedShortcut.isActionable,
               let pinnedURL = configuration.pinnedShortcut.deepLinkURL {
                self.defaultTapURL = pinnedURL
                self.allowedActions = [
                    .refreshSummary,
                    .openAgents,
                    .openQuickCapture,
                    .openPinnedShortcut(configuration.pinnedShortcut),
                ]
            } else {
                self.defaultTapURL = WidgetDeepLinks.agentsURL()
                self.allowedActions = [.refreshSummary, .openAgents, .openQuickCapture]
            }
        }
    }
}

// MARK: - Main-App -> Shared Widget Snapshot Sync Planner

/// Synchronizes `ServerStore` state into `SharedServerSnapshotStore` using explicit
/// post-change values (safe inside Combine `@Published` `willSet` sinks where reading
/// `serverStore.profiles` / `serverStore.activeProfileID` directly would still observe
/// the pre-mutation values, PA-428).
@MainActor
public enum MacSharedServerSnapshotSync {
    @discardableResult
    public static func persist(
        profiles: [ServerProfile],
        activeProfileID: UUID?,
        mtlsProfileIDs: Set<UUID>,
        store: SharedServerSnapshotStore
    ) -> SharedServerSnapshot {
        let snapshot = SharedServerSnapshot(
            profiles: profiles,
            activeProfileID: activeProfileID,
            mtlsProfileIDs: mtlsProfileIDs
        )
        try? store.save(snapshot)
        return snapshot
    }

    public static func observe(
        serverStore: ServerStore,
        onChange: @escaping @MainActor ([ServerProfile], UUID?) -> Void
    ) -> AnyCancellable {
        Publishers.CombineLatest(serverStore.$profiles, serverStore.$activeProfileID)
            .dropFirst()
            .sink { profiles, activeProfileID in
                onChange(profiles, activeProfileID)
            }
    }
}

/// Lifecycle & freshness policy for macOS shared App Lock state across `PocketAgentMacPaid`,
/// `PocketAgentMacWidgetsExtension`, and `PocketAgentMacShareExtension` (PA-428).
///
/// - On normal quit (`applicationWillTerminate`), when App Lock is enabled, the main app
///   writes `isLocked: true` to `app-lock-state.json` and overwrites `widget-summary.json`
///   with a counts-hidden locked snapshot before reloading widget timelines.
/// - Because a crash or force-quit (`SIGKILL`) skips `applicationWillTerminate`, `MacAppState`
///   refreshes `app-lock-state.json`'s `updatedAt` heartbeat every ~20 s while unlocked with
///   App Lock enabled, and macOS extensions treat any enabled-but-unlocked record older than
///   `defaultUnlockedLeaseSeconds` as locked (fail closed).
public enum MacSharedAppLockLifecycle {
    public static let defaultUnlockedLeaseSeconds: TimeInterval = 180
    public static let maxFutureClockSkewSeconds: TimeInterval = 60

    /// Writes fail-closed locked state (`isEnabled: true, isLocked: true`) and a
    /// counts-hidden widget snapshot when the macOS app terminates with App Lock enabled.
    /// Returns `true` when locked state was written so the caller reloads widget timelines.
    @discardableResult
    public static func persistLockedOnTermination(
        isAppLockEnabled: Bool,
        paths: AppGroupPaths,
        now: Date = Date()
    ) -> Bool {
        guard isAppLockEnabled else { return false }
        try? SharedAppLockStateStore(paths: paths).save(
            SharedAppLockState(isEnabled: true, isLocked: true, updatedAt: now)
        )
        try? WidgetSummarySnapshotStore(paths: paths).save(
            WidgetSummaryMapper.locked(profile: nil, fetchedAt: now)
        )
        return true
    }
}

/// macOS extension `HeadlessAppLockChecker` reading `SharedAppLockStateStore` and
/// failing closed on corrupt files, explicit `isLocked == true`, OR a stale `updatedAt`
/// heartbeat when App Lock is enabled (guarding against crash / force-quit skipping
/// `applicationWillTerminate`).
public struct MacSharedAppLockStateChecker: HeadlessAppLockChecker, Sendable {
    public let store: SharedAppLockStateStore
    public let maxUnlockedAgeSeconds: TimeInterval
    private let nowProvider: @Sendable () -> Date

    public init(
        paths: AppGroupPaths,
        maxUnlockedAgeSeconds: TimeInterval = MacSharedAppLockLifecycle.defaultUnlockedLeaseSeconds,
        nowProvider: @escaping @Sendable () -> Date = Date.init
    ) {
        self.store = SharedAppLockStateStore(paths: paths)
        self.maxUnlockedAgeSeconds = max(1, maxUnlockedAgeSeconds)
        self.nowProvider = nowProvider
    }

    public init(
        store: SharedAppLockStateStore,
        maxUnlockedAgeSeconds: TimeInterval = MacSharedAppLockLifecycle.defaultUnlockedLeaseSeconds,
        nowProvider: @escaping @Sendable () -> Date = Date.init
    ) {
        self.store = store
        self.maxUnlockedAgeSeconds = max(1, maxUnlockedAgeSeconds)
        self.nowProvider = nowProvider
    }

    public func isLockedForHeadlessExecution() -> Bool {
        switch store.loadStrict() {
        case .failure:
            // Fail closed on unreadable or corrupt app-lock-state.json.
            return true
        case .success(nil):
            return false
        case .success(let state?):
            if !AppLockPolicy.allowsHeadlessExecution(state: state.appLockState) {
                return true
            }
            guard state.isEnabled else {
                return false
            }
            let elapsed = nowProvider().timeIntervalSince(state.updatedAt)
            if elapsed > maxUnlockedAgeSeconds || elapsed < -MacSharedAppLockLifecycle.maxFutureClockSkewSeconds {
                return true
            }
            return false
        }
    }
}

/// Deterministic planner ensuring `MacAppState` always writes fail-closed snapshots
/// into `WidgetSummarySnapshotStore` across lock, logout, server switch, and refresh transitions.
public enum MacSharedWidgetSyncPlanner {
    public static func snapshotToPersist(
        candidate: WidgetSummarySnapshot?,
        activeProfile: ServerProfile?,
        isLocked: Bool,
        isAuthenticated: Bool,
        now: Date = Date()
    ) -> WidgetSummarySnapshot {
        if isLocked {
            return WidgetSummaryMapper.locked(profile: nil, fetchedAt: now)
        }
        guard let activeProfile else {
            return WidgetSummaryMapper.unconfigured(at: now)
        }
        if !isAuthenticated {
            return WidgetSummaryMapper.unauthenticated(profile: activeProfile, fetchedAt: now)
        }
        if let candidate, candidate.profileID == activeProfile.id {
            switch candidate.reachability {
            case .locked:
                return WidgetSummaryMapper.locked(profile: nil, fetchedAt: now)
            case .unauthenticated:
                return WidgetSummaryMapper.unauthenticated(profile: activeProfile, fetchedAt: now)
            case .unconfigured:
                return WidgetSummaryMapper.unconfigured(at: now)
            case .online, .degraded, .offline:
                return candidate
            }
        }
        return WidgetSummaryMapper.offline(profile: activeProfile, fetchedAt: now)
    }
}

// MARK: - macOS Share Extension Policy & Validation

/// Access gating state for `PocketAgentMacShareExtension`.
///
/// Fail-closed invariants:
/// - While App Lock is active (or lock-state file is corrupt), `.lockedRefused` hides
///   all server/vault/host/chat info, blocks network & Keychain reads, and refuses writes.
/// - While signed out (no shared Keychain session cookie), `.signedOutQueueOnly` performs
///   zero network calls and hides live chat lists while still allowing offline queuing
///   into `OfflineCaptureQueueStore` or handing off to the main app.
public enum MacShareExtensionAccessState: Equatable, Hashable, Sendable {
    case lockedRefused(message: String, handoffURL: URL)
    case unconfigured(message: String, handoffURL: URL)
    case mtlsRequiresMainApp(message: String, handoffURL: URL)
    case signedOutQueueOnly(message: String, handoffURL: URL)
    case readyOnline

    public var allowsNetworkRequests: Bool {
        self == .readyOnline
    }

    public var allowsQueueSubmission: Bool {
        switch self {
        case .readyOnline, .signedOutQueueOnly:
            return true
        case .lockedRefused, .unconfigured, .mtlsRequiresMainApp:
            return false
        }
    }

    public var revealsServerMetadata: Bool {
        switch self {
        case .lockedRefused, .unconfigured:
            return false
        case .mtlsRequiresMainApp, .signedOutQueueOnly, .readyOnline:
            return true
        }
    }

    public var handoffURL: URL {
        switch self {
        case .lockedRefused(_, let url),
             .unconfigured(_, let url),
             .mtlsRequiresMainApp(_, let url),
             .signedOutQueueOnly(_, let url):
            return url
        case .readyOnline:
            return WidgetDeepLinks.nativeCaptureURL()
        }
    }
}

/// Validation result for a local file shared from Finder or another macOS app.
public enum MacShareFileValidationResult: Equatable, Hashable, Sendable {
    case accepted(ShareAttachmentInput)
    case rejectedDirectory(fileName: String, warning: String)
    case rejectedTooLarge(fileName: String, warning: String)
    case rejectedUnreadable(fileName: String, warning: String)
}

/// Validation errors when constructing a `CaptureDraft` from `PocketAgentMacShareExtension`.
public enum MacShareDraftError: Error, Equatable, LocalizedError, Sendable {
    case locked
    case noActiveServer
    case mtlsUnavailable(String)
    case attachmentsUnsupported(String)
    case invalidSubmission(String)

    public var errorDescription: String? {
        switch self {
        case .locked:
            return "PocketAgent is locked. Unlock PocketAgent to share."
        case .noActiveServer:
            return "No PocketAgent server is configured. Open PocketAgent first."
        case .mtlsUnavailable(let message):
            return message
        case .attachmentsUnsupported(let message):
            return message
        case .invalidSubmission(let message):
            return message
        }
    }
}

/// Pure Foundation decision & validation helpers for `PocketAgentMacShareExtension`.
public enum MacShareExtensionPolicy {
    public static let lockedMessage = "PocketAgent is locked. Open and unlock PocketAgent before sharing."
    public static let unconfiguredMessage = "Open PocketAgent and connect to your server or Hub first."
    public static let signedOutQueueMessage = "Not signed in — items will queue offline until you open PocketAgent."

    public static func evaluateAccess(
        isLocked: Bool,
        activeProfile: ServerProfile?,
        hasSessionCookie: Bool,
        profileUsesMTLS: Bool = false,
        hasLocalMTLSIdentity: Bool = false
    ) -> MacShareExtensionAccessState {
        if isLocked {
            return .lockedRefused(
                message: lockedMessage,
                handoffURL: WidgetDeepLinks.agentsURL()
            )
        }
        guard activeProfile != nil else {
            return .unconfigured(
                message: unconfiguredMessage,
                handoffURL: WidgetDeepLinks.agentsURL()
            )
        }
        if let mtlsError = MTLSIdentityLifecyclePolicy.extensionAccessError(
            profileUsesMTLS: profileUsesMTLS,
            hasLocalIdentity: hasLocalMTLSIdentity
        ) {
            return .mtlsRequiresMainApp(
                message: mtlsError,
                handoffURL: WidgetDeepLinks.nativeCaptureURL()
            )
        }
        if !hasSessionCookie {
            return .signedOutQueueOnly(
                message: signedOutQueueMessage,
                handoffURL: WidgetDeepLinks.agentsURL()
            )
        }
        return .readyOnline
    }

    /// Validates a Finder/Safari file share BEFORE reading file bytes into memory so
    /// directories and oversized files never crash or exhaust extension memory limits.
    public static func validateLocalFile(
        fileName: String?,
        byteCount: Int?,
        isDirectory: Bool,
        mimeType: String?,
        maxAttachmentBytes: Int = SharePayloadExtractor.maxAttachmentBytes
    ) -> MacShareFileValidationResult {
        let safeName = FilenameSanitizer.sanitize(fileName, fallback: "shared-file")
        if isDirectory {
            return .rejectedDirectory(
                fileName: safeName,
                warning: "\"\(safeName)\" is a folder — compress it or share individual files instead."
            )
        }
        guard let byteCount, byteCount >= 0 else {
            return .rejectedUnreadable(
                fileName: safeName,
                warning: "\"\(safeName)\" could not be read."
            )
        }
        if byteCount > maxAttachmentBytes {
            let limitMB = max(1, maxAttachmentBytes / (1024 * 1024))
            return .rejectedTooLarge(
                fileName: safeName,
                warning: "\"\(safeName)\" exceeds the \(limitMB) MB upload limit and was skipped."
            )
        }
        let resolvedMime = (mimeType?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? mimeType!
            : "application/octet-stream"
        return .accepted(
            ShareAttachmentInput(fileName: safeName, mimeType: resolvedMime, byteCount: byteCount)
        )
    }

    /// Builds a validated `CaptureDraft` ready for direct delivery or `OfflineCaptureQueueStore`.
    public static func buildCaptureDraft(
        captureUUID: UUID = UUID(),
        accessState: MacShareExtensionAccessState,
        profile: ServerProfile?,
        hostID: String?,
        vaultID: String?,
        plannerChatID: String?,
        destination: CaptureDestination,
        payload: ExtractedSharePayload,
        titleText: String,
        noteText: String,
        attachments: [CaptureAttachmentPayload]
    ) -> Result<CaptureDraft, MacShareDraftError> {
        switch accessState {
        case .lockedRefused:
            return .failure(.locked)
        case .unconfigured:
            return .failure(.noActiveServer)
        case .mtlsRequiresMainApp(let msg, _):
            return .failure(.mtlsUnavailable(msg))
        case .signedOutQueueOnly, .readyOnline:
            break
        }

        guard let profile else {
            return .failure(.noActiveServer)
        }

        if !CaptureDestinationPolicy.supportsAttachments(destination) && !attachments.isEmpty {
            let blocker = CaptureSubmissionBlocker.attachmentsUnsupportedByDestination(
                destination: destination,
                unsentCount: attachments.count,
                includesVoiceMemo: false
            )
            return .failure(.attachmentsUnsupported(blocker.userMessage))
        }

        let trimmedVault = vaultID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasVault = (trimmedVault?.isEmpty == false)
        guard SharePayloadExtractor.canSubmit(
            payload: payload,
            destination: destination,
            noteText: noteText,
            hasVault: hasVault
        ) else {
            if destination.requiresVault && !hasVault {
                return .failure(.invalidSubmission("Select a Notes vault before saving."))
            }
            if destination == .notesClip && !payload.hasValidURL {
                return .failure(.invalidSubmission("Notes Clip requires a valid http:// or https:// URL."))
            }
            return .failure(.invalidSubmission("Nothing to save."))
        }

        let bodyText: String
        if destination == .notesClip {
            bodyText = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            bodyText = SharePayloadExtractor.composeBodyText(
                urlString: payload.urlString,
                sharedText: payload.text,
                userNote: noteText,
                title: titleText
            )
        }

        let resolvedHostID = profile.kind == .hub ? hostID : nil
        let resolvedChatID = destination == .pocketAgent && plannerChatID?.isEmpty == false
            ? plannerChatID
            : nil
        let sentAttachments = CaptureDestinationPolicy.supportsAttachments(destination) ? attachments : []

        let draft = CaptureDraft(
            id: captureUUID,
            captureID: "\(MacPaidExtensionIdentifiers.shareCaptureIDPrefix)\(captureUUID.uuidString.lowercased())",
            profileID: profile.id,
            hostID: resolvedHostID,
            vaultID: destination.requiresVault ? trimmedVault : nil,
            plannerChatID: resolvedChatID,
            destination: destination,
            urlString: payload.urlString,
            text: bodyText,
            title: titleText,
            attachments: sentAttachments,
            originSerialized: profile.origin?.serialized,
            serverLabel: profile.name
        )
        return .success(draft)
    }
}

// MARK: - App Group Privacy Audit Helper

/// Recursively inspects JSON written to App Group metadata files (`widget-summary.json`,
/// `shared-servers.json`, `capture-hints.json`, `app-lock-state.json`, `widget-refresh-state.json`,
/// `pending-launch.json`) to ensure zero terminal logs, transcripts, chat titles, or secrets
/// are ever persisted to the App Group container.
public enum MacAppGroupPrivacyAudit {
    public static let forbiddenKeyNames: Set<String> = [
        "cookie",
        "cookieheader",
        "cookies",
        "sessioncookie",
        "token",
        "authtoken",
        "bearertoken",
        "password",
        "passphrase",
        "secret",
        "privatekey",
        "terminallog",
        "terminallogs",
        "terminaloutput",
        "terminalbuffer",
        "transcript",
        "transcripts",
        "chattitle",
        "chattitles",
        "livechats",
        "messages",
        "prompt",
        "prompts",
        "notebody",
        "diff",
    ]

    /// Returns any forbidden JSON key paths discovered inside `data` (empty == clean).
    public static func forbiddenKeyPaths(in jsonData: Data) -> [String] {
        guard let root = try? JSONSerialization.jsonObject(with: jsonData, options: []) else {
            return ["<invalid-json>"]
        }
        var violations: [String] = []
        collectViolations(in: root, prefix: "", into: &violations)
        return violations.sorted()
    }

    private static func collectViolations(in value: Any, prefix: String, into out: inout [String]) {
        if let dict = value as? [String: Any] {
            for (key, child) in dict {
                let path = prefix.isEmpty ? key : "\(prefix).\(key)"
                let normalized = key.lowercased().replacingOccurrences(of: "_", with: "").replacingOccurrences(of: "-", with: "")
                if forbiddenKeyNames.contains(normalized) {
                    out.append(path)
                }
                collectViolations(in: child, prefix: path, into: &out)
            }
        } else if let array = value as? [Any] {
            for (idx, child) in array.enumerated() {
                collectViolations(in: child, prefix: "\(prefix)[\(idx)]", into: &out)
            }
        }
    }
}
