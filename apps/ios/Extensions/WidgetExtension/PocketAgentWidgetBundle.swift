#if canImport(WidgetKit)
import SwiftUI
import WidgetKit

@main
struct PocketAgentWidgetBundle: WidgetBundle {
    var body: some Widget {
        PocketAgentStatusWidget()
        PocketAgentStandByWidget()
        #if canImport(ActivityKit) && PAID_RELEASE
        PocketAgentLiveActivityWidget()
        #endif
        #if canImport(AppIntents)
        if #available(iOS 18.0, *) {
            QuickCaptureControl()
            VoiceAssistControl()
            AgentsStatusControl()
        }
        #endif
    }
}
#endif
