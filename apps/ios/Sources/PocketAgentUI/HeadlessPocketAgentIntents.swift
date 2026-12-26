#if canImport(UIKit) && canImport(AppIntents)
import AppIntents
import Foundation
import PocketAgentCore

/// Runtime App Lock checker for headless Siri / Shortcuts intents.
///
/// Reads `AppLockRuntimeTracker.shared`, which defaults to locked whenever App Lock
/// is enabled in `UserDefaults` (so a cold headless background launch refuses
/// execution with "Unlock PocketAgent to continue." until the user unlocks).
public struct RuntimeHeadlessAppLockChecker: HeadlessAppLockChecker, Sendable {
    public init() {}

    public func isLockedForHeadlessExecution() -> Bool {
        AppLockRuntimeTracker.shared.isLockedForHeadlessExecution()
    }
}

/// Shared factory building a headless client backed by Keychain cookies, cached
/// server/vault hints, and `OfflineCaptureQueueStore` (zero `WKWebView` boot).
enum HeadlessIntentRuntime {
    static func resolveActiveProfile() -> (profile: ServerProfile?, container: ResolvedAppGroupContainer) {
        let container = AppGroupContainerResolver.resolve()
        let snapshotStore = SharedServerSnapshotStore(paths: container.paths)
        if let active = snapshotStore.load()?.activeProfile {
            return (active, container)
        }
        // Fallback to UserDefaults `ServerStore` (available in-process on FreeDev & PaidRelease).
        let defaultsStore = SharedDefaultsServerFallback.loadActiveProfile()
        return (defaultsStore, container)
    }

    static func makeClient(container: ResolvedAppGroupContainer) -> HeadlessClient {
        HeadlessClient(
            transport: URLSessionHeadlessTransport(),
            cookieProvider: SharedSessionKeychain.shared,
            lockChecker: RuntimeHeadlessAppLockChecker(),
            queueStore: OfflineCaptureQueueStore(paths: container.paths),
            hintsStore: SharedCaptureHintsStore(paths: container.paths)
        )
    }
}

private enum SharedDefaultsServerFallback {
    private static let profilesKey = "com.shifamily.pocketagent.servers.v1"
    private static let activeIDKey = "com.shifamily.pocketagent.activeServerID.v1"

    static func loadActiveProfile(defaults: UserDefaults = .standard) -> ServerProfile? {
        guard let data = defaults.data(forKey: profilesKey),
              let profiles = try? JSONDecoder().decode([ServerProfile].self, from: data),
              !profiles.isEmpty else {
            return nil
        }
        if let rawID = defaults.string(forKey: activeIDKey),
           let uuid = UUID(uuidString: rawID),
           let match = profiles.first(where: { $0.id == uuid }) {
            return match
        }
        return profiles.first
    }
}

/// Opens the zero-load native Quick Capture & Voice Memo sheet immediately (Action Button / Shortcut).
public struct OpenNativeQuickCaptureIntent: AppIntent {
    public static let title: LocalizedStringResource = "Native Quick Capture"
    public static let description = IntentDescription(
        "Opens PocketAgent's instant native Quick Capture and voice memo sheet without waiting for the WebView."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        await MainActor.run {
            PendingIntentRouter.shared.enqueue(.quickAction(.nativeCapture, hostID: nil))
        }
        return .result()
    }
}

/// Opens the crash-safe background Meeting & Lecture recorder (`pocketagent://meeting-recorder`).
public struct OpenMeetingRecorderIntent: AppIntent {
    public static let title: LocalizedStringResource = "Record Meeting or Lecture"
    public static let description = IntentDescription(
        "Opens PocketAgent's crash-safe background Meeting & Lecture audio recorder."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        await MainActor.run {
            PendingIntentRouter.shared.enqueue(.quickAction(.meetingRecorder, hostID: nil))
        }
        return .result()
    }
}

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

/// Headless Siri & Shortcuts intent capturing text or a URL straight into a chosen
/// PocketAgent Notes vault (or queueing offline when unreachable) without opening the app.
///
/// Upgraded in PA-363 with dynamic `PocketAgentVaultEntity` and `PocketAgentHostEntity`
/// pickers so Shortcuts users select real vaults and Hub hosts from live dropdowns and
/// chain structured outputs across actions.
public struct CaptureToPocketAgentIntent: AppIntent {
    public static let title: LocalizedStringResource = "Capture to PocketAgent"
    public static let description = IntentDescription(
        "Captures a text note or URL to a chosen PocketAgent Notes vault (Daily Note, Inbox, or Notes Clip) without opening the app."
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
        let (profile, container) = HeadlessIntentRuntime.resolveActiveProfile()
        let client = HeadlessIntentRuntime.makeClient(container: container)
        let resolvedHostID = vault?.hostID ?? host?.id
        let result = try await client.capture(
            profile: profile,
            text: text,
            urlString: url?.absoluteString,
            destination: destination.coreValue,
            hostID: resolvedHostID,
            vaultID: vault?.vaultID
        )
        return .result(value: result.dialog, dialog: IntentDialog(stringLiteral: result.dialog))
    }
}

/// Headless Siri & Shortcuts intent checking running agents and pending approval counts
/// via `GET /api/agents/summary`, `GET /api/hub/agents/summary`, or per-host
/// `GET /h/<hostId>/api/agents/summary` (counts only — zero private prompts, titles, or commands).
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
        let (profile, container) = HeadlessIntentRuntime.resolveActiveProfile()
        let client = HeadlessIntentRuntime.makeClient(container: container)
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

/// Headless Siri & Shortcuts intent sending a prompt to a chosen Pocket Agent and
/// returning structured reply text for chaining across Apple Shortcuts actions.
///
/// Upgraded in PA-363 with dynamic `PocketAgentBotEntity` and `PocketAgentHostEntity`
/// pickers. Strictly preserves the never-auto-approve invariant: if the agent requests
/// tool approval, reports "Approval needed — open PocketAgent to review." and never
/// approves or executes raw shell commands.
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
        let (profile, container) = HeadlessIntentRuntime.resolveActiveProfile()
        let client = HeadlessIntentRuntime.makeClient(container: container)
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
#endif
