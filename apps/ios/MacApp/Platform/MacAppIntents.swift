#if os(macOS)
import Combine
import Foundation
import PocketAgentCore

/// Coordinates foreground `AppIntents` navigation handoff to `PocketAgentMacApp`
/// through `DeferredUnlockBuffer` and `AppLockPolicy` (PA-426).
@MainActor
public final class MacPendingIntentRouter: ObservableObject {
    public static let shared = MacPendingIntentRouter()
    public nonisolated static let headlessCaptureCompletedNotification = Notification.Name(
        "com.shifamily.pocketagent.macos.headlessCaptureCompleted"
    )

    @Published public private(set) var pending: PocketAgentDeepLink?

    public init() {}

    public func enqueue(_ deepLink: PocketAgentDeepLink) {
        pending = deepLink
    }

    @discardableResult
    public func consume() -> PocketAgentDeepLink? {
        let current = pending
        pending = nil
        return current
    }
}

#if canImport(AppIntents)
import AppIntents

// MARK: - Headless macOS Runtime (In-App AppIntents, Zero Paid Entitlements)

/// In-app macOS runtime backing headless Siri & Shortcuts `AppIntents` and dynamic
/// `AppEntity` pickers without requiring an AppIntents extension or paid App Group
/// entitlement (free ad-hoc build compatible, PA-426).
///
/// Security & privacy invariants:
/// - Reads the active `ServerProfile` directly from `ServerStore.loadPersistedActiveProfile()`
///   (zero `WKWebView` boot).
/// - Reads strictly matching session cookies from macOS Keychain (`MacSharedSessionKeychain.shared`:
///   app-private on `FreeDev`/`FreeRelease`, shared Keychain access group on `PaidRelease`).
/// - Evaluates live App Lock state via `MacAppLockRuntimeTracker.shared` (fail-closed).
/// - Refuses cross-origin redirects via `URLSessionHeadlessTransport` + `SameOriginRedirectDelegate`.
/// - Never auto-approves tool calls.
enum MacHeadlessIntentRuntime {
    static func resolveActiveProfile() -> (profile: ServerProfile?, container: ResolvedAppGroupContainer) {
        let container = AppGroupContainerResolver.resolve()
        let active = ServerStore.loadPersistedActiveProfile()
        return (active, container)
    }

    static func makeClient(container: ResolvedAppGroupContainer) -> HeadlessClient {
        HeadlessClient(
            transport: URLSessionHeadlessTransport(),
            cookieProvider: MacSharedSessionKeychain.shared,
            lockChecker: MacAppLockRuntimeTracker.shared,
            queueStore: OfflineCaptureQueueStore(paths: container.paths),
            hintsStore: SharedCaptureHintsStore(paths: container.paths)
        )
    }

    static func makeEntityQueryEngine() -> PocketAgentEntityQueryEngine {
        let container = AppGroupContainerResolver.resolve()
        let store = PocketAgentEntityCacheStore(paths: container.paths)
        return PocketAgentEntityQueryEngine(
            store: store,
            lockChecker: MacAppLockRuntimeTracker.shared,
            activeProfileIDProvider: {
                ServerStore.loadPersistedActiveProfile()?.id
            }
        )
    }
}

// MARK: - Dynamic AppEntity Pickers (`PocketAgentEntityCache`: Host, Bot, Vault)

/// Native `AppEntity` exposing configured PocketAgent Hub hosts (non-sensitive IDs,
/// display names, and kinds only; cleared on logout/switch/delete; refused while locked).
public struct PocketAgentHostEntity: AppEntity, Equatable, Hashable, Sendable {
    public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Host")
    public static let defaultQuery = PocketAgentHostEntityQuery()

    public let id: String
    public let displayName: String
    public let kind: String
    public let isDefault: Bool

    public init(
        id: String,
        displayName: String,
        kind: String = PocketAgentEntityKind.host.rawValue,
        isDefault: Bool = false
    ) {
        self.id = id
        self.displayName = displayName
        self.kind = kind
        self.isDefault = isDefault
    }

    public init(record: CachedHostEntityRecord) {
        self.id = record.id
        self.displayName = record.displayName
        self.kind = record.kind.rawValue
        self.isDefault = record.isDefault
    }

    public var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(
            title: "\(displayName)",
            subtitle: isDefault ? "Default Host" : "Hub Host",
            image: .init(systemName: "server.rack")
        )
    }
}

public struct PocketAgentHostEntityQuery: EntityStringQuery, Sendable {
    private let engineProvider: @Sendable () -> PocketAgentEntityQueryEngine

    public init() {
        self.engineProvider = { MacHeadlessIntentRuntime.makeEntityQueryEngine() }
    }

    public init(engine: PocketAgentEntityQueryEngine) {
        self.engineProvider = { engine }
    }

    public func entities(for identifiers: [String]) async throws -> [PocketAgentHostEntity] {
        try engineProvider().hosts(forIdentifiers: identifiers).map(PocketAgentHostEntity.init(record:))
    }

    public func entities(matching string: String) async throws -> [PocketAgentHostEntity] {
        try engineProvider().matchingHosts(string).map(PocketAgentHostEntity.init(record:))
    }

    public func suggestedEntities() async throws -> [PocketAgentHostEntity] {
        try engineProvider().suggestedHosts().map(PocketAgentHostEntity.init(record:))
    }
}

/// Native `AppEntity` exposing configured Pocket Agents (non-sensitive IDs, display names,
/// and kinds only; cleared on logout/switch/delete; refused while locked).
public struct PocketAgentBotEntity: AppEntity, Equatable, Hashable, Sendable {
    public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Pocket Agent")
    public static let defaultQuery = PocketAgentBotEntityQuery()

    public let id: String
    public let workspaceID: String
    public let displayName: String
    public let kind: String
    public let hostID: String?
    public let hostLabel: String?
    public let isDefault: Bool

    public init(
        id: String,
        workspaceID: String,
        displayName: String,
        kind: String = PocketAgentEntityKind.pocketAgent.rawValue,
        hostID: String? = nil,
        hostLabel: String? = nil,
        isDefault: Bool = false
    ) {
        self.id = id
        self.workspaceID = workspaceID
        self.displayName = displayName
        self.kind = kind
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.isDefault = isDefault
    }

    public init(record: CachedBotEntityRecord) {
        self.id = record.id
        self.workspaceID = record.workspaceID
        self.displayName = record.displayName
        self.kind = record.kind.rawValue
        self.hostID = record.hostID
        self.hostLabel = record.hostLabel
        self.isDefault = record.isDefault
    }

    public var displayRepresentation: DisplayRepresentation {
        let subtitle: LocalizedStringResource?
        if let hostLabel, !hostLabel.isEmpty {
            subtitle = "\(hostLabel)"
        } else if isDefault {
            subtitle = "Default Pocket Agent"
        } else {
            subtitle = nil
        }
        return DisplayRepresentation(
            title: "\(displayName)",
            subtitle: subtitle,
            image: .init(systemName: "sparkles")
        )
    }
}

public struct PocketAgentBotEntityQuery: EntityStringQuery, Sendable {
    private let engineProvider: @Sendable () -> PocketAgentEntityQueryEngine

    public init() {
        self.engineProvider = { MacHeadlessIntentRuntime.makeEntityQueryEngine() }
    }

    public init(engine: PocketAgentEntityQueryEngine) {
        self.engineProvider = { engine }
    }

    public func entities(for identifiers: [String]) async throws -> [PocketAgentBotEntity] {
        try engineProvider().bots(forIdentifiers: identifiers).map(PocketAgentBotEntity.init(record:))
    }

    public func entities(matching string: String) async throws -> [PocketAgentBotEntity] {
        try engineProvider().matchingBots(string).map(PocketAgentBotEntity.init(record:))
    }

    public func suggestedEntities() async throws -> [PocketAgentBotEntity] {
        try engineProvider().suggestedBots().map(PocketAgentBotEntity.init(record:))
    }
}

/// Native `AppEntity` exposing configured Notes vaults (non-sensitive IDs, display names,
/// and kinds only; cleared on logout/switch/delete; refused while locked).
public struct PocketAgentVaultEntity: AppEntity, Equatable, Hashable, Sendable {
    public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Notes Vault")
    public static let defaultQuery = PocketAgentVaultEntityQuery()

    public let id: String
    public let vaultID: String
    public let displayName: String
    public let kind: String
    public let hostID: String?
    public let hostLabel: String?

    public init(
        id: String,
        vaultID: String,
        displayName: String,
        kind: String = PocketAgentEntityKind.notesVault.rawValue,
        hostID: String? = nil,
        hostLabel: String? = nil
    ) {
        self.id = id
        self.vaultID = vaultID
        self.displayName = displayName
        self.kind = kind
        self.hostID = hostID
        self.hostLabel = hostLabel
    }

    public init(record: CachedVaultEntityRecord) {
        self.id = record.id
        self.vaultID = record.vaultID
        self.displayName = record.displayName
        self.kind = record.kind.rawValue
        self.hostID = record.hostID
        self.hostLabel = record.hostLabel
    }

    public var displayRepresentation: DisplayRepresentation {
        let subtitle: LocalizedStringResource? = hostLabel.flatMap { $0.isEmpty ? nil : "\($0)" }
        return DisplayRepresentation(
            title: "\(displayName)",
            subtitle: subtitle,
            image: .init(systemName: "book.closed")
        )
    }
}

public struct PocketAgentVaultEntityQuery: EntityStringQuery, Sendable {
    private let engineProvider: @Sendable () -> PocketAgentEntityQueryEngine

    public init() {
        self.engineProvider = { MacHeadlessIntentRuntime.makeEntityQueryEngine() }
    }

    public init(engine: PocketAgentEntityQueryEngine) {
        self.engineProvider = { engine }
    }

    public func entities(for identifiers: [String]) async throws -> [PocketAgentVaultEntity] {
        try engineProvider().vaults(forIdentifiers: identifiers).map(PocketAgentVaultEntity.init(record:))
    }

    public func entities(matching string: String) async throws -> [PocketAgentVaultEntity] {
        try engineProvider().matchingVaults(string).map(PocketAgentVaultEntity.init(record:))
    }

    public func suggestedEntities() async throws -> [PocketAgentVaultEntity] {
        try engineProvider().suggestedVaults().map(PocketAgentVaultEntity.init(record:))
    }
}

// MARK: - Headless Shortcuts & Siri Intents (`HeadlessClient`)

/// Destination enum exposed to Apple Shortcuts & Siri for `CaptureToPocketAgentIntent`.
public enum HeadlessCaptureDestinationAppEnum: String, AppEnum {
    case daily
    case inbox
    case clip

    public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Capture Destination")

    public static let caseDisplayRepresentations: [HeadlessCaptureDestinationAppEnum: DisplayRepresentation] = [
        .daily: DisplayRepresentation(title: "Daily Note", image: .init(systemName: "calendar")),
        .inbox: DisplayRepresentation(title: "Inbox", image: .init(systemName: "tray.and.arrow.down")),
        .clip: DisplayRepresentation(title: "Notes Clip", image: .init(systemName: "link.badge.plus")),
    ]

    public var coreValue: HeadlessCaptureDestination {
        switch self {
        case .daily: return .daily
        case .inbox: return .inbox
        case .clip: return .clip
        }
    }
}

/// Headless Shortcuts / Siri intent capturing text or a URL straight into a chosen
/// PocketAgent Notes vault (or queueing offline when unreachable) without opening a window.
public struct CaptureToPocketAgentIntent: AppIntent {
    public static let title: LocalizedStringResource = "Capture to PocketAgent"
    public static let description = IntentDescription(
        "Captures a text note or URL to a chosen PocketAgent Notes vault (Daily Note, Inbox, or Notes Clip) without opening a window."
    )
    public static let openAppWhenRun: Bool = false

    @Parameter(title: "Text", description: "Note text or comment to save.")
    public var text: String

    @Parameter(title: "URL", description: "Optional link to clip or attach.")
    public var url: URL?

    @Parameter(title: "Destination", default: .daily)
    public var destination: HeadlessCaptureDestinationAppEnum

    @Parameter(title: "Vault", description: "Optional Notes vault to save into.")
    public var vault: PocketAgentVaultEntity?

    @Parameter(title: "Host", description: "Optional Hub host to target.")
    public var host: PocketAgentHostEntity?

    public init() {}

    public func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let (profile, container) = MacHeadlessIntentRuntime.resolveActiveProfile()
        let client = MacHeadlessIntentRuntime.makeClient(container: container)
        let resolvedHostID = vault?.hostID ?? host?.id
        let result = try await client.capture(
            profile: profile,
            text: text,
            urlString: url?.absoluteString,
            destination: destination.coreValue,
            hostID: resolvedHostID,
            vaultID: vault?.vaultID
        )
        await MainActor.run {
            NotificationCenter.default.post(
                name: MacPendingIntentRouter.headlessCaptureCompletedNotification,
                object: nil
            )
        }
        return .result(value: result.dialog, dialog: IntentDialog(stringLiteral: result.dialog))
    }
}

/// Headless Shortcuts / Siri intent checking running agents and pending approval counts
/// via `GET /api/agents/summary`, `GET /api/hub/agents/summary`, or per-host
/// `GET /h/<hostId>/api/agents/summary` (counts only — zero private prompts or commands).
public struct CheckPocketAgentStatusIntent: AppIntent {
    public static let title: LocalizedStringResource = "Check PocketAgent Status"
    public static let description = IntentDescription(
        "Checks how many agents are running and how many approvals are waiting on your PocketAgent server, Hub, or chosen host."
    )
    public static let openAppWhenRun: Bool = false

    @Parameter(title: "Host", description: "Optional Hub host to check.")
    public var host: PocketAgentHostEntity?

    public init() {}

    public func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let (profile, container) = MacHeadlessIntentRuntime.resolveActiveProfile()
        let client = MacHeadlessIntentRuntime.makeClient(container: container)
        let summary = try await client.checkStatus(
            profile: profile,
            hostID: host?.id,
            hostDisplayName: host?.displayName
        )
        let spoken: String
        if let host {
            spoken = "\(host.displayName): \(summary.spokenSummary)"
        } else {
            spoken = summary.spokenSummary
        }
        return .result(value: spoken, dialog: IntentDialog(stringLiteral: spoken))
    }
}

/// Headless Shortcuts / Siri intent sending a prompt to a chosen Pocket Agent and
/// returning structured reply text for chaining across Apple Shortcuts actions.
///
/// Strictly preserves the never-auto-approve invariant: if the agent requests tool
/// approval, stops immediately and reports `"Approval needed — open PocketAgent to review."`.
public struct AskPocketAgentIntent: AppIntent {
    public static let title: LocalizedStringResource = "Ask PocketAgent"
    public static let description = IntentDescription(
        "Sends a prompt to a chosen Pocket Agent and returns a concise reply. Tool approvals always require opening PocketAgent."
    )
    public static let openAppWhenRun: Bool = false

    @Parameter(title: "Prompt", description: "What to ask your Pocket Agent.")
    public var prompt: String

    @Parameter(title: "Pocket Agent", description: "Optional Pocket Agent to ask.")
    public var agent: PocketAgentBotEntity?

    @Parameter(title: "Host", description: "Optional Hub host to run on.")
    public var host: PocketAgentHostEntity?

    public init() {}

    public func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let (profile, container) = MacHeadlessIntentRuntime.resolveActiveProfile()
        let client = MacHeadlessIntentRuntime.makeClient(container: container)
        let resolvedHostID = agent?.hostID ?? host?.id
        let answer = try await client.askPocketAgent(
            profile: profile,
            prompt: prompt,
            agentName: agent?.displayName,
            workspaceID: agent?.workspaceID,
            hostID: resolvedHostID
        )
        let outputText = answer.snippet.isEmpty ? answer.dialog : answer.snippet
        return .result(value: outputText, dialog: IntentDialog(stringLiteral: answer.dialog))
    }
}

// MARK: - Foreground Opener Intents & AppShortcutsProvider

public struct OpenNativeQuickCaptureIntent: AppIntent {
    public static let title: LocalizedStringResource = "Open Quick Capture"
    public static let description = IntentDescription(
        "Opens PocketAgent's floating Quick Capture panel."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        await MainActor.run {
            MacPendingIntentRouter.shared.enqueue(.quickAction(.nativeCapture, hostID: nil))
        }
        return .result()
    }
}

public struct OpenAttentionInboxIntent: AppIntent {
    public static let title: LocalizedStringResource = "Open Attention Inbox"
    public static let description = IntentDescription(
        "Opens PocketAgent's Attention Inbox for pending approvals, CI failures, and due reviews."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        await MainActor.run {
            MacPendingIntentRouter.shared.enqueue(.quickAction(.openInbox, hostID: nil))
        }
        return .result()
    }
}

public struct OpenVoiceModeIntent: AppIntent {
    public static let title: LocalizedStringResource = "Open Voice Mode"
    public static let description = IntentDescription(
        "Opens PocketAgent's hands-free Voice Mode."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        await MainActor.run {
            MacPendingIntentRouter.shared.enqueue(.quickAction(.voiceMode, hostID: nil))
        }
        return .result()
    }
}

public struct OpenMeetingRecorderIntent: AppIntent {
    public static let title: LocalizedStringResource = "Record Meeting or Lecture"
    public static let description = IntentDescription(
        "Opens PocketAgent's crash-safe Meeting & Lecture audio recorder."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        await MainActor.run {
            MacPendingIntentRouter.shared.enqueue(.quickAction(.meetingRecorder, hostID: nil))
        }
        return .result()
    }
}

/// Registers PocketAgent actions with macOS Shortcuts, Siri, and Spotlight Actions.
public struct PocketAgentShortcuts: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: CheckPocketAgentStatusIntent(),
            phrases: [
                "Check \(.applicationName) status",
                "\(.applicationName) status",
                "How are my \(.applicationName) agents",
            ],
            shortTitle: "PocketAgent Status",
            systemImageName: "waveform.path.ecg"
        )
        AppShortcut(
            intent: CaptureToPocketAgentIntent(),
            phrases: [
                "Capture to \(.applicationName)",
                "Save note to \(.applicationName)",
            ],
            shortTitle: "Capture to PocketAgent",
            systemImageName: "square.and.arrow.down"
        )
        AppShortcut(
            intent: AskPocketAgentIntent(),
            phrases: [
                "Ask \(.applicationName)",
                "Ask my \(.applicationName) agent",
            ],
            shortTitle: "Ask PocketAgent",
            systemImageName: "sparkles"
        )
        AppShortcut(
            intent: OpenNativeQuickCaptureIntent(),
            phrases: [
                "Quick capture in \(.applicationName)",
                "New note in \(.applicationName)",
            ],
            shortTitle: "Quick Capture",
            systemImageName: "square.and.pencil"
        )
        AppShortcut(
            intent: OpenAttentionInboxIntent(),
            phrases: [
                "Open \(.applicationName) inbox",
                "Check \(.applicationName) approvals",
            ],
            shortTitle: "Attention Inbox",
            systemImageName: "tray.full"
        )
        AppShortcut(
            intent: OpenVoiceModeIntent(),
            phrases: [
                "Voice mode in \(.applicationName)",
                "Talk to \(.applicationName)",
            ],
            shortTitle: "Voice Mode",
            systemImageName: "waveform.circle.fill"
        )
        AppShortcut(
            intent: OpenMeetingRecorderIntent(),
            phrases: [
                "Record a meeting in \(.applicationName)",
                "Meeting recorder in \(.applicationName)",
            ],
            shortTitle: "Meeting Recorder",
            systemImageName: "record.circle"
        )
    }
}
#endif
#endif
