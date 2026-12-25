#if canImport(WidgetKit) && canImport(AppIntents)
import AppIntents
import Foundation
import PocketAgentCore
import SwiftUI
import WidgetKit

// MARK: - iOS 18+ URL-opening Control Intents (open app only; App Lock enforced in-app)

/// Opens PocketAgent's zero-load Native Quick Capture (`pocketagent://native-capture`).
/// Runs inside the widget extension (`openAppWhenRun = false`) and delegates URL opening
/// to iOS's `OpenURLIntent`, which delivers the URL to `RootShellView.onOpenURL` where
/// `AppLockPolicy` defers it until unlock when App Lock is active.
@available(iOS 18.0, *)
struct OpenQuickCaptureControlIntent: AppIntent {
    static let title: LocalizedStringResource = "Quick Capture"
    static let description = IntentDescription("Opens PocketAgent instant Quick Capture.")
    static let openAppWhenRun: Bool = false
    static let isDiscoverable: Bool = false

    init() {}

    func perform() async throws -> some IntentResult & OpensIntent {
        .result(opensIntent: OpenURLIntent(WidgetDeepLinks.nativeCaptureURL()))
    }
}

/// Opens PocketAgent's Voice Assist entry (`pocketagent://voice`).
/// Never accesses the microphone or starts audio inside the extension; the host app
/// defers the route until unlock whenever App Lock is active.
@available(iOS 18.0, *)
struct OpenVoiceAssistControlIntent: AppIntent {
    static let title: LocalizedStringResource = "Voice Assist"
    static let description = IntentDescription("Opens PocketAgent voice mode (respects App Lock).")
    static let openAppWhenRun: Bool = false
    static let isDiscoverable: Bool = false

    init() {}

    func perform() async throws -> some IntentResult & OpensIntent {
        .result(opensIntent: OpenURLIntent(WidgetDeepLinks.voiceURL()))
    }
}

/// Opens PocketAgent's Agents & Approvals dashboard (`pocketagent://agents`).
/// Never approves or mutates anything from the Lock Screen or Control Center.
@available(iOS 18.0, *)
struct OpenAgentsStatusControlIntent: AppIntent {
    static let title: LocalizedStringResource = "Agents & Approvals"
    static let description = IntentDescription("Opens PocketAgent Agents and pending Approvals.")
    static let openAppWhenRun: Bool = false
    static let isDiscoverable: Bool = false

    init() {}

    func perform() async throws -> some IntentResult & OpensIntent {
        .result(opensIntent: OpenURLIntent(WidgetDeepLinks.agentsURL()))
    }
}

/// Opens one allowlisted pinned shortcut from a Small widget button on iOS 18+.
@available(iOS 18.0, *)
struct OpenPinnedShortcutControlIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Pinned Shortcut"
    static let description = IntentDescription("Opens the allowlisted shortcut pinned to PocketAgent Status.")
    static let openAppWhenRun: Bool = false
    static let isDiscoverable: Bool = false

    @Parameter(title: "Shortcut")
    var shortcut: WidgetPinnedShortcutAppEnum

    init() {
        self.shortcut = .openApprovals
    }

    init(shortcut: WidgetPinnedShortcutAppEnum) {
        self.shortcut = shortcut
    }

    func perform() async throws -> some IntentResult & OpensIntent {
        let target = shortcut.coreValue.deepLinkURL ?? WidgetDeepLinks.agentsURL()
        return .result(opensIntent: OpenURLIntent(target))
    }
}

// MARK: - iOS 18+ Control Center & Lock Screen Corner Controls

/// Control Center and Lock Screen bottom-corner button launching Native Quick Capture
/// (`pocketagent://native-capture`).
@available(iOS 18.0, *)
struct QuickCaptureControl: ControlWidget {
    static let kind = "com.shifamily.pocketagent.control.quick-capture"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenQuickCaptureControlIntent()) {
                Label("Quick Capture", systemImage: "square.and.pencil")
            }
        }
        .displayName("Quick Capture")
        .description("Launch PocketAgent instant Quick Capture from Control Center or the Lock Screen.")
    }
}

/// Control Center and Lock Screen bottom-corner button launching Voice Assist
/// (`pocketagent://voice`, deferred until unlock when App Lock is active).
@available(iOS 18.0, *)
struct VoiceAssistControl: ControlWidget {
    static let kind = "com.shifamily.pocketagent.control.voice"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenVoiceAssistControlIntent()) {
                Label("Voice Assist", systemImage: "waveform.circle")
            }
        }
        .displayName("Voice Assist")
        .description("Launch PocketAgent straight into voice mode (respects App Lock).")
    }
}

/// Control Center and Lock Screen bottom-corner button opening Agents & Approvals
/// (`pocketagent://agents`).
@available(iOS 18.0, *)
struct AgentsStatusControl: ControlWidget {
    static let kind = "com.shifamily.pocketagent.control.agents"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            ControlWidgetButton(action: OpenAgentsStatusControlIntent()) {
                Label("Agents & Approvals", systemImage: "cpu")
            }
        }
        .displayName("Agents & Approvals")
        .description("Open PocketAgent Agents and pending Approvals.")
    }
}
#endif
