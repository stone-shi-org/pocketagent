#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore

/// Queued navigation emitted by `AppIntents` or `UNUserNotificationCenter` responses.
public struct PendingNavigationRequest: Equatable, Sendable {
    public let id: UUID
    public let deepLink: PocketAgentDeepLink
    public let actionOverride: DeepLinkAction?
    public let notificationTag: String?
    public let expectedOrigin: Origin?

    public init(
        id: UUID = UUID(),
        deepLink: PocketAgentDeepLink,
        actionOverride: DeepLinkAction? = nil,
        notificationTag: String? = nil,
        expectedOrigin: Origin? = nil
    ) {
        self.id = id
        self.deepLink = deepLink
        self.actionOverride = actionOverride
        self.notificationTag = notificationTag
        self.expectedOrigin = expectedOrigin
    }
}

/// Shared coordinator letting `AppIntents` and notification taps hand a navigation
/// request to the active SwiftUI scene without duplicating across iPad windows.
@MainActor
public final class PendingIntentRouter: ObservableObject {
    public static let shared = PendingIntentRouter()

    @Published public private(set) var pending: PendingNavigationRequest?

    public init() {}

    public func enqueue(_ request: PendingNavigationRequest) {
        pending = request
    }

    public func enqueue(_ deepLink: PocketAgentDeepLink) {
        pending = PendingNavigationRequest(deepLink: deepLink)
    }

    @discardableResult
    public func consume() -> PendingNavigationRequest? {
        let current = pending
        pending = nil
        return current
    }
}

#if canImport(AppIntents)
import AppIntents

/// Opens the Agents & Approvals fleet view (`#/hub/agents` on Hub, `#/agents` standalone).
public struct OpenAgentsIntent: AppIntent {
    public static let title: LocalizedStringResource = "Open Agents & Approvals"
    public static let description = IntentDescription(
        "Opens PocketAgent's live Agents and pending Approvals dashboard."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        await MainActor.run {
            PendingIntentRouter.shared.enqueue(.quickAction(.openAgents, hostID: nil))
        }
        return .result()
    }
}

/// Opens PocketAgent's Notes Quick Capture sheet.
public struct QuickCaptureNoteIntent: AppIntent {
    public static let title: LocalizedStringResource = "Quick Capture to Notes"
    public static let description = IntentDescription(
        "Opens PocketAgent directly to the Notes quick capture sheet."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        await MainActor.run {
            PendingIntentRouter.shared.enqueue(.quickAction(.quickCapture, hostID: nil))
        }
        return .result()
    }
}

/// Opens the most recently visited Ink Notebook breakout (`#/breakout/ink/...`).
public struct OpenInkNotebookIntent: AppIntent {
    public static let title: LocalizedStringResource = "Open Ink Notebook"
    public static let description = IntentDescription(
        "Reopens your most recent PocketAgent Ink Notebook in breakout mode."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        await MainActor.run {
            PendingIntentRouter.shared.enqueue(.quickAction(.openInkNotebook, hostID: nil))
        }
        return .result()
    }
}

/// Opens PocketAgent's full-screen native Voice Mode overlay (`pocketagent://voice-mode`).
public struct OpenVoiceModeIntent: AppIntent {
    public static let title: LocalizedStringResource = "Open Voice Mode"
    public static let description = IntentDescription(
        "Opens PocketAgent's full-screen hands-free Voice Mode."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult {
        await MainActor.run {
            PendingIntentRouter.shared.enqueue(.quickAction(.voiceMode, hostID: nil))
        }
        return .result()
    }
}

/// Exposes PocketAgent intents to Siri, Spotlight, Shortcuts, and the iPhone Action Button.
public struct PocketAgentShortcuts: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: OpenVoiceModeIntent(),
            phrases: [
                "Voice mode in \(.applicationName)",
                "Start \(.applicationName) voice mode",
                "Talk to \(.applicationName)",
            ],
            shortTitle: "Voice Mode",
            systemImageName: "waveform.circle.fill"
        )
        AppShortcut(
            intent: OpenAgentsIntent(),
            phrases: [
                "Open \(.applicationName) agents",
                "Check \(.applicationName) approvals",
                "Show agents in \(.applicationName)",
            ],
            shortTitle: "Agents & Approvals",
            systemImageName: "cpu"
        )
        AppShortcut(
            intent: QuickCaptureNoteIntent(),
            phrases: [
                "Quick capture in \(.applicationName)",
                "Capture a note in \(.applicationName)",
                "New note in \(.applicationName)",
            ],
            shortTitle: "Quick Capture",
            systemImageName: "square.and.pencil"
        )
        AppShortcut(
            intent: OpenInkNotebookIntent(),
            phrases: [
                "Open \(.applicationName) ink notebook",
                "Open my notebook in \(.applicationName)",
                "Sketch in \(.applicationName)",
            ],
            shortTitle: "Ink Notebook",
            systemImageName: "pencil.tip.crop.circle"
        )
        AppShortcut(
            intent: OpenNativeQuickCaptureIntent(),
            phrases: [
                "Voice memo in \(.applicationName)",
                "Native capture in \(.applicationName)",
                "Instant capture in \(.applicationName)",
            ],
            shortTitle: "Native Capture",
            systemImageName: "mic.badge.plus"
        )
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
            intent: OpenMeetingRecorderIntent(),
            phrases: [
                "Record a meeting in \(.applicationName)",
                "Record a lecture in \(.applicationName)",
                "Meeting recorder in \(.applicationName)",
            ],
            shortTitle: "Meeting Recorder",
            systemImageName: "record.circle"
        )
    }
}
#endif
#endif
