#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
@preconcurrency import QuickLookUI
#if PAID_RELEASE && canImport(WidgetKit)
import WidgetKit
#endif

/// Bridges `PocketAgentMacApp` (SwiftUI `App`) and `PocketAgentMacAppDelegate` (AppKit
/// `NSApplicationDelegate`) so Services menu actions, Dock icon menu actions, incoming
/// Spotlight/Handoff `NSUserActivity` handoffs, and termination cleanup always operate on
/// the single live `MacAppState` instance regardless of SwiftUI `@NSApplicationDelegateAdaptor`
/// initialization order (PA-426).
@MainActor
final class MacAppDelegateCoordinator {
    static let shared = MacAppDelegateCoordinator()

    weak var appState: MacAppState?
    var onOpenQuickCaptureWithSelection: ((MacServicesCapturePayload) -> Void)?

    private init() {}
}

/// Handles macOS Services menu invocations ("Send to PocketAgent (Quick Capture)")
/// registered via `NSServices` in `MacApp/Info.plist` (PA-426).
///
/// Security & privacy invariants:
/// - Fails closed immediately while App Lock is active without reading or buffering the
///   external selection from `NSPasteboard`.
/// - Sanitizes text/URLs via `MacServicesCapturePolicy` and opens Quick Capture pre-filled;
///   NEVER auto-sends to any server.
@MainActor
final class MacServicesProvider: NSObject {
    @objc func captureSelectionToPocketAgent(
        _ pboard: NSPasteboard,
        userData: String?,
        error: AutoreleasingUnsafeMutablePointer<NSString?>?
    ) {
        _ = userData
        let isLocked = MacAppDelegateCoordinator.shared.appState?.isLocked
            ?? MacAppLockRuntimeTracker.shared.isLockedForHeadlessExecution()

        // Fail closed before reading pasteboard contents while App Lock is active.
        if isLocked {
            error?.pointee = MacServicesCapturePolicy.lockedErrorMessage as NSString
            MacAppDelegateCoordinator.shared.appState?.openMainWindow()
            return
        }

        var urls: [String] = []
        if let urlStr = pboard.string(forType: .URL), !urlStr.isEmpty {
            urls.append(urlStr)
        }
        var texts: [String] = []
        if let str = pboard.string(forType: .string), !str.isEmpty {
            texts.append(str)
        }

        switch MacServicesCapturePolicy.evaluate(isLocked: false, urls: urls, texts: texts) {
        case .ready(let payload):
            if let handler = MacAppDelegateCoordinator.shared.onOpenQuickCaptureWithSelection {
                handler(payload)
            } else {
                MacAppDelegateCoordinator.shared.appState?.openQuickCaptureWithSelectionAction?(payload)
            }
        case .deniedLocked(let message):
            error?.pointee = message as NSString
            MacAppDelegateCoordinator.shared.appState?.openMainWindow()
        case .emptySelection(let message):
            error?.pointee = message as NSString
        }
    }
}

/// Builds and executes the macOS Dock icon right-click menu (Quick Capture, Attention Inbox,
/// New Window, Voice Mode — macOS equivalent of iOS Home Screen Quick Actions, PA-426).
///
/// Re-checks `MacDockMenuPolicy.allowsExecution` on every click so locking while the Dock
/// menu is open still fails closed.
@MainActor
final class MacDockMenuController: NSObject {
    func buildMenu() -> NSMenu {
        let appState = MacAppDelegateCoordinator.shared.appState
        let isLocked = appState?.isLocked ?? MacAppLockRuntimeTracker.shared.isLockedForHeadlessExecution()
        let hasActiveServer = (appState?.serverStore.activeProfile != nil)

        let menu = NSMenu(title: "PocketAgent")
        menu.autoenablesItems = false
        let descriptors = MacDockMenuPolicy.items(isLocked: isLocked, hasActiveServer: hasActiveServer)

        for descriptor in descriptors {
            let item = NSMenuItem(
                title: descriptor.title,
                action: selector(for: descriptor.action),
                keyEquivalent: ""
            )
            item.target = self
            item.isEnabled = descriptor.isEnabled
            menu.addItem(item)
        }
        return menu
    }

    private func selector(for action: MacDockMenuAction) -> Selector {
        switch action {
        case .quickCapture: return #selector(handleQuickCapture)
        case .attentionInbox: return #selector(handleAttentionInbox)
        case .newWindow: return #selector(handleNewWindow)
        case .voiceMode: return #selector(handleVoiceMode)
        case .unlock: return #selector(handleUnlock)
        }
    }

    @objc private func handleQuickCapture() {
        guard let appState = MacAppDelegateCoordinator.shared.appState,
              MacDockMenuPolicy.allowsExecution(
                  action: .quickCapture,
                  isLocked: appState.isLocked,
                  hasActiveServer: appState.serverStore.activeProfile != nil
              ) else {
            return
        }
        appState.openQuickCaptureAction?()
    }

    @objc private func handleAttentionInbox() {
        guard let appState = MacAppDelegateCoordinator.shared.appState,
              MacDockMenuPolicy.allowsExecution(
                  action: .attentionInbox,
                  isLocked: appState.isLocked,
                  hasActiveServer: appState.serverStore.activeProfile != nil
              ) else {
            return
        }
        appState.openAttentionInboxInWindow()
    }

    @objc private func handleNewWindow() {
        guard let appState = MacAppDelegateCoordinator.shared.appState,
              MacDockMenuPolicy.allowsExecution(
                  action: .newWindow,
                  isLocked: appState.isLocked,
                  hasActiveServer: appState.serverStore.activeProfile != nil
              ) else {
            return
        }
        appState.openNewWindow()
    }

    @objc private func handleVoiceMode() {
        guard let appState = MacAppDelegateCoordinator.shared.appState,
              MacDockMenuPolicy.allowsExecution(
                  action: .voiceMode,
                  isLocked: appState.isLocked,
                  hasActiveServer: appState.serverStore.activeProfile != nil
              ) else {
            return
        }
        appState.openVoiceModeInWindow()
    }

    @objc private func handleUnlock() {
        MacAppDelegateCoordinator.shared.appState?.openMainWindow()
    }
}

/// AppKit application delegate adaptor enabling:
/// - macOS Services menu registration (`NSApp.servicesProvider`, PA-426)
/// - macOS Dock icon right-click menu (`applicationDockMenu(_:)`, PA-426)
/// - Incoming CoreSpotlight & Handoff `NSUserActivity` routing (`application(_:continue:restorationHandler:)`, PA-426)
/// - Responder-chain `QLPreviewPanel` ownership (`QLPreviewPanelController`, PA-421)
/// - Synchronous cleanup of Quick Look previews, floating mini-monitor, Handoff, and
///   in-memory on-device summaries on termination.
final class PocketAgentMacAppDelegate: NSObject, NSApplicationDelegate {
    @MainActor private lazy var servicesProvider = MacServicesProvider()
    @MainActor private lazy var dockMenuController = MacDockMenuController()

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.servicesProvider = servicesProvider
    }

    #if PAID_RELEASE
    func application(
        _ application: NSApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        _ = application
        MacRemotePushManager.shared.didRegisterForRemoteNotifications(deviceToken: deviceToken)
    }

    func application(
        _ application: NSApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        _ = application
        MacRemotePushManager.shared.didFailToRegisterForRemoteNotifications(error: error)
    }
    #endif

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        dockMenuController.buildMenu()
    }

    func application(
        _ application: NSApplication,
        continue userActivity: NSUserActivity,
        restorationHandler: @escaping ([any NSUserActivityRestoring]) -> Void
    ) -> Bool {
        _ = application
        _ = restorationHandler
        return MacAppDelegateCoordinator.shared.appState?.handleContinueUserActivity(userActivity) ?? false
    }

    func applicationWillTerminate(_ notification: Notification) {
        MacChatImageCache.shared.wipeAll()
        MacSandboxedRichRenderer.shared.wipeAll()
        MacQuickLookPresenter.shared.cancelAndDismissAll(reason: nil)
        MacFloatingMiniMonitorController.shared.teardown()
        HandoffManager.shared.invalidate()
        MacOnDeviceSummaryManager.shared.clearAll()
        if let appState = MacAppDelegateCoordinator.shared.appState {
            appState.handleApplicationWillTerminate()
        } else if UserDefaults.standard.bool(forKey: MacAppLockManager.enabledDefaultsKey) {
            let paths = AppGroupContainerResolver.resolve().paths
            if MacSharedAppLockLifecycle.persistLockedOnTermination(
                isAppLockEnabled: true,
                paths: paths
            ) {
                #if PAID_RELEASE && canImport(WidgetKit)
                WidgetCenter.shared.reloadTimelines(ofKind: MacPaidExtensionIdentifiers.statusWidgetKind)
                WidgetCenter.shared.reloadAllTimelines()
                #endif
            }
        }
    }

    nonisolated override func acceptsPreviewPanelControl(_ panel: QLPreviewPanel!) -> Bool {
        MainActor.assumeIsolated {
            MacQuickLookPresenter.shared.acceptsPreviewPanelControl()
        }
    }

    nonisolated override func beginPreviewPanelControl(_ panel: QLPreviewPanel!) {
        MainActor.assumeIsolated {
            if let panel {
                MacQuickLookPresenter.shared.beginPreviewPanelControl(panel)
            }
        }
    }

    nonisolated override func endPreviewPanelControl(_ panel: QLPreviewPanel!) {
        MainActor.assumeIsolated {
            if let panel {
                MacQuickLookPresenter.shared.endPreviewPanelControl(panel)
            }
        }
    }
}
#endif
