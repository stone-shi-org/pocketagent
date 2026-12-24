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

/// Exposes PocketAgent intents to Siri, Spotlight, Shortcuts, and the iPhone Action Button.
public struct PocketAgentShortcuts: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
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
    }
}
#endif
#endif
