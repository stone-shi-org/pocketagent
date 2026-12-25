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

/// Headless Siri & Shortcuts intent capturing text or a URL straight into PocketAgent
/// Notes (or queueing offline when unreachable) without opening the app.
public struct CaptureToPocketAgentIntent: AppIntent {
    public static let title: LocalizedStringResource = "Capture to PocketAgent"
    public static let description = IntentDescription(
        "Captures a text note or URL to your PocketAgent Daily Note, Inbox, or Notes Clip without opening the app."
    )
    public static let openAppWhenRun: Bool = false

    @Parameter(title: "Text", description: "Note text or comment to save.")
    public var text: String

    @Parameter(title: "URL", description: "Optional link to clip or attach.")
    public var url: URL?

    @Parameter(title: "Destination", default: .daily)
    public var destination: HeadlessCaptureDestinationAppEnum

    public init() {}

    public func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let (profile, container) = HeadlessIntentRuntime.resolveActiveProfile()
        let client = HeadlessIntentRuntime.makeClient(container: container)
        let result = try await client.capture(
            profile: profile,
            text: text,
            urlString: url?.absoluteString,
            destination: destination.coreValue
        )
        return .result(value: result.dialog, dialog: IntentDialog(stringLiteral: result.dialog))
    }
}

/// Headless Siri & Shortcuts intent checking running agents and pending approval counts
/// via `GET /api/agents/summary` or `GET /api/hub/agents/summary` (counts only — zero
/// private prompts, titles, or shell commands exposed).
public struct CheckPocketAgentStatusIntent: AppIntent {
    public static let title: LocalizedStringResource = "Check PocketAgent Status"
    public static let description = IntentDescription(
        "Checks how many agents are running and how many approvals are waiting on your PocketAgent server or Hub."
    )
    public static let openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let (profile, container) = HeadlessIntentRuntime.resolveActiveProfile()
        let client = HeadlessIntentRuntime.makeClient(container: container)
        let summary = try await client.checkStatus(profile: profile)
        let spoken = summary.spokenSummary
        return .result(value: spoken, dialog: IntentDialog(stringLiteral: spoken))
    }
}

/// Headless Siri & Shortcuts intent sending a prompt to a Pocket Agent and returning
/// a concise response snippet without opening the app.
///
/// Strictly preserves the never-auto-approve invariant: if the agent requests tool
/// approval, reports "Approval needed — open PocketAgent to review." and never approves
/// or executes raw shell commands.
public struct AskPocketAgentIntent: AppIntent {
    public static let title: LocalizedStringResource = "Ask PocketAgent"
    public static let description = IntentDescription(
        "Sends a prompt to a Pocket Agent and returns a concise reply. Tool approvals always require opening PocketAgent."
    )
    public static let openAppWhenRun: Bool = false

    @Parameter(title: "Prompt", description: "What to ask your Pocket Agent.")
    public var prompt: String

    @Parameter(title: "Agent Name", description: "Optional name of a specific Pocket Agent.")
    public var agentName: String?

    public init() {}

    public func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let (profile, container) = HeadlessIntentRuntime.resolveActiveProfile()
        let client = HeadlessIntentRuntime.makeClient(container: container)
        let answer = try await client.askPocketAgent(
            profile: profile,
            prompt: prompt,
            agentName: agentName
        )
        return .result(value: answer.dialog, dialog: IntentDialog(stringLiteral: answer.dialog))
    }
}
#endif
