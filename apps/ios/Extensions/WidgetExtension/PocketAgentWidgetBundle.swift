#if canImport(WidgetKit)
import SwiftUI
import WidgetKit

@main
struct PocketAgentWidgetBundle: WidgetBundle {
    var body: some Widget {
        PocketAgentStatusWidget()
        #if canImport(ActivityKit) && PAID_RELEASE
        PocketAgentLiveActivityWidget()
        #endif
    }
}
#endif
