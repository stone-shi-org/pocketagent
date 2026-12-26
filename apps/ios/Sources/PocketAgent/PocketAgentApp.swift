#if canImport(UIKit)
import PocketAgentCore
import PocketAgentUI
import SwiftUI

/// Kept intentionally minimal so unit tests link against `PocketAgentCore`
/// without colliding on `@main`.
@main
struct PocketAgentApp: App {
    @UIApplicationDelegateAdaptor(PocketAgentAppDelegate.self) private var appDelegate
    @StateObject private var store = ServerStore()
    @StateObject private var appLock = AppLockManager()

    init() {
        WebCacheManager.shared.configureSharedCache()
        LocalNotificationService.shared.configure()
        NetworkPathObserver.shared.start()
        WatchConnectivityBridge.shared.activate()
        HomeQuickActionsManager.registerShortcutItems()
    }

    var body: some Scene {
        WindowGroup(id: WindowLaunchRequest.sceneID, for: WindowLaunchRequest.self) { $request in
            RootShellView(
                store: store,
                appLock: appLock,
                launchRequest: request
            )
            .handlesExternalEvents(preferring: ["*"], allowing: ["*"])
        }
        .handlesExternalEvents(matching: ["*"])
        .commands {
            PocketAgentMenuCommands(appLock: appLock)
        }
    }
}
#endif
