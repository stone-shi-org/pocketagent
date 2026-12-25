import PocketAgentWatchCore
import SwiftUI

/// Minimal pure-SwiftUI watchOS 10+ companion app (zero WebView, zero credentials).
/// Communicates exclusively with the paired iPhone app over `WatchConnectivity`.
@main
struct PocketAgentWatchApp: App {
    @StateObject private var sessionManager = WatchSessionManager.shared

    init() {
        WatchSessionManager.shared.activate()
    }

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                WatchStatusView(sessionManager: sessionManager)
            }
        }
    }
}
