#if os(macOS) && canImport(WidgetKit)
import SwiftUI
import WidgetKit

/// Entry point for the `PaidRelease`-only macOS Desktop & Notification Center
/// WidgetKit extension (`com.shifamily.pocketagent.macos.widgets`, PA-428).
/// Embedded strictly inside `PocketAgentMacPaid`.
@main
struct PocketAgentMacWidgetBundle: WidgetBundle {
    var body: some Widget {
        PocketAgentMacStatusWidget()
    }
}
#endif
