#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI
import WebKit

/// Handles `WKDownload` transfers on macOS by prompting the user with a native
/// `NSSavePanel` pre-populated with a `FilenameSanitizer`-cleaned filename.
@MainActor
final class MacDownloadHandler: NSObject, WKDownloadDelegate {
    private weak var windowProvider: NSWindow?
    private var activeDownloads: Set<ObjectIdentifier> = []

    init(window: NSWindow? = nil) {
        self.windowProvider = window
        super.init()
    }

    func attach(_ download: WKDownload, window: NSWindow?) {
        self.windowProvider = window
        download.delegate = self
        activeDownloads.insert(ObjectIdentifier(download))
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping @MainActor (URL?) -> Void
    ) {
        let safeName = FilenameSanitizer.sanitize(suggestedFilename)
        let panel = NSSavePanel()
        panel.nameFieldStringValue = safeName
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false

        let targetWindow = windowProvider ?? NSApp.keyWindow
        if let targetWindow {
            panel.beginSheetModal(for: targetWindow) { responseCode in
                completionHandler(responseCode == .OK ? panel.url : nil)
            }
        } else {
            panel.begin { responseCode in
                completionHandler(responseCode == .OK ? panel.url : nil)
            }
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        activeDownloads.remove(ObjectIdentifier(download))
    }

    func download(
        _ download: WKDownload,
        didFailWithError error: Error,
        resumeData: Data?
    ) {
        activeDownloads.remove(ObjectIdentifier(download))
    }
}

/// Breaks the strong reference `WKUserContentController` retains on script message handlers.
@MainActor
private final class WeakMacScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?

    init(target: WKScriptMessageHandler) {
        self.target = target
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

/// Loads `BridgeScript.js` from the app bundle and wraps it with `platform: 'macos'`.
@MainActor
private enum MacBridgeScriptLoader {
    static func makeUserScript(allowedOrigin: Origin, serverId: String?) -> WKUserScript? {
        guard let url = Bundle.main.url(forResource: "BridgeScript", withExtension: "js"),
              let source = try? String(contentsOf: url, encoding: .utf8) else {
            return nil
        }
        let version = AppMetadata.shortVersion
        let config = BridgeBootstrapConfig.makeMacOS(
            appVersion: version,
            allowedOrigin: allowedOrigin,
            serverId: serverId
        )
        guard let wrapped = BridgeJSON.wrapBridgeScript(source: source, config: config) else {
            return nil
        }
        return WKUserScript(
            source: wrapped,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true,
            in: .page
        )
    }
}

/// Per-window bridge handle so `MacAppState` can route directly to a specific
/// registered `MacShellWindowView` without relying on broadcast notifications
/// or `isKeyWindow` timing races, keeping `loadedProfileID` in lockstep with
/// `WKWebView`'s configured `OriginGuard`.
@MainActor
public final class MacShellWindowBridgeController: ObservableObject {
    struct PendingWebNavigation {
        let payload: NativeNavigateEventPayload
        let fallbackURL: URL?
        let expectedProfileID: UUID
    }

    public var loadedProfileID: UUID?
    public weak var attachedWindow: NSWindow?
    @Published public var currentURL: URL?
    /// True while this window is presenting the Native Fast-Path surface (`MacNativeHomeView` /
    /// `MacNativeChatView`) rather than `WKWebView`.
    @Published public var isNativeFastPathActive: Bool = false
    /// Same-origin URL representing the currently selected native target (or inspected session)
    /// so `MacWorkspaceInspectorView`, toolbar badges, and Route Handoff QR stay synchronized.
    @Published public var nativeTargetURL: URL?
    /// Latest window title/subtitle reported by `WKWebView` via `setWindowTitle`.
    @Published public var webWindowTitle: WindowTitlePayload?
    /// Current native PTY terminal font size (pt), synchronized for the window More menu.
    @Published public var terminalFontSizePt: Int = MacTerminalFontZoom.defaultFontSizePt
    /// Current Notes folder tree visibility, synchronized for the window More menu.
    @Published public var notesShowsSidebar: Bool = true
    /// True when the active embedded Note can enter Quick Edit.
    @Published public var notesCanQuickEdit: Bool = false
    /// True when the active embedded Note has wikilink back-history.
    @Published public var notesCanNavigateBack: Bool = false
    /// Number of annotations on the active embedded Note.
    @Published public var notesAnnotationCount: Int = 0
    /// True when the active embedded Note is showing its Annotations panel.
    @Published public var notesShowsAnnotations: Bool = false
    /// True when the active embedded Note is eligible for on-device summarization.
    @Published public var notesCanSummarize: Bool = false
    /// Monotonic revision bumped whenever any surface action closure toggles between `nil` and non-`nil`
    /// so key-window menu bar capabilities stay live even when no other `@Published` property changes.
    @Published public private(set) var surfaceActionRevision: UInt64 = 0

    var navigateHandler: (@MainActor (NativeNavigateEventPayload, URL?, UUID) -> Void)?
    var dispatchDiffAskAgentHandler: (@MainActor (DiffViewerAskAgentPayload) -> Bool)?
    var nativeDiffAskAgentHandler: (@MainActor (DiffViewerAskAgentPayload) -> Bool)?
    var dispatchChromeActionHandler: (@MainActor (NativeChromeActionPayload) -> Bool)?
    var reloadHandler: (@MainActor () -> Void)?
    var pendingNavigation: PendingWebNavigation?
    var pendingChromeAction: NativeChromeActionPayload?

    // Per-window surface action closures registered by the active embedded detail view
    // so the single window toolbar's More menu and menu bar commands act on this exact window without duplicates.
    var terminalZoomInHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: terminalZoomInHandler != nil) }
    }
    var terminalZoomOutHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: terminalZoomOutHandler != nil) }
    }
    var terminalZoomResetHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: terminalZoomResetHandler != nil) }
    }
    var terminalShowLinksHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: terminalShowLinksHandler != nil) }
    }
    var terminalSummarizeHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: terminalSummarizeHandler != nil) }
    }

    var notesToggleSidebarHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: notesToggleSidebarHandler != nil) }
    }
    var notesRefreshVaultHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: notesRefreshVaultHandler != nil) }
    }
    var notesQuickEditHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: notesQuickEditHandler != nil) }
    }
    var notesToggleAnnotationsHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: notesToggleAnnotationsHandler != nil) }
    }
    var notesNavigateBackHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: notesNavigateBackHandler != nil) }
    }
    var notesReloadNoteHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: notesReloadNoteHandler != nil) }
    }
    var notesSummarizeNoteHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: notesSummarizeNoteHandler != nil) }
    }

    var docWorkspaceRefreshHandler: (@MainActor () -> Void)? {
        didSet { bumpSurfaceRevisionIfPresenceChanged(oldPresent: oldValue != nil, newPresent: docWorkspaceRefreshHandler != nil) }
    }

    private func bumpSurfaceRevisionIfPresenceChanged(oldPresent: Bool, newPresent: Bool) {
        if oldPresent != newPresent {
            surfaceActionRevision &+= 1
        }
    }

    public init() {}

    public func clearTerminalSurfaceActions() {
        terminalZoomInHandler = nil
        terminalZoomOutHandler = nil
        terminalZoomResetHandler = nil
        terminalShowLinksHandler = nil
        terminalSummarizeHandler = nil
        terminalFontSizePt = MacTerminalFontZoom.defaultFontSizePt
    }

    public func clearNotesBrowserSurfaceActions() {
        notesToggleSidebarHandler = nil
        notesRefreshVaultHandler = nil
        notesShowsSidebar = true
    }

    public func clearNoteReaderSurfaceActions() {
        notesQuickEditHandler = nil
        notesToggleAnnotationsHandler = nil
        notesNavigateBackHandler = nil
        notesReloadNoteHandler = nil
        notesSummarizeNoteHandler = nil
        notesCanQuickEdit = false
        notesCanNavigateBack = false
        notesAnnotationCount = 0
        notesShowsAnnotations = false
        notesCanSummarize = false
    }

    public func clearDocWorkspaceSurfaceActions() {
        docWorkspaceRefreshHandler = nil
    }

    public func clearAllSurfaceActions() {
        clearTerminalSurfaceActions()
        clearNotesBrowserSurfaceActions()
        clearNoteReaderSurfaceActions()
        clearDocWorkspaceSurfaceActions()
    }

    public var isKeyWindow: Bool {
        attachedWindow?.isKeyWindow == true
    }

    public var effectiveInspectorURL: URL? {
        isNativeFastPathActive ? nativeTargetURL : currentURL
    }

    public func navigate(payload: NativeNavigateEventPayload, fallbackURL: URL?, expectedProfileID: UUID) {
        if let navigateHandler {
            pendingNavigation = nil
            navigateHandler(payload, fallbackURL, expectedProfileID)
        } else {
            pendingNavigation = PendingWebNavigation(
                payload: payload,
                fallbackURL: fallbackURL,
                expectedProfileID: expectedProfileID
            )
        }
    }

    @discardableResult
    public func dispatchDiffAskAgent(_ payload: DiffViewerAskAgentPayload) -> Bool {
        if isNativeFastPathActive, let nativeDiffAskAgentHandler {
            return nativeDiffAskAgentHandler(payload)
        }
        return dispatchDiffAskAgentHandler?(payload) ?? false
    }

    public func reloadWebView() {
        reloadHandler?()
    }

    @discardableResult
    public func dispatchChromeAction(_ action: NativeChromeActionPayload) -> Bool {
        if let dispatchChromeActionHandler, dispatchChromeActionHandler(action) {
            pendingChromeAction = nil
            return true
        }
        pendingChromeAction = action
        return false
    }
}

/// Zero-layout `NSViewRepresentable` that tracks the hosting `NSWindow` of a
/// `MacShellWindowView`, registering it explicitly with `MacAppState` (alongside
/// its loaded server profile ID and breakout flag) and keeping focus/close state
/// synchronized so `MenuBarExtra` status windows or other servers' windows are
/// never mistakenly targeted.
private struct MacShellWindowRegistrar: NSViewRepresentable {
    let windowID: UUID
    let bridgeController: MacShellWindowBridgeController
    let isBreakout: Bool
    let appState: MacAppState
    let onNavigate: @MainActor (NativeNavigateEventPayload, URL?, UUID) -> Void
    let onShowServerSwitcher: @MainActor () -> Void
    let onPresentShell: @MainActor (MacPendingShellPresentation) -> Void
    let onWindowAttached: @MainActor () -> Void
    let onCycleTab: @MainActor (MacSessionTabShortcutAction) -> Bool

    func makeCoordinator() -> Coordinator {
        Coordinator(
            windowID: windowID,
            bridgeController: bridgeController,
            isBreakout: isBreakout,
            appState: appState,
            onNavigate: onNavigate,
            onShowServerSwitcher: onShowServerSwitcher,
            onPresentShell: onPresentShell,
            onWindowAttached: onWindowAttached,
            onCycleTab: onCycleTab
        )
    }

    func makeNSView(context: Context) -> ObserverView {
        let view = ObserverView()
        let coordinator = context.coordinator
        view.onWindowChanged = { [weak coordinator] window in
            coordinator?.attach(to: window)
        }
        return view
    }

    func updateNSView(_ nsView: ObserverView, context: Context) {
        context.coordinator.update(
            isBreakout: isBreakout,
            onNavigate: onNavigate,
            onShowServerSwitcher: onShowServerSwitcher,
            onPresentShell: onPresentShell,
            onWindowAttached: onWindowAttached,
            onCycleTab: onCycleTab
        )
        if let window = nsView.window {
            context.coordinator.attach(to: window)
        }
    }

    static func dismantleNSView(_ nsView: ObserverView, coordinator: Coordinator) {
        nsView.onWindowChanged = nil
        coordinator.detach()
    }

    @MainActor
    final class ObserverView: NSView {
        var onWindowChanged: (@MainActor (NSWindow?) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            onWindowChanged?(window)
        }
    }

    @MainActor
    final class Coordinator {
        let windowID: UUID
        let bridgeController: MacShellWindowBridgeController
        var isBreakout: Bool
        let appState: MacAppState
        var onNavigate: @MainActor (NativeNavigateEventPayload, URL?, UUID) -> Void
        var onShowServerSwitcher: @MainActor () -> Void
        var onPresentShell: @MainActor (MacPendingShellPresentation) -> Void
        var onWindowAttached: @MainActor () -> Void
        var onCycleTab: @MainActor (MacSessionTabShortcutAction) -> Bool

        private weak var attachedWindow: NSWindow?
        nonisolated(unsafe) private var observers: [NSObjectProtocol] = []
        nonisolated(unsafe) private var keyMonitor: Any?

        init(
            windowID: UUID,
            bridgeController: MacShellWindowBridgeController,
            isBreakout: Bool,
            appState: MacAppState,
            onNavigate: @escaping @MainActor (NativeNavigateEventPayload, URL?, UUID) -> Void,
            onShowServerSwitcher: @escaping @MainActor () -> Void,
            onPresentShell: @escaping @MainActor (MacPendingShellPresentation) -> Void,
            onWindowAttached: @escaping @MainActor () -> Void,
            onCycleTab: @escaping @MainActor (MacSessionTabShortcutAction) -> Bool
        ) {
            self.windowID = windowID
            self.bridgeController = bridgeController
            self.isBreakout = isBreakout
            self.appState = appState
            self.onNavigate = onNavigate
            self.onShowServerSwitcher = onShowServerSwitcher
            self.onPresentShell = onPresentShell
            self.onWindowAttached = onWindowAttached
            self.onCycleTab = onCycleTab
        }

        deinit {
            for token in observers {
                NotificationCenter.default.removeObserver(token)
            }
            if let monitor = keyMonitor {
                NSEvent.removeMonitor(monitor)
            }
        }

        func update(
            isBreakout: Bool,
            onNavigate: @escaping @MainActor (NativeNavigateEventPayload, URL?, UUID) -> Void,
            onShowServerSwitcher: @escaping @MainActor () -> Void,
            onPresentShell: @escaping @MainActor (MacPendingShellPresentation) -> Void,
            onWindowAttached: @escaping @MainActor () -> Void,
            onCycleTab: @escaping @MainActor (MacSessionTabShortcutAction) -> Bool
        ) {
            self.isBreakout = isBreakout
            self.onNavigate = onNavigate
            self.onShowServerSwitcher = onShowServerSwitcher
            self.onPresentShell = onPresentShell
            self.onWindowAttached = onWindowAttached
            self.onCycleTab = onCycleTab
            let profileID = bridgeController.loadedProfileID
            if let window = attachedWindow {
                appState.registerShellWindow(
                    id: windowID,
                    window: window,
                    profileID: profileID,
                    isBreakout: isBreakout,
                    onNavigate: onNavigate,
                    onShowServerSwitcher: onShowServerSwitcher,
                    onPresentShell: onPresentShell
                )
            } else {
                appState.updateShellWindow(id: windowID, profileID: profileID, isBreakout: isBreakout)
            }
        }

        func attach(to window: NSWindow?) {
            guard let window else {
                detach()
                return
            }
            let profileID = bridgeController.loadedProfileID
            if attachedWindow === window {
                appState.updateShellWindow(id: windowID, profileID: profileID, isBreakout: isBreakout)
                return
            }
            removeObservers()
            attachedWindow = window
            bridgeController.attachedWindow = window
            Task { @MainActor [weak self] in
                self?.onWindowAttached()
            }
            appState.registerShellWindow(
                id: windowID,
                window: window,
                profileID: profileID,
                isBreakout: isBreakout,
                onNavigate: onNavigate,
                onShowServerSwitcher: onShowServerSwitcher,
                onPresentShell: onPresentShell
            )

            let nc = NotificationCenter.default
            observers.append(nc.addObserver(
                forName: NSWindow.didBecomeMainNotification,
                object: window,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.appState.markShellWindowFocused(id: self.windowID)
                }
            })
            observers.append(nc.addObserver(
                forName: NSWindow.didBecomeKeyNotification,
                object: window,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.appState.markShellWindowFocused(id: self.windowID)
                }
            })
            observers.append(nc.addObserver(
                forName: NSWindow.didResignKeyNotification,
                object: window,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.appState.markShellWindowFocusChanged()
                }
            })
            observers.append(nc.addObserver(
                forName: NSWindow.willBeginSheetNotification,
                object: window,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.appState.markShellWindowFocusChanged()
                }
            })
            observers.append(nc.addObserver(
                forName: NSWindow.didEndSheetNotification,
                object: window,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.appState.markShellWindowFocusChanged()
                }
            })
            observers.append(nc.addObserver(
                forName: NSWindow.willCloseNotification,
                object: window,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.detach()
                }
            })

            keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                // NSEvent is not Sendable, so only the "consumed" flag leaves the isolated block.
                let consumed = MainActor.assumeIsolated { () -> Bool in
                    guard let self,
                          let win = self.attachedWindow,
                          win.isKeyWindow,
                          win.attachedSheet == nil,
                          !self.appState.isLocked else {
                        return false
                    }
                    var mods: MacTerminalKeyModifiers = []
                    if event.modifierFlags.contains(.shift) { mods.insert(.shift) }
                    if event.modifierFlags.contains(.control) { mods.insert(.control) }
                    if event.modifierFlags.contains(.option) { mods.insert(.option) }
                    if event.modifierFlags.contains(.command) { mods.insert(.command) }
                    guard let action = MacSessionTabShortcutMatcher.matchControlTabEvent(
                        keyCode: event.keyCode,
                        modifiers: mods,
                        isLocked: self.appState.isLocked,
                        tabCount: self.appState.keyWindowTabCapabilities.tabCount
                    ) else {
                        return false
                    }
                    return self.onCycleTab(action)
                }
                return consumed ? nil : event
            }
        }

        func detach() {
            removeObservers()
            attachedWindow = nil
            bridgeController.attachedWindow = nil
            appState.unregisterShellWindow(id: windowID)
        }

        private func removeObservers() {
            for token in observers {
                NotificationCenter.default.removeObserver(token)
            }
            observers.removeAll()
            if let monitor = keyMonitor {
                NSEvent.removeMonitor(monitor)
                keyMonitor = nil
            }
        }
    }
}

/// Chromeless `WKWebView` wrapper sharing `WKWebsiteDataStore.default()` cookies
/// across all macOS windows and enforcing `OriginGuard` on every JS<->Swift message.
struct MacWebViewRepresentable: NSViewRepresentable {
    let shellWindowID: UUID
    let isBreakout: Bool
    let isHiddenForFastPath: Bool
    let profile: ServerProfile
    let initialURL: URL
    let appState: MacAppState
    let bridgeController: MacShellWindowBridgeController
    let voiceModeStore: MacVoiceModeStore
    let onOpenNewWindow: (URL) -> Void
    let onShowServerSwitcher: () -> Void
    let onOpenAttentionInbox: (AttentionInboxSection?) -> Void
    let onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
    let onToast: (NativeToastPayload) -> Void
    let onLoadError: (String?) -> Void
    let onDidFinishLoad: () -> Void
    let onAuthenticationChanged: (Bool) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(
            shellWindowID: shellWindowID,
            isBreakout: isBreakout,
            isHiddenForFastPath: isHiddenForFastPath,
            profile: profile,
            appState: appState,
            bridgeController: bridgeController,
            voiceModeStore: voiceModeStore,
            onOpenNewWindow: onOpenNewWindow,
            onShowServerSwitcher: onShowServerSwitcher,
            onOpenAttentionInbox: onOpenAttentionInbox,
            onOpenDiffViewer: onOpenDiffViewer,
            onToast: onToast,
            onLoadError: onLoadError,
            onDidFinishLoad: onDidFinishLoad,
            onAuthenticationChanged: onAuthenticationChanged
        )
    }

    func makeNSView(context: Context) -> PocketAgentMacWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let ucc = WKUserContentController()
        ucc.add(WeakMacScriptMessageHandler(target: context.coordinator), name: BridgeMessageDecoder.handlerName)
        if let origin = profile.origin,
           let script = MacBridgeScriptLoader.makeUserScript(
               allowedOrigin: origin,
               serverId: profile.id.uuidString.lowercased()
           ) {
            ucc.addUserScript(script)
        }
        config.userContentController = ucc

        let webView = PocketAgentMacWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsMagnification = false
        let coordinator = context.coordinator
        webView.isDropAllowed = { [weak coordinator] in
            coordinator?.canAcceptDrop() ?? false
        }
        webView.onDropValidated = { [weak coordinator] batch in
            coordinator?.handleValidatedDrop(batch)
        }
        context.coordinator.attach(webView: webView, profile: profile)
        let launchURL = context.coordinator.resolveInitialLoadURL(defaultURL: initialURL)
        webView.load(URLRequest(url: launchURL))
        return webView
    }

    func updateNSView(_ webView: PocketAgentMacWebView, context: Context) {
        context.coordinator.updateCallbacks(
            onOpenNewWindow: onOpenNewWindow,
            onShowServerSwitcher: onShowServerSwitcher,
            onOpenAttentionInbox: onOpenAttentionInbox,
            onOpenDiffViewer: onOpenDiffViewer,
            onToast: onToast,
            onLoadError: onLoadError,
            onDidFinishLoad: onDidFinishLoad,
            onAuthenticationChanged: onAuthenticationChanged
        )
        context.coordinator.setHiddenForFastPath(isHiddenForFastPath)
        if context.coordinator.profile.id != profile.id || context.coordinator.profile.urlString != profile.urlString {
            context.coordinator.reconfigure(webView: webView, profile: profile, targetURL: initialURL)
        }
    }

    static func dismantleNSView(_ webView: PocketAgentMacWebView, coordinator: Coordinator) {
        webView.cancelActiveDrop()
        webView.isDropAllowed = nil
        webView.onDropValidated = nil
        coordinator.detachBridgeController()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: BridgeMessageDecoder.handlerName)
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        let shellWindowID: UUID
        let isBreakout: Bool
        var isHiddenForFastPath: Bool
        var profile: ServerProfile
        let appState: MacAppState
        let bridgeController: MacShellWindowBridgeController
        let voiceModeStore: MacVoiceModeStore
        var onOpenNewWindow: (URL) -> Void
        var onShowServerSwitcher: () -> Void
        var onOpenAttentionInbox: (AttentionInboxSection?) -> Void
        var onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
        var onToast: (NativeToastPayload) -> Void
        var onLoadError: (String?) -> Void
        var onDidFinishLoad: () -> Void
        var onAuthenticationChanged: (Bool) -> Void

        private weak var webView: PocketAgentMacWebView?
        private var urlObservation: NSKeyValueObservation?
        private var originGuard: OriginGuard?
        private let downloadHandler = MacDownloadHandler()
        private var activeQuickLookHandle: MacQuickLookPresentationHandle?
        private var titleState: WindowTitleStateMachine
        private var pendingNetworkChangePayload: NetworkChangeEventPayload?
        private var currentThemeSurface: ThemeSurfacePayload?
        private var hasFinishedInitialLoad = false
        nonisolated(unsafe) private var observers: [NSObjectProtocol] = []

        init(
            shellWindowID: UUID,
            isBreakout: Bool,
            isHiddenForFastPath: Bool,
            profile: ServerProfile,
            appState: MacAppState,
            bridgeController: MacShellWindowBridgeController,
            voiceModeStore: MacVoiceModeStore,
            onOpenNewWindow: @escaping (URL) -> Void,
            onShowServerSwitcher: @escaping () -> Void,
            onOpenAttentionInbox: @escaping (AttentionInboxSection?) -> Void,
            onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
            onToast: @escaping (NativeToastPayload) -> Void,
            onLoadError: @escaping (String?) -> Void,
            onDidFinishLoad: @escaping () -> Void,
            onAuthenticationChanged: @escaping (Bool) -> Void
        ) {
            self.shellWindowID = shellWindowID
            self.isBreakout = isBreakout
            self.isHiddenForFastPath = isHiddenForFastPath
            self.profile = profile
            self.appState = appState
            self.bridgeController = bridgeController
            self.voiceModeStore = voiceModeStore
            self.originGuard = OriginGuard(allowedURLString: profile.urlString)
            self.titleState = WindowTitleStateMachine(
                isLocked: appState.isLocked,
                isLoggedOut: !appState.isAuthenticated
            )
            self.onOpenNewWindow = onOpenNewWindow
            self.onShowServerSwitcher = onShowServerSwitcher
            self.onOpenAttentionInbox = onOpenAttentionInbox
            self.onOpenDiffViewer = onOpenDiffViewer
            self.onToast = onToast
            self.onLoadError = onLoadError
            self.onDidFinishLoad = onDidFinishLoad
            self.onAuthenticationChanged = onAuthenticationChanged
            super.init()
            installWindowNotifications()
            attachBridgeController()
        }

        deinit {
            for token in observers {
                NotificationCenter.default.removeObserver(token)
            }
        }

        private func attachBridgeController() {
            bridgeController.navigateHandler = { [weak self] payload, fallbackURL, expectedProfileID in
                self?.navigate(payload: payload, fallbackURL: fallbackURL, expectedProfileID: expectedProfileID)
            }
            bridgeController.dispatchDiffAskAgentHandler = { [weak self] payload in
                guard let self, !self.appState.isLocked, let webView = self.webView, let originGuard = self.originGuard,
                      originGuard.isAllowed(url: webView.url, isMainFrame: true) else {
                    return false
                }
                self.dispatchEvent(name: "pocketagent:native-diff-ask-agent", payload: payload)
                return true
            }
            bridgeController.dispatchChromeActionHandler = { [weak self] action in
                guard let self,
                      self.hasFinishedInitialLoad,
                      let webView = self.webView,
                      let originGuard = self.originGuard,
                      originGuard.isAllowed(url: webView.url, isMainFrame: true) else {
                    return false
                }
                self.dispatchEvent(name: "pocketagent:native-chrome-action", payload: action)
                return true
            }
            bridgeController.reloadHandler = { [weak self] in
                guard let self, !self.appState.isLocked, let webView = self.webView else { return }
                self.onLoadError(nil)
                webView.reload()
            }
            voiceModeStore.onNowPlayingChanged = { [weak self] snapshot in
                guard let self else { return }
                MacAudioCoordinator.shared.updateNowPlaying(snapshot, for: self.shellWindowID)
            }
            MacAudioCoordinator.shared.registerRemoteCommandHandler(for: shellWindowID) { [weak self] command in
                guard let self,
                      let action = self.voiceModeStore.actionForRemoteCommand(command) else {
                    return
                }
                self.dispatchEvent(name: "pocketagent:native-chrome-action", payload: action)
            }
        }

        func resolveInitialLoadURL(defaultURL: URL) -> URL {
            if let pending = bridgeController.pendingNavigation,
               pending.expectedProfileID == profile.id,
               let fallback = pending.fallbackURL,
               let originGuard,
               originGuard.isSameOriginNavigation(url: fallback) {
                bridgeController.pendingNavigation = nil
                return fallback
            }
            return defaultURL
        }

        func setHiddenForFastPath(_ hidden: Bool) {
            guard isHiddenForFastPath != hidden else { return }
            isHiddenForFastPath = hidden
            if hidden {
                webView?.cancelActiveDrop()
                cancelActiveQuickLook(notifyReason: .dismissed)
                let window = webView?.window ?? bridgeController.attachedWindow
                window?.appearance = nil
                window?.backgroundColor = .windowBackgroundColor
            } else {
                applyWindowTitle(titleState.effective)
                if let surface = currentThemeSurface {
                    applyThemeSurface(surface)
                }
            }
        }

        func detachBridgeController() {
            urlObservation?.invalidate()
            urlObservation = nil
            pendingNetworkChangePayload = nil
            hasFinishedInitialLoad = false
            webView?.cancelActiveDrop()
            cancelActiveQuickLook(notifyReason: .dismissed)
            appState.keepAwakeManager.releaseWebOwner(shellWindowID)
            MacAudioCoordinator.shared.setWebVoiceActive(false, for: shellWindowID)
            MacAudioCoordinator.shared.unregisterRemoteCommandHandler(for: shellWindowID)
            voiceModeStore.applyAudioLease(false)
            voiceModeStore.onNowPlayingChanged = nil
            bridgeController.navigateHandler = nil
            bridgeController.dispatchDiffAskAgentHandler = nil
            bridgeController.dispatchChromeActionHandler = nil
            bridgeController.reloadHandler = nil
            bridgeController.currentURL = nil
            bridgeController.webWindowTitle = nil
            if !bridgeController.isNativeFastPathActive {
                bridgeController.loadedProfileID = nil
                appState.updateShellWindow(id: shellWindowID, profileID: nil, isBreakout: isBreakout)
            }
        }

        /// Routes strictly inside this window only when its active profile matches
        /// `expectedProfileID`, preventing another server's route or IDs from ever
        /// landing in the wrong server's window.
        func navigate(payload: NativeNavigateEventPayload, fallbackURL: URL?, expectedProfileID: UUID) {
            guard !appState.isLocked, profile.id == expectedProfileID, let webView, let originGuard else {
                return
            }
            if hasFinishedInitialLoad && originGuard.isAllowed(url: webView.url, isMainFrame: true) {
                dispatchEvent(name: "pocketagent:navigate", payload: payload)
            } else if !hasFinishedInitialLoad && webView.isLoading {
                bridgeController.pendingNavigation = MacShellWindowBridgeController.PendingWebNavigation(
                    payload: payload,
                    fallbackURL: fallbackURL,
                    expectedProfileID: expectedProfileID
                )
            } else if let fallbackURL, originGuard.isSameOriginNavigation(url: fallbackURL) {
                webView.load(URLRequest(url: fallbackURL))
            }
        }

        func attach(webView: PocketAgentMacWebView, profile: ServerProfile) {
            self.webView = webView
            self.profile = profile
            self.originGuard = OriginGuard(allowedURLString: profile.urlString)
            bridgeController.loadedProfileID = profile.id
            bridgeController.currentURL = webView.url
            urlObservation?.invalidate()
            urlObservation = webView.observe(\.url, options: [.new]) { [weak self] _, change in
                let observedURL = change.newValue ?? nil
                Task { @MainActor [weak self] in
                    self?.bridgeController.currentURL = observedURL
                }
            }
            appState.updateShellWindow(id: shellWindowID, profileID: profile.id, isBreakout: isBreakout)
            applyWindowTitle(titleState.effective)
        }

        func updateCallbacks(
            onOpenNewWindow: @escaping (URL) -> Void,
            onShowServerSwitcher: @escaping () -> Void,
            onOpenAttentionInbox: @escaping (AttentionInboxSection?) -> Void,
            onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
            onToast: @escaping (NativeToastPayload) -> Void,
            onLoadError: @escaping (String?) -> Void,
            onDidFinishLoad: @escaping () -> Void,
            onAuthenticationChanged: @escaping (Bool) -> Void
        ) {
            self.onOpenNewWindow = onOpenNewWindow
            self.onShowServerSwitcher = onShowServerSwitcher
            self.onOpenAttentionInbox = onOpenAttentionInbox
            self.onOpenDiffViewer = onOpenDiffViewer
            self.onToast = onToast
            self.onLoadError = onLoadError
            self.onDidFinishLoad = onDidFinishLoad
            self.onAuthenticationChanged = onAuthenticationChanged
        }

        func reconfigure(webView: PocketAgentMacWebView, profile: ServerProfile, targetURL: URL) {
            self.profile = profile
            self.originGuard = OriginGuard(allowedURLString: profile.urlString)
            self.pendingNetworkChangePayload = nil
            self.currentThemeSurface = nil
            self.hasFinishedInitialLoad = false
            webView.cancelActiveDrop()
            cancelActiveQuickLook(notifyReason: .dismissed)
            appState.keepAwakeManager.releaseWebOwner(shellWindowID)
            MacAudioCoordinator.shared.setWebVoiceActive(false, for: shellWindowID)
            voiceModeStore.handleServerSwitched()
            applyWindowTitle(titleState.resetForServerSwitch())
            webView.window?.appearance = nil
            webView.underPageBackgroundColor = .windowBackgroundColor
            bridgeController.loadedProfileID = profile.id
            bridgeController.currentURL = targetURL
            bridgeController.webWindowTitle = nil
            appState.updateShellWindow(id: shellWindowID, profileID: profile.id, isBreakout: isBreakout)

            let ucc = webView.configuration.userContentController
            ucc.removeAllUserScripts()
            if let origin = profile.origin,
               let script = MacBridgeScriptLoader.makeUserScript(
                   allowedOrigin: origin,
                   serverId: profile.id.uuidString.lowercased()
               ) {
                ucc.addUserScript(script)
            }
            onLoadError(nil)
            webView.load(URLRequest(url: targetURL))
        }

        private func installWindowNotifications() {
            let nc = NotificationCenter.default
            observers.append(nc.addObserver(
                forName: .pocketAgentMacReloadActiveWindow,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, !self.appState.isLocked, !self.isHiddenForFastPath, let webView = self.webView, webView.window?.isKeyWindow == true else { return }
                    self.onLoadError(nil)
                    webView.reload()
                }
            })

            observers.append(nc.addObserver(
                forName: .pocketAgentMacGoBackActiveWindow,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, !self.appState.isLocked, !self.isHiddenForFastPath, let webView = self.webView, webView.window?.isKeyWindow == true else { return }
                    if webView.canGoBack {
                        webView.goBack()
                    } else {
                        self.dispatchEvent(
                            name: "pocketagent:navigate",
                            payload: NativeNavigateEventPayload(route: "", action: "back")
                        )
                    }
                }
            })

            observers.append(nc.addObserver(
                forName: .pocketAgentMacGoForwardActiveWindow,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, !self.appState.isLocked, !self.isHiddenForFastPath, let webView = self.webView, webView.window?.isKeyWindow == true else { return }
                    if webView.canGoForward {
                        webView.goForward()
                    }
                }
            })

            observers.append(nc.addObserver(
                forName: .pocketAgentMacAttentionAction,
                object: nil,
                queue: .main
            ) { [weak self] note in
                let scoped = note.object as? MacScopedAttentionAction
                Task { @MainActor [weak self] in
                    guard let self, !self.appState.isLocked, let scoped, scoped.profileID == self.profile.id else { return }
                    self.dispatchEvent(name: "pocketagent:attention-inbox-action", payload: scoped.payload)
                }
            })

            observers.append(nc.addObserver(
                forName: MacNetworkPathObserver.networkDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] note in
                let payload = note.userInfo?[MacNetworkPathObserver.payloadUserInfoKey] as? NetworkChangeEventPayload
                Task { @MainActor [weak self] in
                    guard let self, let payload else { return }
                    if self.appState.isLocked {
                        self.pendingNetworkChangePayload = payload
                    } else {
                        self.dispatchEvent(name: "pocketagent:network-change", payload: payload)
                    }
                }
            })

            observers.append(nc.addObserver(
                forName: MacAppLockManager.lockStateDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] note in
                let locked = (note.userInfo?[MacAppLockManager.isLockedUserInfoKey] as? Bool) ?? false
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    let effective = self.titleState.setLocked(locked)
                    self.applyWindowTitle(effective)
                    if locked {
                        self.webView?.cancelActiveDrop()
                        self.cancelActiveQuickLook(notifyReason: .locked)
                    } else if let deferred = self.pendingNetworkChangePayload {
                        self.pendingNetworkChangePayload = nil
                        self.dispatchEvent(name: "pocketagent:network-change", payload: deferred)
                    }
                }
            })

            observers.append(nc.addObserver(
                forName: .pocketAgentMacCommandPaletteResync,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, !self.appState.isLocked else { return }
                    self.dispatchEvent(
                        name: "pocketagent:native-command-palette-resync",
                        payload: CommandPaletteResyncEventPayload(reason: .unlocked)
                    )
                }
            })

            observers.append(nc.addObserver(
                forName: .pocketAgentMacOfflineNotesResync,
                object: nil,
                queue: .main
            ) { [weak self] note in
                let rawReason = note.userInfo?["reason"] as? String
                let reason = rawReason.flatMap(OfflineNotesResyncReason.init(rawValue:)) ?? .enabled
                Task { @MainActor [weak self] in
                    guard let self, !self.appState.isLocked, self.appState.offlineNotesStore.isEnabled else { return }
                    self.dispatchEvent(
                        name: "pocketagent:native-offline-notes-resync",
                        payload: OfflineNotesResyncEventPayload(reason: reason)
                    )
                }
            })

            observers.append(nc.addObserver(
                forName: MacSpotlightIndexManager.resyncRequestedNotification,
                object: nil,
                queue: .main
            ) { [weak self] note in
                let rawReason = note.userInfo?[MacSpotlightIndexManager.resyncReasonUserInfoKey] as? String
                let reason = rawReason.flatMap(SpotlightResyncReason.init(rawValue:)) ?? .enabled
                Task { @MainActor [weak self] in
                    guard let self, !self.appState.isLocked, self.appState.spotlightManager.isEnabled else { return }
                    self.dispatchEvent(
                        name: "pocketagent:native-spotlight-resync",
                        payload: SpotlightResyncEventPayload(reason: reason)
                    )
                }
            })
        }

        func canAcceptDrop() -> Bool {
            guard !appState.isLocked,
                  !isHiddenForFastPath,
                  AppLockPolicy.allows(.bridgeAction, isLocked: appState.isLocked),
                  let webView,
                  let originGuard else {
                return false
            }
            return originGuard.isAllowed(url: webView.url, isMainFrame: true)
        }

        func handleValidatedDrop(_ batch: ValidatedDropBatch) {
            guard canAcceptDrop(), let webView else { return }
            if !batch.isEmpty {
                MacNativeDropDispatcher.dispatch(batch.eventPayload, to: webView, originGuard: originGuard)
            }
            if let warning = batch.warningMessage {
                onToast(NativeToastPayload(kind: .info, message: warning))
            }
        }

        private func applyWindowTitle(_ payload: WindowTitlePayload) {
            if appState.isLocked || !appState.isAuthenticated {
                bridgeController.webWindowTitle = nil
            } else {
                bridgeController.webWindowTitle = payload
            }
            if isHiddenForFastPath && !appState.isLocked {
                return
            }
            let effective = MacToolbarModel.normalizeWebWindowTitle(
                payload,
                profileName: profile.name,
                profileHost: profile.origin?.host,
                handoffReason: nil,
                isLocked: appState.isLocked
            )
            let window = webView?.window ?? bridgeController.attachedWindow
            window?.title = effective.title
            window?.subtitle = effective.subtitle ?? ""
        }

        private func applyThemeSurface(_ payload: ThemeSurfacePayload) {
            currentThemeSurface = payload
            let color = NSColor(
                srgbRed: CGFloat(payload.rgb.redUnit),
                green: CGFloat(payload.rgb.greenUnit),
                blue: CGFloat(payload.rgb.blueUnit),
                alpha: 1.0
            )
            webView?.underPageBackgroundColor = color
            guard !isHiddenForFastPath else { return }
            let window = webView?.window ?? bridgeController.attachedWindow
            window?.backgroundColor = color
            switch payload.surface {
            case .dark, .terminal:
                window?.appearance = NSAppearance(named: .darkAqua)
            case .light:
                window?.appearance = NSAppearance(named: .aqua)
            }
        }

        private func dispatchEvent<T: Encodable>(name: String, payload: T) {
            guard let webView,
                  let originGuard,
                  originGuard.isAllowed(url: webView.url, isMainFrame: true),
                  let script = BridgeJSON.makeDispatchEventScript(
                      name: name,
                      payload: payload,
                      allowedOrigin: originGuard.allowedOrigin
                  ) else {
                return
            }
            webView.evaluateJavaScript(script, completionHandler: nil)
        }

        // MARK: - WKScriptMessageHandler (OriginGuard Enforced)

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            guard message.name == BridgeMessageDecoder.handlerName else { return }

            let frame = BridgeFrameContext(
                securityOriginScheme: message.frameInfo.securityOrigin.protocol,
                securityOriginHost: message.frameInfo.securityOrigin.host,
                securityOriginPort: message.frameInfo.securityOrigin.port,
                isMainFrame: message.frameInfo.isMainFrame,
                frameURL: message.frameInfo.request.url
            )

            let rawData: Data?
            if let str = message.body as? String {
                rawData = str.data(using: .utf8)
            } else if JSONSerialization.isValidJSONObject(message.body) {
                rawData = try? JSONSerialization.data(withJSONObject: message.body, options: [])
            } else {
                rawData = nil
            }
            guard let rawData else { return }

            guard let decoded = try? BridgeMessageDecoder.decodeAndAuthorize(
                rawData,
                frame: frame,
                originGuard: originGuard
            ) else {
                return
            }

            handleBridgeMessage(decoded)
        }

        private func handleBridgeMessage(_ message: BridgeMessage) {
            let lockAction = AppLockPolicy.evaluate(bridgeMessage: message, isLocked: appState.isLocked)
            if lockAction == .deny {
                if case .openQuickLook(let req) = message {
                    dispatchEvent(
                        name: "pocketagent:native-quicklook-result",
                        payload: QuickLookResultPayload.cancelled(requestId: req.requestId, reason: .locked)
                    )
                } else if case .openNativePdfInk(let req) = message {
                    dispatchEvent(
                        name: "pocketagent:native-pdf-ink-result",
                        payload: NativePdfInkResultPayload.cancelled(requestId: req.requestId, reason: .locked)
                    )
                }
                return
            }

            switch message {
            case .openWindow(let hashOrUrl):
                if let url = MacWindowRoutingPolicy.resolveBridgeWindowURL(
                    hashOrUrl: hashOrUrl,
                    profile: profile,
                    originGuard: originGuard
                ) {
                    onOpenNewWindow(url)
                }

            case .setWindowTitle(let payload):
                let effective = titleState.apply(payload)
                applyWindowTitle(effective)

            case .setThemeSurface(let payload):
                applyThemeSurface(payload)

            case .setKeepAwake(let active):
                // KeepAwakeState retains requested web leases in memory while locked/offline
                // and releases/re-acquires the ProcessInfo assertion automatically.
                appState.keepAwakeManager.setWebLease(active, for: shellWindowID, profileID: profile.id)

            case .syncCommandPaletteIndex(let request):
                appState.syncCommandPaletteItems(request, for: profile)

            case .openServerSwitcher:
                onShowServerSwitcher()

            case .setAuthenticated(let authenticated):
                applyWindowTitle(titleState.setAuthenticated(authenticated))
                if !authenticated {
                    pendingNetworkChangePayload = nil
                    webView?.cancelActiveDrop()
                    cancelActiveQuickLook(notifyReason: .dismissed)
                    MacAudioCoordinator.shared.setWebVoiceActive(false, for: shellWindowID)
                    voiceModeStore.handleLogout()
                }
                appState.handleAuthenticationChanged(authenticated, for: profile)
                onAuthenticationChanged(authenticated)

            case .notify(let payload):
                MacLocalNotificationManager.shared.post(payload, serverOrigin: profile.origin)
                switch payload.kind {
                case .approval:
                    appState.spokenCues.announce(
                        SpokenCueRequest(kind: .approvalNeeded),
                        isLocked: appState.isLocked,
                        isAuthenticated: appState.isAuthenticated
                    )
                case .turnComplete:
                    appState.spokenCues.announce(
                        SpokenCueRequest(kind: .agentFinished),
                        isLocked: appState.isLocked,
                        isAuthenticated: appState.isAuthenticated
                    )
                case .idle, .info:
                    break
                }

            case .showToast(let toast):
                onToast(toast)

            case .openAttentionInbox(let request):
                onOpenAttentionInbox(request.section)

            case .openDiffViewer(let request):
                onOpenDiffViewer(request)

            case .openQuickLook(let request):
                handleOpenQuickLook(request)

            case .syncOfflineNote(let request):
                appState.receiveOfflineNote(request, for: profile)

            case .setAudioActive(let active):
                let result = MacAudioCoordinator.shared.setWebVoiceActive(active, for: shellWindowID)
                if active && !result.isAcquired {
                    voiceModeStore.applyAudioLease(false)
                    if case .busy(let owner) = result {
                        onToast(NativeToastPayload(
                            kind: .info,
                            message: OnDeviceSpeechBlockReason.micBusy(owner).userMessage
                        ))
                    }
                } else {
                    voiceModeStore.applyAudioLease(active)
                }

            case .syncNavState(let payload):
                voiceModeStore.syncPendingApprovalsCount(payload.pendingApprovals)
                appState.floatingMonitor.setLocked(appState.isLocked)
                if payload.showDock || payload.routeKind != .other || payload.pendingApprovals > 0 || payload.runningAgents > 0 {
                    appState.floatingMonitor.setAuthenticated(true)
                }
                appState.floatingMonitor.applyNavCounts(
                    runningAgents: payload.runningAgents,
                    pendingApprovals: payload.pendingApprovals
                )
                if appState.serverStore.reconcileKindFromNavState(
                    id: profile.id,
                    payload: payload,
                    isAuthenticated: appState.isAuthenticated,
                    sourceOrigin: originGuard?.allowedOrigin
                ) != nil {
                    appState.syncSharedServerSnapshot()
                }

            case .showApprovalBanner(let payload):
                voiceModeStore.notePendingApprovalArrived()
                let hostLabel = resolveCachedHostLabel(hostID: payload.hostId)
                appState.spokenCues.announce(
                    SpokenCueRequest(kind: .approvalNeeded, hostLabel: hostLabel),
                    isLocked: appState.isLocked,
                    isAuthenticated: appState.isAuthenticated
                )

            case .dismissApprovalBanner:
                break

            case .syncVoiceState(let payload):
                voiceModeStore.applyVoiceState(payload)

            case .openVoiceMode(let request):
                guard !appState.isLocked else { return }
                let fallbackHost = request.hostLabel ?? profile.name
                _ = voiceModeStore.openVoiceMode(mode: request.mode, hostLabel: fallbackHost)

            case .announceStatusCue(let request):
                appState.spokenCues.announce(
                    request,
                    isLocked: appState.isLocked,
                    isAuthenticated: appState.isAuthenticated
                )

            case .syncSpotlightItems(let request):
                if lockAction == .deferUntilUnlocked {
                    appState.spotlightManager.deferWebItems(request, for: profile)
                } else {
                    appState.spotlightManager.syncWebItems(
                        request,
                        for: profile,
                        isLocked: appState.isLocked
                    )
                }

            case .setPiPMonitor(let active):
                appState.floatingMonitor.setLocked(appState.isLocked)
                if appState.isAuthenticated {
                    appState.floatingMonitor.setAuthenticated(true)
                }
                let result = appState.floatingMonitor.handleExplicitWebRequest(active)
                if active {
                    switch result {
                    case .shown:
                        break
                    case .deniedIdle:
                        onToast(NativeToastPayload(
                            kind: .info,
                            message: "No active agents, approvals, or CI builds to monitor."
                        ))
                    case .deniedUnauthenticated:
                        onToast(NativeToastPayload(
                            kind: .info,
                            message: "Sign in to open the floating status monitor."
                        ))
                    case .deniedLocked, .hidden:
                        break
                    }
                }

            case .syncPiPStatus(let payload):
                appState.floatingMonitor.setLocked(appState.isLocked)
                if payload.hasMonitorableActivity {
                    appState.floatingMonitor.setAuthenticated(true)
                }
                appState.floatingMonitor.applyStatus(payload)

            case .openNativePdfInk(let req):
                dispatchEvent(
                    name: "pocketagent:native-pdf-ink-result",
                    payload: NativePdfInkResultPayload.cancelled(requestId: req.requestId, reason: .unavailable)
                )

            case .setTerminalFocused,
                 .openNativeInkSheet,
                 .syncLiveActivity,
                 .endLiveActivity,
                 .openDocumentScanner,
                 .haptic,
                 .setSwipeBackEnabled,
                 .openLiveTextScanner,
                 .setTerminalTrackpadMode:
                // iOS-specific or not advertised on macOS capabilities; safely ignored.
                break
            }
        }

        private func resolveCachedHostLabel(hostID: String?) -> String? {
            guard let hostID, !hostID.isEmpty else { return nil }
            if let hubRow = appState.hubHosts.first(where: { $0.id == hostID }) {
                return SpokenCuePolicy.validateHostLabel(hubRow.label)
            }
            if let hints = appState.hintsStore.load(forProfileID: profile.id),
               let matched = hints.hosts.first(where: { $0.id == hostID }) {
                return SpokenCuePolicy.validateHostLabel(matched.label)
            }
            return nil
        }

        private func handleOpenQuickLook(_ request: QuickLookRequest) {
            guard !appState.isLocked else {
                dispatchEvent(
                    name: "pocketagent:native-quicklook-result",
                    payload: QuickLookResultPayload.cancelled(requestId: request.requestId, reason: .locked)
                )
                return
            }
            guard let originGuard else {
                dispatchEvent(
                    name: "pocketagent:native-quicklook-result",
                    payload: QuickLookResultPayload.cancelled(requestId: request.requestId, reason: .unauthorizedOrigin)
                )
                return
            }
            cancelActiveQuickLook(notifyReason: .dismissed)
            let lockState = appState
            activeQuickLookHandle = MacQuickLookPresenter.shared.present(
                request: request,
                originGuard: originGuard,
                cookieProvider: appState.cookieProvider,
                isLockedProvider: { [weak lockState] in lockState?.isLocked ?? true }
            ) { [weak self] result in
                self?.activeQuickLookHandle = nil
                self?.dispatchEvent(name: "pocketagent:native-quicklook-result", payload: result)
            }
        }

        private func cancelActiveQuickLook(notifyReason: QuickLookCancelReason?) {
            activeQuickLookHandle?.cancelAndDismiss(notifyReason: notifyReason)
            activeQuickLookHandle = nil
        }

        // MARK: - WKNavigationDelegate

        func webView(
            _ webView: WKWebView,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping @MainActor (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            MTLSChallengeHandler.handleWebViewChallenge(
                challenge,
                originGuard: originGuard,
                completionHandler: completionHandler
            )
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
        ) {
            if navigationAction.shouldPerformDownload {
                decisionHandler(appState.isLocked ? .cancel : .download)
                return
            }
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            if navigationAction.targetFrame == nil {
                if !appState.isLocked {
                    routeNewWindowURL(url)
                }
                decisionHandler(.cancel)
                return
            }
            if navigationAction.targetFrame?.isMainFrame == true,
               navigationAction.navigationType == .linkActivated {
                switch MacWindowRoutingPolicy.classifyNewWindow(url: url, originGuard: originGuard) {
                case .openNewWindow:
                    decisionHandler(.allow)
                case .openInDefaultBrowser(let ext), .openSystemURL(let ext):
                    if !appState.isLocked && AppLockPolicy.allows(.externalNavigation, isLocked: appState.isLocked) {
                        NSWorkspace.shared.open(ext)
                    }
                    decisionHandler(.cancel)
                case .ignore:
                    decisionHandler(.cancel)
                }
                return
            }
            decisionHandler(.allow)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationResponse: WKNavigationResponse,
            decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
        ) {
            if !navigationResponse.canShowMIMEType {
                decisionHandler(appState.isLocked ? .cancel : .download)
            } else {
                decisionHandler(.allow)
            }
        }

        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            downloadHandler.attach(download, window: webView.window)
        }

        func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
            downloadHandler.attach(download, window: webView.window)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            hasFinishedInitialLoad = true
            bridgeController.currentURL = webView.url
            onLoadError(nil)
            onDidFinishLoad()
            applyWindowTitle(titleState.effective)
            if let surface = currentThemeSurface {
                applyThemeSurface(surface)
            }
            if let pending = bridgeController.pendingNavigation,
               pending.expectedProfileID == profile.id {
                bridgeController.pendingNavigation = nil
                navigate(
                    payload: pending.payload,
                    fallbackURL: pending.fallbackURL,
                    expectedProfileID: pending.expectedProfileID
                )
            }
            if !appState.isLocked, let pendingAction = bridgeController.pendingChromeAction {
                bridgeController.pendingChromeAction = nil
                dispatchEvent(name: "pocketagent:native-chrome-action", payload: pendingAction)
            }
            let currentProfile = self.profile
            let currentOriginGuard = self.originGuard
            let loadedURL = webView.url
            Task { @MainActor [weak self] in
                guard let self else { return }
                await self.appState.syncSessionCookie(for: currentProfile)
                await self.appState.flushOfflineCaptures(for: currentProfile)
            }
            if !appState.isLocked,
               let currentOriginGuard,
               let loadedURL,
               currentOriginGuard.isAllowed(url: loadedURL, isMainFrame: true),
               let script = MacWebCacheManager.makeAssetTagsSnapshotScript(allowedOrigin: currentOriginGuard.allowedOrigin) {
                webView.evaluateJavaScript(script) { [weak self] result, _ in
                    guard let html = result as? String, !html.isEmpty else { return }
                    Task { @MainActor [weak self] in
                        guard let self, !self.appState.isLocked else { return }
                        self.appState.webCacheManager.warmAssets(
                            fromHTML: html,
                            baseURL: loadedURL,
                            originGuard: currentOriginGuard
                        )
                    }
                }
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            reportLoadError(error)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            reportLoadError(error)
        }

        private func reportLoadError(_ error: Error) {
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled {
                return
            }
            onLoadError(error.localizedDescription)
        }

        // MARK: - WKUIDelegate

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if !appState.isLocked, let url = navigationAction.request.url {
                routeNewWindowURL(url)
            }
            return nil
        }

        func webView(
            _ webView: WKWebView,
            requestMediaCapturePermissionFor origin: WKSecurityOrigin,
            initiatedByFrame frame: WKFrameInfo,
            type: WKMediaCaptureType,
            decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
        ) {
            guard !appState.isLocked, AppLockPolicy.allows(.mediaCapture, isLocked: appState.isLocked) else {
                decisionHandler(.deny)
                return
            }
            let allowed = originGuard?.shouldGrantMediaPermission(
                securityOriginScheme: origin.protocol,
                host: origin.host,
                port: origin.port,
                isMainFrame: frame.isMainFrame,
                frameURL: frame.request.url
            ) ?? false
            decisionHandler(allowed ? .grant : .prompt)
        }

        func webView(
            _ webView: WKWebView,
            runOpenPanelWith parameters: WKOpenPanelParameters,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor ([URL]?) -> Void
        ) {
            guard !appState.isLocked, AppLockPolicy.allows(.modalPresentation, isLocked: appState.isLocked) else {
                completionHandler(nil)
                return
            }
            let panel = NSOpenPanel()
            panel.allowsMultipleSelection = parameters.allowsMultipleSelection
            panel.canChooseDirectories = parameters.allowsDirectories
            panel.canChooseFiles = true

            if let window = webView.window {
                panel.beginSheetModal(for: window) { code in
                    completionHandler(code == .OK ? panel.urls : nil)
                }
            } else {
                panel.begin { code in
                    completionHandler(code == .OK ? panel.urls : nil)
                }
            }
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor () -> Void
        ) {
            guard !appState.isLocked else {
                completionHandler()
                return
            }
            let alert = NSAlert()
            alert.messageText = profile.name
            alert.informativeText = message
            alert.addButton(withTitle: "OK")
            if let window = webView.window {
                alert.beginSheetModal(for: window) { _ in completionHandler() }
            } else {
                alert.runModal()
                completionHandler()
            }
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor (Bool) -> Void
        ) {
            guard !appState.isLocked else {
                completionHandler(false)
                return
            }
            let alert = NSAlert()
            alert.messageText = profile.name
            alert.informativeText = message
            alert.addButton(withTitle: "OK")
            alert.addButton(withTitle: "Cancel")
            if let window = webView.window {
                alert.beginSheetModal(for: window) { resp in
                    completionHandler(resp == .alertFirstButtonReturn)
                }
            } else {
                completionHandler(alert.runModal() == .alertFirstButtonReturn)
            }
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor (String?) -> Void
        ) {
            guard !appState.isLocked else {
                completionHandler(nil)
                return
            }
            let alert = NSAlert()
            alert.messageText = profile.name
            alert.informativeText = prompt
            let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
            input.stringValue = defaultText ?? ""
            alert.accessoryView = input
            alert.addButton(withTitle: "OK")
            alert.addButton(withTitle: "Cancel")
            if let window = webView.window {
                alert.beginSheetModal(for: window) { resp in
                    completionHandler(resp == .alertFirstButtonReturn ? input.stringValue : nil)
                }
            } else {
                let resp = alert.runModal()
                completionHandler(resp == .alertFirstButtonReturn ? input.stringValue : nil)
            }
        }

        private func routeNewWindowURL(_ url: URL) {
            switch MacWindowRoutingPolicy.classifyNewWindow(url: url, originGuard: originGuard) {
            case .openNewWindow(let sameOriginURL):
                onOpenNewWindow(sameOriginURL)
            case .openInDefaultBrowser(let ext), .openSystemURL(let ext):
                NSWorkspace.shared.open(ext)
            case .ignore:
                break
            }
        }
    }
}

/// Top-level native macOS multi-window shell (`WindowGroup(for: WindowLaunchRequest.self)`).
public struct MacShellWindowView: View {
    @ObservedObject var appState: MacAppState
    let launchRequest: WindowLaunchRequest?

    private static let workspaceSplitCoordSpace = "macShell.workspaceSplit"

    @Environment(\.openWindow) private var openWindow
    @State private var shellWindowID = UUID()
    @StateObject private var bridgeController = MacShellWindowBridgeController()
    @StateObject private var inspectorStore = WorkspaceInspectorStore(initialDeviceClass: .mac)
    @StateObject private var fastPathRouter: FastPathRouter
    @StateObject private var nativeHomeStore: NativeHomeStore
    @StateObject private var tabStore: MacSessionTabStore
    @StateObject private var missionControlStore: NativeMissionControlStore
    @StateObject private var sessionLauncherStore: NativeSessionLauncherStore
    @StateObject private var usageStore: NativeUsageStore
    @StateObject private var diffViewerStore: MacDiffViewerStore
    @StateObject private var fileBrowserStore: NativeFileBrowserStore
    @StateObject private var ciLogStore: NativeCiLogStore
    @StateObject private var opsConsoleStore: NativeOpsConsoleStore
    @StateObject private var noteEditorStore: NativeNoteEditorStore
    @StateObject private var studyDeckStore: NativeStudyDeckStore
    @StateObject private var importTriageStore: NativeImportTriageStore
    @StateObject private var nativeBrowserStore: NativeBrowserStore
    @StateObject private var voiceModeStore: MacVoiceModeStore
    @State private var showServerSwitcher = false
    @State private var showWorktreeManager = false
    @State private var worktreeManagerInitialHostID: String?
    @State private var showGlobalSearch = false
    @State private var showDiagnostics = false
    @State private var showAttentionInbox = false
    @State private var attentionInboxInitialSection: AttentionInboxSection?
    @State private var showMissionControlSheet = false
    @State private var newSessionRequest: MacNewSessionSheetRequest?
    @State private var diffViewerRequest: DiffViewerOpenRequest?
    @State private var fileBrowserRequest: FileBrowserOpenRequest?
    @State private var ciLogViewerRequest: CiLogViewerRequest?
    @State private var opsConsoleRequest: MacOpsConsoleRequest?
    @State private var notesBrowserSheetRequest: MacNotesOpenRequest?
    @State private var flashcardStudyRequest: MacFlashcardStudyRequest?
    @State private var showOfflineReader = false
    @State private var importTriageRequest: MacImportTriageRequest?
    @State private var docWorkspacesSheetRequest: MacDocWorkspaceOpenRequest?
    @State private var browserSheetPresentation: MacBrowserSheetPresentation?
    @State private var meetingRecorderRequest: MacMeetingRecorderOpenRequest?
    @State private var inspectedMissionCardURL: URL?
    @State private var routeHandoffItem: MacRouteHandoffSheetItem?
    @State private var loadError: String?
    @State private var shellContainerWidth: Double = 1180
    @State private var activeToast: NativeToastPayload?
    @State private var toastDismissTask: Task<Void, Never>?
    @State private var dragStartRatio: Double?
    @State private var isDraggingInspectorDivider = false
    @State private var showingStopSessionConfirmation = false
    @State private var pendingTabClosePrompt: MacPendingTabClosePrompt?
    @State private var isSavingNoteBeforeTabClose = false
    @State private var hasConsumedMovedTabLaunch = false

    public init(appState: MacAppState, launchRequest: WindowLaunchRequest? = nil) {
        self.appState = appState
        self.launchRequest = launchRequest
        let initialProfile = launchRequest?.profileID.flatMap { appState.serverStore.profile(id: $0) }
            ?? appState.serverStore.activeProfile
        let startInWeb = MacFastPathPolicy.shouldStartInWebView(
            launchRequest: launchRequest,
            profile: initialProfile
        )
        let router = FastPathRouter(startInWebView: startInWeb)
        router.setLocked(appState.isLocked)
        let macAppStateRef = appState
        let home = NativeHomeStore(
            service: NativeFleetClient(
                cookieProvider: appState.cookieProvider,
                onDetectedServerKind: { [weak macAppStateRef] profileID, kind in
                    Task { @MainActor in
                        guard let macAppStateRef else { return }
                        macAppStateRef.serverStore.updateProbeMetadata(id: profileID, kind: kind)
                        macAppStateRef.syncSharedServerSnapshot()
                    }
                }
            ),
            lastUsedHostStore: appState.lastUsedHostStore
        )
        home.setLocked(appState.isLocked)
        let netObserver = appState.networkObserver
        let tabs = MacSessionTabStore(
            cookieProvider: appState.cookieProvider,
            offlineNotesCache: appState.offlineNotesCache,
            isLocked: appState.isLocked,
            protectsActiveTurnDraftAndQueueFromEviction: false,
            networkOnlineProvider: { netObserver.isOnline }
        )
        let mission = NativeMissionControlStore(
            service: NativeMissionControlClient(cookieProvider: appState.cookieProvider)
        )
        mission.setLocked(appState.isLocked)
        let launcher = NativeSessionLauncherStore(
            service: NativeSessionLauncherClient(cookieProvider: appState.cookieProvider)
        )
        launcher.setLocked(appState.isLocked)
        let usage = NativeUsageStore(
            service: NativeUsageClient(cookieProvider: appState.cookieProvider)
        )
        usage.setLocked(appState.isLocked)
        let diff = MacDiffViewerStore(
            service: SessionDiffAPIClient(cookieProvider: appState.cookieProvider)
        )
        diff.setLocked(appState.isLocked)
        let fileBrowser = NativeFileBrowserStore(
            service: NativeFileBrowserClient(cookieProvider: appState.cookieProvider)
        )
        fileBrowser.setLocked(appState.isLocked)
        let opsClient = NativeOpsClient(cookieProvider: appState.cookieProvider)
        let ciLogs = NativeCiLogStore(service: opsClient)
        ciLogs.setLocked(appState.isLocked)
        let opsConsole = NativeOpsConsoleStore(service: opsClient)
        opsConsole.setLocked(appState.isLocked)
        let noteEditor = NativeNoteEditorStore(
            service: NativeNoteEditorClient(cookieProvider: appState.cookieProvider)
        )
        noteEditor.setLocked(appState.isLocked)
        let studyDeck = NativeStudyDeckStore(
            service: NativeStudyDeckClient(cookieProvider: appState.cookieProvider),
            offlineCache: appState.offlineNotesCache,
            studyQueue: appState.offlineStudySyncQueue
        )
        studyDeck.setLocked(appState.isLocked)
        studyDeck.configureNetworkOnlineProvider { netObserver.isOnline }
        let importTriage = NativeImportTriageStore(
            service: NativeImportTriageClient(cookieProvider: appState.cookieProvider)
        )
        importTriage.setLocked(appState.isLocked)
        let browser = NativeBrowserStore(
            service: NativeBrowserClient(cookieProvider: appState.cookieProvider)
        )
        browser.setLocked(appState.isLocked)
        let voiceStore = MacVoiceModeStore(
            isLocked: appState.isLocked,
            keepAwakeManager: appState.keepAwakeManager
        )
        _fastPathRouter = StateObject(wrappedValue: router)
        _nativeHomeStore = StateObject(wrappedValue: home)
        _tabStore = StateObject(wrappedValue: tabs)
        _missionControlStore = StateObject(wrappedValue: mission)
        _sessionLauncherStore = StateObject(wrappedValue: launcher)
        _usageStore = StateObject(wrappedValue: usage)
        _diffViewerStore = StateObject(wrappedValue: diff)
        _fileBrowserStore = StateObject(wrappedValue: fileBrowser)
        _ciLogStore = StateObject(wrappedValue: ciLogs)
        _opsConsoleStore = StateObject(wrappedValue: opsConsole)
        _noteEditorStore = StateObject(wrappedValue: noteEditor)
        _studyDeckStore = StateObject(wrappedValue: studyDeck)
        _importTriageStore = StateObject(wrappedValue: importTriage)
        _nativeBrowserStore = StateObject(wrappedValue: browser)
        _voiceModeStore = StateObject(wrappedValue: voiceStore)
    }

    private var nativeChatStore: NativeChatStore { tabStore.activeChatStore }
    private var nativeTerminalStore: NativeTerminalStore { tabStore.activeTerminalStore }
    private var notesBrowserStore: NativeNotesBrowserStore { tabStore.activeNotesStore }
    private var noteAnnotationsStore: NativeAnnotationsStore { tabStore.activeAnnotationsStore }
    private var docWorkspacesStore: NativeDocWorkspacesStore { tabStore.activeDocWorkspacesStore }

    private var activeProfile: ServerProfile? {
        if let profileID = launchRequest?.profileID,
           let matched = appState.serverStore.profile(id: profileID) {
            return matched
        }
        return appState.serverStore.activeProfile
    }

    private var isShowingNativeFastPath: Bool {
        activeProfile != nil
            && !appState.isLocked
            && fastPathRouter.shouldShowNativeSurface
    }

    /// True only when the session tab area is actively visible (not covered by
    /// Activity / Mission Control, Full Web, or App Lock).
    private var isShowingSessionTabSurface: Bool {
        isShowingNativeFastPath && !fastPathRouter.isShowingMissionControl
    }

    private var activeWebHandoffReason: WebViewHandoffReason? {
        if case .webView(let reason) = fastPathRouter.activeSurface {
            return reason
        }
        return nil
    }

    private var activeToolbarSurface: MacToolbarSurfaceKind {
        MacToolbarModel.resolveSurface(
            hasActiveProfile: activeProfile != nil,
            isShowingNativeFastPath: isShowingNativeFastPath,
            isShowingMissionControl: fastPathRouter.isShowingMissionControl,
            selectedTarget: fastPathRouter.selectedTarget
        )
    }

    private var resolvedToolbarTitle: MacToolbarTitlePresentation {
        MacToolbarModel.resolveTitle(
            isLocked: appState.isLocked,
            hasActiveProfile: activeProfile != nil,
            profileName: activeProfile?.name,
            profileHost: activeProfile?.origin?.host,
            selectedHostLabel: nativeHomeStore.selectedHostLabel,
            isHub: activeProfile?.kind == .hub,
            isShowingNativeFastPath: isShowingNativeFastPath,
            isShowingMissionControl: fastPathRouter.isShowingMissionControl,
            selectedTarget: fastPathRouter.selectedTarget,
            sessionMetadata: nativeChatStore.sessionMetadata,
            plannerMetadata: nativeChatStore.plannerMetadata,
            attachedDocWorkspace: nativeChatStore.attachedDocWorkspace,
            terminalSessionID: nativeTerminalStore.activeSessionID,
            terminalTitle: nativeTerminalStore.title,
            activeNoteVaultID: notesBrowserStore.activeDocument?.vaultID,
            activeNoteHostID: notesBrowserStore.activeDocument?.hostID,
            activeNoteTitle: notesBrowserStore.activeDocument?.title,
            activeVaultName: notesBrowserStore.activeVault?.name,
            activeVaultGitBranch: notesBrowserStore.activeVault?.gitBranch,
            activeDocWorkspaceID: docWorkspacesStore.activeWorkspace?.workspaceID,
            activeDocWorkspaceName: docWorkspacesStore.activeWorkspace?.name,
            activeDocWorkspaceFolder: docWorkspacesStore.currentFolderPath,
            projects: nativeHomeStore.projects,
            webWindowTitle: bridgeController.webWindowTitle,
            webHandoffReason: activeWebHandoffReason
        )
    }

    private var resolvedToolbarHostID: String? {
        if isShowingNativeFastPath {
            return fastPathRouter.selectedTarget?.hostID ?? nativeHomeStore.selectedHostID
        }
        return MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID
    }

    private var resolvedToolbarHostBadge: HostColorBadgeInfo? {
        guard !appState.isLocked, let profile = activeProfile else { return nil }
        return HostColorTagResolver.resolveBadge(for: profile, hostID: resolvedToolbarHostID)
    }

    private var toolbarAttentionItems: [MacToolbarAttentionItem] {
        MacToolbarModel.buildAttentionItems(
            isLocked: appState.isLocked,
            surface: activeToolbarSurface,
            selectedTarget: fastPathRouter.selectedTarget,
            sessionMetadata: nativeChatStore.sessionMetadata,
            effectiveModeID: nativeChatStore.effectiveModeID,
            currentModeLabel: nativeChatStore.currentModeInfo?.name ?? nativeChatStore.effectiveModeID,
            plannerMetadata: nativeChatStore.plannerMetadata,
            attachedDocWorkspace: nativeChatStore.attachedDocWorkspace,
            terminalSessionID: nativeTerminalStore.activeSessionID,
            terminalSkipPermissionsEnabled: nativeTerminalStore.skipPermissionsEnabled,
            hasActiveWebVoiceLease: appState.audioCoordinator.hasActiveWebVoiceLease,
            activeMicOwner: appState.audioCoordinator.activeMicOwner,
            isMeetingRecording: appState.meetingRecorder.isRecording,
            isMeetingRecordingPaused: appState.meetingRecorder.isPaused,
            meetingElapsedText: appState.meetingRecorder.formattedElapsedTotal
        )
    }

    private var toolbarStandingNotices: [NativeDisclosureItem] {
        guard !appState.isLocked else { return [] }
        switch activeToolbarSurface {
        case .codingSession:
            guard case .codingSession(let sid, _, _, let fallbackAgent, _, _, let fallbackSkip) = fastPathRouter.selectedTarget else {
                return []
            }
            let matchingMeta = (nativeChatStore.sessionMetadata?.id == sid) ? nativeChatStore.sessionMetadata : nil
            return NativeDisclosureBuilder.buildCodingSessionDisclosures(
                session: matchingMeta,
                currentModeID: matchingMeta != nil ? nativeChatStore.effectiveModeID : nil,
                currentModeLabel: matchingMeta != nil ? (nativeChatStore.currentModeInfo?.name ?? nativeChatStore.effectiveModeID) : nil,
                fallbackSkipPermissions: fallbackSkip,
                fallbackAgentDisplayName: fallbackAgent
            )
        case .plannerChat:
            guard case .plannerChat(let cid, _, _, _, let fallbackSkip) = fastPathRouter.selectedTarget else {
                return []
            }
            let matchingMeta = (nativeChatStore.plannerMetadata?.id == cid) ? nativeChatStore.plannerMetadata : nil
            return NativeDisclosureBuilder.buildPlannerChatDisclosures(
                chat: matchingMeta,
                attachedDocWorkspace: matchingMeta != nil ? nativeChatStore.attachedDocWorkspace : nil,
                fallbackSkipToolApprovals: fallbackSkip
            )
        default:
            return []
        }
    }

    private var toolbarCapabilities: MacToolbarCapabilities {
        MacToolbarModel.resolveCapabilities(
            isLocked: appState.isLocked,
            hasActiveProfile: activeProfile != nil,
            isFastPathEnabled: fastPathRouter.isFastPathEnabled,
            isShowingNativeFastPath: isShowingNativeFastPath,
            canReturnToNativeHome: fastPathRouter.canReturnToNativeHome,
            isShowingMissionControl: fastPathRouter.isShowingMissionControl,
            selectedTarget: fastPathRouter.selectedTarget,
            effectiveInspectorURL: bridgeController.effectiveInspectorURL,
            sessionMetadata: nativeChatStore.sessionMetadata,
            sessionIsLive: nativeChatStore.sessionIsLive,
            plannerMetadata: nativeChatStore.plannerMetadata,
            sharedBrowser: nativeChatStore.sharedBrowser,
            artifactsSupported: nativeChatStore.artifactsSupported,
            artifactsTotalCount: nativeChatStore.artifactsTotalCount,
            primaryArtifactCount: nativeChatStore.primaryArtifactCount,
            terminalSessionID: nativeTerminalStore.activeSessionID,
            terminalIsAlive: nativeTerminalStore.isSessionAlive,
            terminalAdopted: nativeTerminalStore.adopted
        )
    }

    private var targetURL: URL? {
        if let reqURL = launchRequest?.url,
           let profile = activeProfile,
           let guardObj = OriginGuard(allowedURLString: profile.urlString),
           guardObj.isSameOriginNavigation(url: reqURL) {
            return reqURL
        }
        return activeProfile?.url
    }

    private var isBreakoutWindow: Bool {
        if launchRequest?.isBreakout == true {
            return true
        }
        if let url = launchRequest?.url {
            return URLRoutingPolicy.isBreakoutOrMultiWindowURL(url)
        }
        return false
    }

    private struct MacRouteHandoffSheetItem: Identifiable {
        let id = UUID()
        let payload: RouteHandoffQRPayload
        let serverName: String
        let colorBadge: HostColorBadgeInfo?
    }

    public var body: some View {
        applyM2ELifecycleHandlers(
            to: applyLifecycleHandlers(
                to: applyNotificationObservers(
                    to: applyM2DSheets(
                        to: applyM2CSheets(
                            to: applyM2BSheets(to: rootShellBody)
                        )
                    )
                )
            )
        )
    }

    private var inspectorPresentationMode: WorkspaceSplitPresentationMode {
        WorkspaceSplitLayoutCalculator.macWindowPresentationMode(
            windowWidth: shellContainerWidth,
            hasSidebarColumn: isShowingNativeFastPath
        )
    }

    private var inspectorSheetPresentedBinding: Binding<Bool> {
        Binding(
            get: {
                activeProfile != nil
                    && !appState.isLocked
                    && AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked: appState.isLocked)
                    && inspectorStore.isInspectorOpen
                    && inspectorPresentationMode == .sheet
            },
            set: { isPresented in
                if !isPresented && inspectorPresentationMode == .sheet && inspectorStore.isInspectorOpen {
                    inspectorStore.closeInspector()
                }
            }
        )
    }

    private func performInspectorAction(
        _ action: WorkspaceInspectorDeferredAction,
        for profile: ServerProfile,
        fromSheet: Bool
    ) {
        guard !appState.isLocked,
              appState.isAuthenticated,
              activeProfile?.id == profile.id else {
            inspectorStore.clearPendingAction()
            return
        }
        if fromSheet {
            _ = inspectorStore.requestDeferredActionFromSheet(
                action,
                profileID: profile.id,
                isLocked: appState.isLocked,
                isAuthenticated: appState.isAuthenticated
            )
        } else {
            executeInspectorAction(action, for: profile)
        }
    }

    private func handleInspectorSheetDismissed() {
        guard let ticket = inspectorStore.takePendingActionOnSheetDismiss(
            isLocked: appState.isLocked,
            isAuthenticated: appState.isAuthenticated,
            activeProfileID: activeProfile?.id
        ) else {
            return
        }
        let expectedLogoutSeq = appState.authLogoutSequence
        let expectedWipeSeq = appState.memoryWipeSequence
        Task { @MainActor in
            await Task.yield()
            guard !Task.isCancelled,
                  appState.authLogoutSequence == expectedLogoutSeq,
                  appState.memoryWipeSequence == expectedWipeSeq,
                  let profile = activeProfile,
                  inspectorStore.shouldExecuteDeferredAction(
                      ticket,
                      isLocked: appState.isLocked,
                      isAuthenticated: appState.isAuthenticated,
                      activeProfileID: profile.id
                  ) else {
                return
            }
            executeInspectorAction(ticket.action, for: profile)
        }
    }

    private func executeInspectorAction(
        _ action: WorkspaceInspectorDeferredAction,
        for profile: ServerProfile
    ) {
        guard !appState.isLocked,
              appState.isAuthenticated,
              activeProfile?.id == profile.id else {
            return
        }
        switch action {
        case .openWorktreeManager(let hostID, _):
            guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appState.isLocked) else { return }
            worktreeManagerInitialHostID = hostID
            showWorktreeManager = true
        case .openFullDiffViewer(let diffReq):
            presentDiffViewer(diffReq)
        case .openFullFileBrowser(let fileReq):
            presentFileBrowser(fileReq)
        case .openRouteInWindow(let hashRoute):
            let reason = FastPathRouteBuilder.classifyWebHandoffReason(for: hashRoute)
            handoffToWebView(hashRoute: hashRoute, reason: reason, profile: profile)
        case .selectTarget(let nextTarget):
            if isShowingNativeFastPath {
                openPermanentTab(nextTarget)
            } else {
                handoffToWebView(hashRoute: nextTarget.fullWebHashRoute, reason: .fullWebView, profile: profile)
            }
        case .openDocWorkspace(let wsID, let wsName, let hostID):
            presentDocWorkspaces(MacDocWorkspaceOpenRequest(
                workspaceID: wsID,
                workspaceName: wsName,
                hostID: hostID
            ))
        case .openVoiceMode:
            presentVoiceMode(MacVoiceModeOpenPayload(
                mode: nil,
                hostLabel: nativeHomeStore.selectedHostLabel ?? profile.name,
                triggerWebStart: !voiceModeStore.voiceHUD.voice.active
            ))
        case .openBrowser(let browserReq):
            presentSharedBrowser(browserReq)
        case .openMacroEditor:
            break
        }
    }

    @ViewBuilder
    private func makeWorkspaceInspectorView(for profile: ServerProfile, isSheet: Bool) -> some View {
        MacWorkspaceInspectorView(
            appState: appState,
            inspectorStore: inspectorStore,
            bridgeController: bridgeController,
            chatStore: nativeChatStore,
            usageStore: usageStore,
            homeStore: nativeHomeStore,
            profile: profile,
            isSheet: isSheet,
            onOpenWorktreeManager: { hostID in
                performInspectorAction(.openWorktreeManager(hostID: hostID), for: profile, fromSheet: isSheet)
            },
            onOpenFullDiffViewer: { diffReq in
                performInspectorAction(.openFullDiffViewer(diffReq), for: profile, fromSheet: isSheet)
            },
            onOpenFullFileBrowser: { fileReq in
                performInspectorAction(.openFullFileBrowser(fileReq), for: profile, fromSheet: isSheet)
            },
            onOpenRouteInWindow: { hashRoute in
                performInspectorAction(.openRouteInWindow(hashRoute: hashRoute), for: profile, fromSheet: isSheet)
            },
            onSelectTarget: { nextTarget in
                performInspectorAction(.selectTarget(nextTarget), for: profile, fromSheet: isSheet)
            },
            onOpenDocWorkspace: { wsID, wsName, hostID in
                performInspectorAction(
                    .openDocWorkspace(workspaceID: wsID, workspaceName: wsName, hostID: hostID),
                    for: profile,
                    fromSheet: isSheet
                )
            },
            onOpenVoiceMode: {
                performInspectorAction(.openVoiceMode, for: profile, fromSheet: isSheet)
            },
            onOpenBrowser: { browserReq in
                performInspectorAction(.openBrowser(browserReq), for: profile, fromSheet: isSheet)
            },
            onToast: { toast in
                showToast(toast)
            }
        )
        .id(profile.id)
    }

    @ViewBuilder
    private func makeInspectorResizeDivider(
        widths: WorkspaceSplitPaneWidths,
        primaryWidth: CGFloat,
        totalWidth: Double,
        containerHeight: CGFloat
    ) -> some View {
        let hitWidth = MacInspectorResizeDivider.hitTargetWidth
        let dividerOffsetX = max(
            0,
            min(
                CGFloat(totalWidth) - hitWidth,
                primaryWidth + CGFloat(widths.dividerWidth) / 2.0 - hitWidth / 2.0
            )
        )
        MacInspectorResizeDivider(
            coordinateSpaceName: Self.workspaceSplitCoordSpace,
            inspectorWidth: widths.inspectorWidth,
            isDragging: $isDraggingInspectorDivider,
            onDragChanged: { translationX in
                let start = dragStartRatio ?? inspectorStore.primaryRatio
                if dragStartRatio == nil {
                    dragStartRatio = start
                }
                let next = WorkspaceSplitLayoutCalculator.updatedRatio(
                    startingRatio: start,
                    dragTranslationX: translationX,
                    totalWidth: totalWidth,
                    dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
                )
                inspectorStore.setPrimaryRatio(next, persist: false)
            },
            onDragEnded: { translationX in
                let start = dragStartRatio ?? inspectorStore.primaryRatio
                let finalRatio = WorkspaceSplitLayoutCalculator.updatedRatio(
                    startingRatio: start,
                    dragTranslationX: translationX,
                    totalWidth: totalWidth,
                    dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
                )
                dragStartRatio = nil
                inspectorStore.setPrimaryRatio(finalRatio, persist: true)
            },
            onResetDefault: {
                dragStartRatio = nil
                inspectorStore.resetPrimaryRatio(persist: true)
            },
            onStepAdjust: { direction in
                dragStartRatio = nil
                inspectorStore.adjustInspectorWidth(
                    direction,
                    totalWidth: totalWidth,
                    dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth,
                    persist: true
                )
            }
        )
        .frame(width: hitWidth, height: containerHeight)
        .offset(x: dividerOffsetX, y: 0)
        .zIndex(15)
    }

    @ViewBuilder
    private var rootShellBody: some View {
        ZStack(alignment: .top) {
            ZStack(alignment: .top) {
                if let profile = activeProfile, let url = targetURL {
                GeometryReader { proxy in
                    let presentationMode = WorkspaceSplitLayoutCalculator.macWindowPresentationMode(
                        windowWidth: Double(proxy.size.width),
                        hasSidebarColumn: isShowingNativeFastPath
                    )
                    let showDocked = inspectorStore.isInspectorOpen
                        && !appState.isLocked
                        && presentationMode == .dockedSideBySide
                    let widths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
                        totalWidth: Double(proxy.size.width),
                        primaryRatio: inspectorStore.primaryRatio,
                        dividerWidth: WorkspaceSplitLayoutCalculator.macDividerWidth
                    )
                    let primaryWidth = showDocked ? CGFloat(widths.primaryWidth) : proxy.size.width
                    let totalWidth = Double(proxy.size.width)
                    ZStack(alignment: .topLeading) {
                        HStack(spacing: 0) {
                            ZStack {
                                if fastPathRouter.shouldMountWebView {
                                    MacWebViewRepresentable(
                                        shellWindowID: shellWindowID,
                                        isBreakout: isBreakoutWindow,
                                        isHiddenForFastPath: isShowingNativeFastPath,
                                        profile: profile,
                                        initialURL: url,
                                        appState: appState,
                                        bridgeController: bridgeController,
                                        voiceModeStore: voiceModeStore,
                                        onOpenNewWindow: { newURL in
                                            let req = WindowLaunchRequest(
                                                profileID: profile.id,
                                                urlString: newURL.absoluteString,
                                                isBreakout: URLRoutingPolicy.isBreakoutOrMultiWindowURL(newURL)
                                            )
                                            openWindow(id: WindowLaunchRequest.sceneID, value: req)
                                        },
                                        onShowServerSwitcher: {
                                            showServerSwitcher = true
                                        },
                                        onOpenAttentionInbox: { section in
                                            presentAttentionInbox(section: section)
                                        },
                                        onOpenDiffViewer: { diffReq in
                                            presentDiffViewer(diffReq)
                                        },
                                        onToast: { toast in
                                            showToast(toast)
                                        },
                                        onLoadError: { err in
                                            loadError = err
                                        },
                                        onDidFinishLoad: {
                                            fastPathRouter.markWebViewReady()
                                        },
                                        onAuthenticationChanged: { authenticated in
                                            if !authenticated {
                                                handleFastPathSignedOut(shouldReloadWeb: false, profile: profile)
                                            }
                                        }
                                    )
                                    .opacity(isShowingNativeFastPath ? 0 : 1)
                                    .allowsHitTesting(!isShowingNativeFastPath && !isDraggingInspectorDivider)
                                    .accessibilityHidden(isShowingNativeFastPath)
                                }

                            if isShowingNativeFastPath {
                                MacNativeHomeView(
                                    appState: appState,
                                    router: fastPathRouter,
                                    homeStore: nativeHomeStore,
                                    tabStore: tabStore,
                                    missionControlStore: missionControlStore,
                                    usageStore: usageStore,
                                    noteEditorStore: noteEditorStore,
                                    bridgeController: bridgeController,
                                    profile: profile,
                                    onOpenPreviewTarget: { target in
                                        openPreviewTab(target)
                                    },
                                    onOpenPermanentTarget: { target in
                                        openPermanentTab(target)
                                    },
                                    onSelectTab: { tabID in
                                        selectSessionTab(id: tabID)
                                    },
                                    onPinPreviewTab: { tabID in
                                        pinPreviewSessionTab(id: tabID)
                                    },
                                    onRequestCloseTab: { tabID in
                                        requestCloseSessionTab(id: tabID)
                                    },
                                    onRequestCloseOtherTabs: { keepID in
                                        requestCloseOtherSessionTabs(keeping: keepID)
                                    },
                                    onRequestMoveTabToNewWindow: { tabID in
                                        requestMoveSessionTabToNewWindow(id: tabID)
                                    },
                                    onMoveTab: { tabID, destIdx in
                                        moveSessionTab(id: tabID, toIndex: destIdx)
                                    },
                                    onOpenWebRoute: { hashRoute, reason in
                                        handoffToWebView(hashRoute: hashRoute, reason: reason, profile: profile)
                                    },
                                    onOpenInNewWindow: { hashRoute in
                                        openRouteInNewWindow(hashRoute, profile: profile)
                                    },
                                    onOpenDiffViewer: { diffReq, target in
                                        if let target, fastPathRouter.selectedTarget != target {
                                            openPermanentTab(target)
                                        }
                                        presentDiffViewer(diffReq)
                                    },
                                    onOpenFileBrowser: { fileReq in
                                        presentFileBrowser(fileReq)
                                    },
                                    onOpenBrowser: { browserReq in
                                        presentSharedBrowser(browserReq)
                                    },
                                    onOpenBrowserPicker: { hostID in
                                        presentSharedBrowser(nil, hostIDOverride: hostID)
                                    },
                                    onOpenVoiceMode: {
                                        presentVoiceMode(MacVoiceModeOpenPayload(
                                            mode: nil,
                                            hostLabel: nativeHomeStore.selectedHostLabel ?? profile.name,
                                            triggerWebStart: !voiceModeStore.voiceHUD.voice.active
                                        ))
                                    },
                                    onOpenMeetingRecorder: { hostID in
                                        presentMeetingRecorder(MacMeetingRecorderOpenRequest(hostID: hostID))
                                    },
                                    onOpenOpsConsole: { tab, hostID in
                                        presentOpsConsole(MacOpsConsoleRequest(tab: tab, hostID: hostID))
                                    },
                                    onOpenMissionInspector: { card, tab in
                                        openInspectorForMissionCard(card, tab: tab, profile: profile)
                                    },
                                    onOpenInspectorInfo: {
                                        syncInspectorTargetURL(for: profile)
                                        inspectorStore.openInspector(tab: .info, isLocked: appState.isLocked)
                                    },
                                    onOpenChangedFileInInspector: { file in
                                        syncInspectorTargetURL(for: profile)
                                        inspectorStore.openDiffFile(file.relPath, isLocked: appState.isLocked)
                                    },
                                    onOpenArtifacts: {
                                        if let req = toolbarCapabilities.artifactsRequest {
                                            presentDiffViewer(req)
                                        }
                                    },
                                    onSessionResumed: { oldTabID, newTarget, prompt, attachmentIDs in
                                        handleSessionResumed(
                                            oldTabID: oldTabID,
                                            newTarget: newTarget,
                                            pendingPrompt: prompt,
                                            pendingAttachmentIDs: attachmentIDs,
                                            profile: profile
                                        )
                                    },
                                    onRequestStopSession: {
                                        requestStopActiveSession()
                                    },
                                    onOpenWorktreeManager: { hostID in
                                        worktreeManagerInitialHostID = hostID
                                        showWorktreeManager = true
                                    },
                                    onOpenServerSwitcher: {
                                        showServerSwitcher = true
                                    },
                                    onOpenGlobalSearch: {
                                        guard AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appState.isLocked) else { return }
                                        showGlobalSearch = true
                                    },
                                    onOpenAttentionInbox: { section in
                                        presentAttentionInbox(section: section)
                                    },
                                    onOpenNewSession: { kind, hostID, prefillCwd in
                                        presentNewSessionSheet(kind: kind, hostID: hostID, prefillCwd: prefillCwd)
                                    },
                                    onAskVaultAI: { vaultID, promptText, hostID in
                                        handleAskVaultAI(
                                            vaultID: vaultID,
                                            promptText: promptText,
                                            hostID: hostID,
                                            profile: profile
                                        )
                                    },
                                    onStartFlashcardStudy: { req in
                                        presentFlashcardStudy(req)
                                    },
                                    onOpenOfflineReader: {
                                        presentOfflineReader()
                                    },
                                    onOpenImportTriage: { req in
                                        presentImportTriage(req)
                                    },
                                    onShareRouteQR: { payload, serverName, badge in
                                        guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appState.isLocked) else { return }
                                        routeHandoffItem = MacRouteHandoffSheetItem(
                                            payload: payload,
                                            serverName: serverName,
                                            colorBadge: badge
                                        )
                                    },
                                    onToast: { toast in
                                        showToast(toast)
                                    },
                                    onTurnCompleted: {
                                        inspectorStore.notifyAdjacentTurnCompleted(isLocked: appState.isLocked)
                                    }
                                )
                                .zIndex(1)
                                .task(id: "\(profile.id.uuidString):\(fastPathRouter.warmupState.rawValue)") {
                                    // Silently pre-warm `WKWebView` off-screen strictly after the
                                    // initial SwiftUI fast-path frame has rendered (PA-418).
                                    guard fastPathRouter.shouldShowNativeSurface,
                                          fastPathRouter.warmupState == .idle,
                                          !appState.isLocked else { return }
                                    try? await Task.sleep(nanoseconds: 120_000_000)
                                    guard !Task.isCancelled,
                                          !appState.isLocked,
                                          fastPathRouter.shouldShowNativeSurface else { return }
                                    fastPathRouter.beginDeferredWebViewPrewarm(hasActiveProfile: true)
                                }
                            }
                        }
                        // No `.clipped()` here: it drops the title-bar safe area of the
                        // NavigationSplitView inside, hiding the sidebar's host picker.
                        .frame(width: primaryWidth, height: proxy.size.height)

                        if showDocked {
                            // 1 pt seam; the interactive 9 pt divider handle overlays
                            // centered on this exact seam so there is no chunky gutter.
                            Color.clear
                                .frame(width: CGFloat(widths.dividerWidth), height: proxy.size.height)

                            makeWorkspaceInspectorView(for: profile, isSheet: false)
                                .frame(width: CGFloat(widths.inspectorWidth), height: proxy.size.height)
                                .clipped()
                        }
                    }

                    if showDocked && isDraggingInspectorDivider {
                        // Full-bounds transparent AppKit shield during drag so WKWebView
                        // and child AppKit views cannot steal events or reset the cursor.
                        MacDividerDragShieldView {
                            isDraggingInspectorDivider = false
                            dragStartRatio = nil
                        }
                        .frame(width: proxy.size.width, height: proxy.size.height)
                        .zIndex(12)
                    }

                    if showDocked {
                        makeInspectorResizeDivider(
                            widths: widths,
                            primaryWidth: primaryWidth,
                            totalWidth: totalWidth,
                            containerHeight: proxy.size.height
                        )
                    }
                    }
                    .coordinateSpace(name: Self.workspaceSplitCoordSpace)
                    .onAppear {
                        shellContainerWidth = Double(proxy.size.width)
                        inspectorStore.updateDeviceClass(.mac)
                    }
                    .onChange(of: proxy.size.width) { _, newWidth in
                        let updated = Double(newWidth)
                        if abs(updated - shellContainerWidth) > 1 {
                            shellContainerWidth = updated
                        }
                    }
                    .onChange(of: showDocked) { _, docked in
                        if !docked {
                            isDraggingInspectorDivider = false
                            dragStartRatio = nil
                        }
                    }
                    .onReceive(NotificationCenter.default.publisher(for: NSWindow.didResignKeyNotification)) { notification in
                        guard isDraggingInspectorDivider,
                              let resigned = notification.object as? NSWindow,
                              resigned === bridgeController.attachedWindow else {
                            return
                        }
                        isDraggingInspectorDivider = false
                        dragStartRatio = nil
                    }
                }
            } else {
                MacServerOnboardingView(appState: appState)
            }

            if MacFastPathPolicy.shouldShowWebLoadError(
                isHiddenForFastPath: isShowingNativeFastPath,
                isLocked: appState.isLocked,
                error: loadError
            ), let error = loadError {
                HStack(spacing: 10) {
                    Image(systemName: "wifi.exclamationmark")
                        .foregroundStyle(.orange)
                    Text("Connection error: \(error)")
                        .font(.caption)
                        .lineLimit(1)
                    Spacer()
                    if appState.offlineNotesStore.isEnabled {
                        Button("Offline Reader") {
                            presentOfflineReader()
                        }
                        .controlSize(.small)
                    }
                    Button("Quick Capture") {
                        appState.openQuickCaptureAction?()
                    }
                    .controlSize(.small)
                    Button("Reload") {
                        NotificationCenter.default.post(name: .pocketAgentMacReloadActiveWindow, object: nil)
                    }
                    .controlSize(.small)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(.regularMaterial)
            }

            if !appState.isLocked {
                VStack(spacing: 8) {
                    if voiceModeStore.isVoiceHUDVisible {
                        MacVoiceHUDView(
                            voice: voiceModeStore.voiceHUD.voice,
                            isLocked: appState.isLocked,
                            onToggleMute: {
                                guard let action = voiceModeStore.actionForHUDToggleMute() else { return }
                                _ = bridgeController.dispatchChromeAction(action)
                            },
                            onStop: {
                                guard let action = voiceModeStore.actionForHUDStop() else { return }
                                _ = bridgeController.dispatchChromeAction(action)
                            },
                            onExpand: {
                                presentVoiceMode(MacVoiceModeOpenPayload(
                                    mode: voiceModeStore.voiceHUD.voice.mode,
                                    hostLabel: activeProfile?.name,
                                    triggerWebStart: false
                                ))
                            }
                        )
                        .transition(.move(edge: .top).combined(with: .opacity))
                    }

                    if let toast = activeToast {
                        HStack(spacing: 6) {
                            Image(systemName: toastIcon(toast.kind))
                            Text(toast.message)
                                .font(.caption.weight(.medium))
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(.ultraThinMaterial, in: Capsule())
                        .shadow(radius: 6)
                        .transition(.move(edge: .top).combined(with: .opacity))
                    }
                }
                .padding(.top, 14)
            }

            if voiceModeStore.isVoiceModePresented {
                MacVoiceModeView(
                    state: voiceModeStore.voiceMode,
                    onPrimaryTap: {
                        guard let action = voiceModeStore.actionForPrimaryTap() else { return }
                        if !fastPathRouter.shouldMountWebView {
                            fastPathRouter.beginDeferredWebViewPrewarm(hasActiveProfile: activeProfile != nil)
                        }
                        _ = bridgeController.dispatchChromeAction(action)
                    },
                    onToggleMute: {
                        guard let action = voiceModeStore.actionForToggleMute() else { return }
                        _ = bridgeController.dispatchChromeAction(action)
                    },
                    onEnd: {
                        if let action = voiceModeStore.endVoiceModeSession() {
                            _ = bridgeController.dispatchChromeAction(action)
                        } else {
                            voiceModeStore.dismissVoiceMode()
                        }
                    },
                    onMinimize: {
                        voiceModeStore.dismissVoiceMode()
                    },
                    onOpenApprovals: {
                        voiceModeStore.dismissVoiceMode()
                        presentAttentionInbox(section: .approvals)
                    },
                    onOpenWebVoice: {
                        voiceModeStore.dismissVoiceMode()
                        if let profile = activeProfile {
                            let route = FastPathRouteBuilder.homeHash(hostID: nativeHomeStore.selectedHostID)
                            handoffToWebView(hashRoute: route, reason: .fullWebView, profile: profile)
                        }
                    }
                )
                .transition(.opacity)
                .zIndex(20)
            }
            }
            .opacity(appState.isLocked ? 0 : 1)
            .allowsHitTesting(!appState.isLocked)
            .accessibilityHidden(appState.isLocked)

            if appState.isLocked {
                MacLockScreenView(appLock: appState.appLock)
                    .transition(.opacity)
            }
        }
        .frame(minWidth: 720, minHeight: 480)
        .navigationTitle(resolvedToolbarTitle.title)
        .navigationSubtitle(resolvedToolbarTitle.subtitle ?? "")
        .toolbar {
            shellToolbarContent
        }
        .alert(
            activeToolbarSurface == .terminal
                ? (nativeTerminalStore.adopted
                    ? "Detach from tmux session \"\(nativeTerminalStore.title)\"?"
                    : "Stop terminal \"\(nativeTerminalStore.title)\"?")
                : "Terminate this session?",
            isPresented: Binding(
                get: { showingStopSessionConfirmation && !appState.isLocked },
                set: { showingStopSessionConfirmation = $0 }
            )
        ) {
            Button(
                activeToolbarSurface == .terminal
                    ? (nativeTerminalStore.adopted ? "Detach" : "Stop Session")
                    : "Terminate",
                role: .destructive
            ) {
                showingStopSessionConfirmation = false
                performConfirmedStopActiveSession()
            }
            .accessibilityIdentifier("macShell.confirmStopSessionButton")
            Button("Cancel", role: .cancel) {
                showingStopSessionConfirmation = false
            }
        } message: {
            Text(
                activeToolbarSurface == .terminal
                    ? (nativeTerminalStore.adopted
                        ? "The underlying tmux pane will stay alive on the host so you can re-attach later."
                        : "The running shell process will be terminated. Conversation history stays saved.")
                    : "The agent will be stopped."
            )
        }
        .alert(
            pendingTabClosePrompt?.unsavedNote.hasConflict == true
                ? "Unresolved Note Conflict"
                : "Unsaved Edits in Note",
            isPresented: Binding(
                get: { pendingTabClosePrompt != nil && !appState.isLocked },
                set: { if !$0 { pendingTabClosePrompt = nil } }
            )
        ) {
            if let prompt = pendingTabClosePrompt {
                let verb = (prompt.mode == .moveToNewWindow) ? "Move" : "Close"
                if prompt.unsavedNote.canSave {
                    Button("Save & \(verb)") {
                        performSaveAndContinuePendingTabPrompt(prompt)
                    }
                    .disabled(isSavingNoteBeforeTabClose)
                }
                Button("Discard & \(verb)", role: .destructive) {
                    performDiscardAndContinuePendingTabPrompt(prompt)
                }
                .disabled(isSavingNoteBeforeTabClose)
                Button("Cancel", role: .cancel) {
                    pendingTabClosePrompt = nil
                }
            }
        } message: {
            if let prompt = pendingTabClosePrompt {
                let actionDesc = (prompt.mode == .moveToNewWindow) ? "moving this tab to a new window" : "closing this tab"
                if prompt.unsavedNote.hasConflict {
                    Text("\"\(prompt.unsavedNote.summary)\" has an unresolved save conflict. Discard your draft before \(actionDesc)?")
                } else {
                    Text("\"\(prompt.unsavedNote.summary)\" has unsaved edits. Save or discard them before \(actionDesc)?")
                }
            }
        }
        .background(
            MacShellWindowRegistrar(
                windowID: shellWindowID,
                bridgeController: bridgeController,
                isBreakout: isBreakoutWindow,
                appState: appState,
                onNavigate: { payload, fallbackURL, expectedProfileID in
                    handleIncomingWindowNavigation(
                        payload: payload,
                        fallbackURL: fallbackURL,
                        expectedProfileID: expectedProfileID
                    )
                },
                onShowServerSwitcher: {
                    showServerSwitcher = true
                },
                onPresentShell: { presentation in
                    handlePendingShellPresentation(presentation)
                },
                onWindowAttached: {
                    syncFastPathBridgeAndTitle()
                    syncTabMenuCapabilities()
                },
                onCycleTab: { action in
                    handleControlTabCycle(action)
                }
            )
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
        )
        .onAppear {
            appState.openWindowAction = { req in
                if let req {
                    openWindow(id: WindowLaunchRequest.sceneID, value: req)
                } else {
                    openWindow(id: WindowLaunchRequest.sceneID)
                }
            }
            if !appState.isLocked && appState.consumePendingServerSwitcherPresentation() {
                showServerSwitcher = true
            }
            if !appState.isLocked, let pending = appState.consumePendingShellPresentation() {
                handlePendingShellPresentation(pending)
            }
            inspectorStore.setLocked(appState.isLocked)
            configureFastPathCallbacks()
            consumeMovedTabLaunchIfNeeded()
            syncFastPathBridgeAndTitle()
            syncTabMenuCapabilities()
        }
        .sheet(isPresented: $showServerSwitcher) {
            MacServerSwitcherSheet(appState: appState, isPresented: $showServerSwitcher)
        }
        .sheet(isPresented: inspectorSheetPresentedBinding, onDismiss: {
            handleInspectorSheetDismissed()
        }) {
            if let profile = activeProfile {
                makeWorkspaceInspectorView(for: profile, isSheet: true)
                    .frame(minWidth: 380, idealWidth: 440, minHeight: 520, idealHeight: 620)
            }
        }
        .sheet(isPresented: $showDiagnostics) {
            MacDiagnosticsView(appState: appState) {
                showDiagnostics = false
            }
        }
        .sheet(item: $routeHandoffItem) { item in
            MacRouteHandoffQRView(
                appState: appState,
                payload: item.payload,
                serverName: item.serverName,
                colorBadge: item.colorBadge
            ) {
                routeHandoffItem = nil
            }
        }
        .sheet(isPresented: $showWorktreeManager) {
            VStack(spacing: 0) {
                MacWorktreeManagerView(
                    appState: appState,
                    initialHostID: worktreeManagerInitialHostID
                        ?? MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID
                        ?? (isShowingNativeFastPath ? nativeHomeStore.selectedHostID : nil),
                    onOpenLaunchedRoute: { hashRoute in
                        showWorktreeManager = false
                        if let profile = activeProfile {
                            let reason = FastPathRouteBuilder.classifyWebHandoffReason(for: hashRoute)
                            handoffToWebView(hashRoute: hashRoute, reason: reason, profile: profile)
                        }
                    }
                )
                .id(activeProfile?.id)
                Divider()
                HStack {
                    Spacer()
                    Button("Done") { showWorktreeManager = false }
                        .keyboardShortcut(.escape, modifiers: [])
                }
                .padding(10)
            }
            .frame(width: 560, height: 460)
        }
        .sheet(isPresented: $showGlobalSearch) {
            MacGlobalSearchView(
                appState: appState,
                onOpenRoute: { hashRoute in
                    appState.openRouteInWindow(hashRoute, preferNewWindow: false)
                },
                onDismiss: {
                    showGlobalSearch = false
                }
            )
        }
        .sheet(isPresented: $showAttentionInbox) {
            MacAttentionInboxView(
                appState: appState,
                inboxStore: appState.attentionInboxStore,
                profile: activeProfile,
                activeHostID: isShowingNativeFastPath
                    ? nativeHomeStore.selectedHostID
                    : MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID,
                initialSection: attentionInboxInitialSection,
                onOpenRoute: { hashRoute in
                    if let profile = activeProfile {
                        let reason = FastPathRouteBuilder.classifyWebHandoffReason(for: hashRoute)
                        handoffToWebView(hashRoute: hashRoute, reason: reason, profile: profile)
                    }
                },
                onOpenBrowser: { browserReq in
                    showAttentionInbox = false
                    attentionInboxInitialSection = nil
                    scheduleSheetTransition {
                        presentSharedBrowser(browserReq)
                    }
                },
                onOpenDiffViewer: { diffReq in
                    showAttentionInbox = false
                    attentionInboxInitialSection = nil
                    scheduleSheetTransition {
                        presentDiffViewer(diffReq)
                    }
                },
                onOpenCiLogViewer: { logReq in
                    showAttentionInbox = false
                    attentionInboxInitialSection = nil
                    scheduleSheetTransition {
                        presentCiLogViewer(logReq)
                    }
                },
                onOpenOpsConsole: { tab, hostID in
                    showAttentionInbox = false
                    attentionInboxInitialSection = nil
                    scheduleSheetTransition {
                        presentOpsConsole(MacOpsConsoleRequest(tab: tab, hostID: hostID))
                    }
                },
                onStartFlashcardStudy: { req in
                    showAttentionInbox = false
                    attentionInboxInitialSection = nil
                    scheduleSheetTransition {
                        presentFlashcardStudy(req)
                    }
                },
                onOpenImportTriage: { req in
                    showAttentionInbox = false
                    attentionInboxInitialSection = nil
                    scheduleSheetTransition {
                        presentImportTriage(req)
                    }
                },
                onInboxWebEvent: { payload in
                    handleInboxWebEvent(payload, profile: activeProfile)
                },
                onDismiss: {
                    showAttentionInbox = false
                    attentionInboxInitialSection = nil
                }
            )
        }
        .sheet(item: $newSessionRequest, onDismiss: {
            sessionLauncherStore.clearAll()
        }) { req in
            if let profile = activeProfile {
                MacNewSessionSheet(
                    appState: appState,
                    store: sessionLauncherStore,
                    profile: profile,
                    initialKind: req.initialKind,
                    initialHostID: req.initialHostID,
                    prefillCwd: req.prefillCwd,
                    knownHosts: nativeHomeStore.hosts,
                    canQueueInitialPrompt: MacFastPathPolicy.canQueueInitialPromptOnLaunch(
                        isFastPathEnabled: fastPathRouter.isFastPathEnabled,
                        isLocked: appState.isLocked
                    ),
                    onCreated: { result in
                        handleNewSessionCreated(result, profile: profile)
                    },
                    onOpenWebCompose: { hashRoute in
                        newSessionRequest = nil
                        sessionLauncherStore.clearAll()
                        handoffToWebView(hashRoute: hashRoute, reason: .compose, profile: profile)
                    },
                    onOpenWorktreeManager: { hostID in
                        newSessionRequest = nil
                        sessionLauncherStore.clearAll()
                        worktreeManagerInitialHostID = hostID
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(200))
                            guard !appState.isLocked,
                                  AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appState.isLocked) else { return }
                            showWorktreeManager = true
                        }
                    },
                    onDismiss: {
                        newSessionRequest = nil
                        sessionLauncherStore.clearAll()
                    }
                )
            }
        }
        .sheet(isPresented: $showMissionControlSheet, onDismiss: {
            if !fastPathRouter.isShowingMissionControl {
                missionControlStore.clearAll()
            }
        }) {
            if let profile = activeProfile {
                MacMissionControlView(
                    appState: appState,
                    missionStore: missionControlStore,
                    bridgeController: bridgeController,
                    profile: profile,
                    knownHosts: nativeHomeStore.hosts,
                    isPresentedAsSheet: true,
                    useNativeTerminal: fastPathRouter.shouldUseNativeTerminal,
                    onBackToHome: {
                        showMissionControlSheet = false
                    },
                    onOpenNativeTarget: { target in
                        showMissionControlSheet = false
                        openPermanentTab(target)
                    },
                    onOpenWebRoute: { hashRoute, reason in
                        showMissionControlSheet = false
                        handoffToWebView(hashRoute: hashRoute, reason: reason, profile: profile)
                    },
                    onOpenBrowser: { browserReq in
                        showMissionControlSheet = false
                        scheduleSheetTransition {
                            presentSharedBrowser(browserReq)
                        }
                    },
                    onOpenInspector: { card, tab in
                        showMissionControlSheet = false
                        if tab == .terminal {
                            openInspectorForMissionCard(card, tab: tab, profile: profile)
                        } else {
                            scheduleSheetTransition {
                                openInspectorForMissionCard(card, tab: tab, profile: profile)
                            }
                        }
                    },
                    onOpenNewSession: { kind, hostID in
                        showMissionControlSheet = false
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(200))
                            presentNewSessionSheet(kind: kind, hostID: hostID, prefillCwd: nil)
                        }
                    },
                    onApprovalResolved: { approvalID, hostID in
                        handleInboxWebEvent(
                            AttentionInboxWebEventPayload(
                                kind: .approvalResolved,
                                approvalId: approvalID,
                                hostId: hostID
                            ),
                            profile: profile
                        )
                    }
                )
                .frame(minWidth: 880, idealWidth: 1080, minHeight: 540, idealHeight: 680)
            }
        }
        .sheet(item: $diffViewerRequest, onDismiss: {
            diffViewerStore.clearAll()
        }) { req in
            MacNativeDiffViewerView(
                appState: appState,
                diffStore: diffViewerStore,
                profile: activeProfile,
                request: req,
                onAskAgent: { payload in
                    handleAskAgentPrefill(payload)
                },
                onOpenFileBrowser: { fileReq in
                    diffViewerRequest = nil
                    diffViewerStore.clearAll()
                    scheduleSheetTransition {
                        presentFileBrowser(fileReq)
                    }
                },
                onShareRouteQR: { payload, serverName, badge in
                    diffViewerRequest = nil
                    diffViewerStore.clearAll()
                    scheduleSheetTransition {
                        guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appState.isLocked) else { return }
                        routeHandoffItem = MacRouteHandoffSheetItem(
                            payload: payload,
                            serverName: serverName,
                            colorBadge: badge
                        )
                    }
                },
                onDismiss: {
                    diffViewerRequest = nil
                    diffViewerStore.clearAll()
                }
            )
        }
        .sheet(item: $fileBrowserRequest, onDismiss: {
            fileBrowserStore.clearAll()
        }) { req in
            MacNativeFileBrowserView(
                appState: appState,
                browserStore: fileBrowserStore,
                profile: activeProfile,
                request: req,
                onAskAgent: { payload in
                    handleAskAgentPrefill(payload)
                },
                onOpenDiffViewer: { diffReq in
                    fileBrowserRequest = nil
                    fileBrowserStore.clearAll()
                    scheduleSheetTransition {
                        presentDiffViewer(diffReq)
                    }
                },
                onDismiss: {
                    fileBrowserRequest = nil
                    fileBrowserStore.clearAll()
                }
            )
        }
        .sheet(item: $ciLogViewerRequest, onDismiss: {
            ciLogStore.clearAll()
        }) { req in
            MacNativeCiLogView(
                appState: appState,
                logStore: ciLogStore,
                profile: activeProfile,
                request: req,
                onOpenRoute: { hashRoute in
                    if let profile = activeProfile {
                        let reason = FastPathRouteBuilder.classifyWebHandoffReason(for: hashRoute)
                        handoffToWebView(hashRoute: hashRoute, reason: reason, profile: profile)
                    }
                },
                onFailureSent: { watchID, hostID in
                    handleInboxWebEvent(
                        AttentionInboxWebEventPayload(
                            kind: .ciFailureSent,
                            watchId: watchID,
                            hostId: hostID
                        ),
                        profile: activeProfile
                    )
                },
                onDismiss: {
                    ciLogViewerRequest = nil
                    ciLogStore.clearAll()
                }
            )
        }
        .sheet(item: $opsConsoleRequest, onDismiss: {
            opsConsoleStore.clearAll()
        }) { req in
            MacNativeCronWebhooksView(
                appState: appState,
                opsStore: opsConsoleStore,
                profile: activeProfile,
                availableHosts: resolvedOpsHosts,
                initialHostID: req.hostID,
                initialTab: req.tab,
                onOpenCiLogViewer: { logReq in
                    opsConsoleRequest = nil
                    opsConsoleStore.clearAll()
                    scheduleSheetTransition {
                        presentCiLogViewer(logReq)
                    }
                },
                onOpenRoute: { hashRoute in
                    if let profile = activeProfile {
                        let reason = FastPathRouteBuilder.classifyWebHandoffReason(for: hashRoute)
                        handoffToWebView(hashRoute: hashRoute, reason: reason, profile: profile)
                    }
                },
                onDismiss: {
                    opsConsoleRequest = nil
                    opsConsoleStore.clearAll()
                }
            )
        }
        .sheet(item: $notesBrowserSheetRequest, onDismiss: {
            if !fastPathRouter.isFastPathEnabled || fastPathRouter.selectedTarget?.isNotesVault != true {
                tabStore.fallbackNotesStore.clearAll()
                noteEditorStore.clearAll()
                tabStore.fallbackAnnotationsStore.clearAll()
            }
        }) { req in
            if let profile = activeProfile, let vaultID = req.vaultID {
                MacNotesBrowserView(
                    appState: appState,
                    notesStore: tabStore.fallbackNotesStore,
                    editorStore: noteEditorStore,
                    annotationsStore: tabStore.fallbackAnnotationsStore,
                    bridgeController: bridgeController,
                    profile: profile,
                    vaultID: vaultID,
                    vaultName: req.vaultName ?? vaultID,
                    hostID: req.hostID,
                    initialNotePath: req.notePath,
                    isPresentedAsSheet: true,
                    onOpenFullWebView: { hashRoute in
                        notesBrowserSheetRequest = nil
                        handoffToWebView(hashRoute: hashRoute, reason: .notes, profile: profile)
                    },
                    onOpenInNewWindow: { hashRoute in
                        openRouteInNewWindow(hashRoute, profile: profile)
                    },
                    onAskVaultAI: { targetVaultID, promptText, targetHostID in
                        notesBrowserSheetRequest = nil
                        scheduleSheetTransition {
                            handleAskVaultAI(
                                vaultID: targetVaultID,
                                promptText: promptText,
                                hostID: targetHostID,
                                profile: profile
                            )
                        }
                    },
                    onShareRouteQR: { payload, serverName, badge in
                        notesBrowserSheetRequest = nil
                        scheduleSheetTransition {
                            guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appState.isLocked) else { return }
                            routeHandoffItem = MacRouteHandoffSheetItem(
                                payload: payload,
                                serverName: serverName,
                                colorBadge: badge
                            )
                        }
                    },
                    onResumeUnsavedDraft: { draftVaultID, draftHostID, draftVaultName, draftNotePath in
                        tabStore.fallbackNotesStore.bumpOpenNoteRequestNonce()
                        notesBrowserSheetRequest = MacNotesOpenRequest(
                            vaultID: draftVaultID,
                            hostID: draftHostID,
                            vaultName: draftVaultName,
                            notePath: draftNotePath
                        )
                    },
                    onStartFlashcardStudy: { studyReq in
                        notesBrowserSheetRequest = nil
                        scheduleSheetTransition {
                            presentFlashcardStudy(studyReq)
                        }
                    },
                    onOpenImportTriage: { triageReq in
                        notesBrowserSheetRequest = nil
                        scheduleSheetTransition {
                            presentImportTriage(triageReq)
                        }
                    },
                    onOpenOfflineReader: {
                        notesBrowserSheetRequest = nil
                        scheduleSheetTransition {
                            presentOfflineReader()
                        }
                    },
                    onDismissSheet: {
                        notesBrowserSheetRequest = nil
                    }
                )
                .frame(minWidth: 960, idealWidth: 1180, minHeight: 620, idealHeight: 760)
            }
        }
    }

    // MARK: - Factored M2B Sheets, Notifications & Lifecycle (Keeps Body Type-Check Fast)

    @ViewBuilder
    private func applyM2BSheets<Content: View>(to content: Content) -> some View {
        content
            .sheet(item: $flashcardStudyRequest, onDismiss: {
                studyDeckStore.clearAll()
            }) { req in
                MacFlashcardStudyView(
                    appState: appState,
                    deckStore: studyDeckStore,
                    profile: activeProfile,
                    request: req,
                    onOpenNoteInReader: { vID, vName, hID, path in
                        flashcardStudyRequest = nil
                        studyDeckStore.clearAll()
                        scheduleSheetTransition {
                            presentNotes(MacNotesOpenRequest(
                                vaultID: vID,
                                hostID: hID,
                                vaultName: vName,
                                notePath: path
                            ))
                        }
                    },
                    onOpenInWebView: { hashRoute in
                        flashcardStudyRequest = nil
                        studyDeckStore.clearAll()
                        if let profile = activeProfile {
                            handoffToWebView(hashRoute: hashRoute, reason: .notes, profile: profile)
                        }
                    },
                    onDismiss: {
                        flashcardStudyRequest = nil
                        studyDeckStore.clearAll()
                    }
                )
            }
            .sheet(isPresented: $showOfflineReader) {
                MacOfflineReaderView(
                    appState: appState,
                    notesStore: appState.offlineNotesStore,
                    profile: activeProfile,
                    onOpenInWebView: { hashRoute in
                        showOfflineReader = false
                        if let profile = activeProfile {
                            handoffToWebView(hashRoute: hashRoute, reason: .notes, profile: profile)
                        }
                    },
                    onStartFlashcardStudy: { studyReq in
                        showOfflineReader = false
                        scheduleSheetTransition {
                            presentFlashcardStudy(studyReq)
                        }
                    },
                    onDismiss: {
                        showOfflineReader = false
                    }
                )
            }
            .sheet(item: $importTriageRequest, onDismiss: {
                importTriageStore.clearAll()
            }) { req in
                MacImportTriageView(
                    appState: appState,
                    triageStore: importTriageStore,
                    profile: activeProfile,
                    request: req,
                    onOpenLandedNote: { landedPath in
                        importTriageRequest = nil
                        importTriageStore.clearAll()
                        scheduleSheetTransition {
                            presentNotes(MacNotesOpenRequest(
                                vaultID: req.vaultID,
                                hostID: req.hostID,
                                vaultName: req.vaultName,
                                notePath: landedPath
                            ))
                        }
                    },
                    onDismiss: {
                        importTriageRequest = nil
                        importTriageStore.clearAll()
                    }
                )
            }
            .sheet(item: $docWorkspacesSheetRequest, onDismiss: {
                if !fastPathRouter.isFastPathEnabled || fastPathRouter.selectedTarget?.isDocWorkspace != true {
                    tabStore.fallbackDocWorkspacesStore.clearAll()
                }
            }) { req in
                if let profile = activeProfile {
                    MacDocWorkspacesView(
                        appState: appState,
                        docsStore: tabStore.fallbackDocWorkspacesStore,
                        profile: profile,
                        workspaceID: req.workspaceID,
                        workspaceName: req.workspaceName,
                        hostID: req.hostID,
                        isPresentedAsSheet: true,
                        onOpenWebHome: {
                            docWorkspacesSheetRequest = nil
                            handoffToWebView(
                                hashRoute: FastPathRouteBuilder.homeHash(hostID: req.hostID),
                                reason: .fullWebView,
                                profile: profile
                            )
                        },
                        onDismissSheet: {
                            docWorkspacesSheetRequest = nil
                        }
                    )
                    .frame(minWidth: 860, idealWidth: 1020, minHeight: 560, idealHeight: 680)
                }
            }
    }

    @ViewBuilder
    private func applyM2CSheets<Content: View>(to content: Content) -> some View {
        content
            .sheet(item: $browserSheetPresentation, onDismiss: {
                nativeBrowserStore.disconnectAndWipe()
            }) { presentation in
                if let profile = activeProfile {
                    MacNativeBrowserView(
                        appState: appState,
                        browserStore: nativeBrowserStore,
                        profile: profile,
                        initialPresentation: presentation,
                        onOpenFullWebView: { hashRoute in
                            browserSheetPresentation = nil
                            nativeBrowserStore.disconnectAndWipe()
                            handoffToWebView(hashRoute: hashRoute, reason: .fullWebView, profile: profile)
                        },
                        onOpenInNewWindow: { hashRoute in
                            browserSheetPresentation = nil
                            nativeBrowserStore.disconnectAndWipe()
                            openRouteInNewWindow(hashRoute, profile: profile)
                        },
                        onHelpResolved: { helpID, outcome in
                            tabStore.markBrowserHelpResolvedLocally(helpID: helpID, outcome: outcome)
                            Task { @MainActor in
                                await appState.refreshAll()
                                if isShowingNativeFastPath {
                                    await nativeHomeStore.refresh(for: profile)
                                }
                                if fastPathRouter.isShowingMissionControl || showMissionControlSheet {
                                    await missionControlStore.refresh(for: profile, knownHosts: nativeHomeStore.hosts, silent: true)
                                }
                            }
                        },
                        onDismiss: {
                            browserSheetPresentation = nil
                            nativeBrowserStore.disconnectAndWipe()
                        }
                    )
                }
            }
    }

    @ViewBuilder
    private func applyM2DSheets<Content: View>(to content: Content) -> some View {
        content
            .sheet(item: $meetingRecorderRequest) { req in
                MacMeetingRecorderView(
                    appState: appState,
                    recorder: appState.meetingRecorder,
                    profile: activeProfile,
                    request: req,
                    onDismiss: {
                        meetingRecorderRequest = nil
                    }
                )
            }
    }

    // Split so the Swift type checker can solve each modifier chain; application order is unchanged.
    private func applyNotificationObservers<Content: View>(to content: Content) -> some View {
        applyFeatureNotificationObservers(to: applyTabNotificationObservers(to: applyWindowNotificationObservers(to: content)))
    }

    @ViewBuilder
    private func applyWindowNotificationObservers<Content: View>(to content: Content) -> some View {
        content
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacToggleInspectorActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked else { return }
                if let profile = activeProfile {
                    syncInspectorTargetURL(for: profile)
                }
                inspectorStore.toggleInspector(isLocked: appState.isLocked)
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacReturnToNativeHomeActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, fastPathRouter.canReturnToNativeHome else { return }
                fastPathRouter.returnToNativeHome()
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenFullWebActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, let profile = activeProfile else { return }
                let route = currentFullWebRoute(for: profile)
                let reason: WebViewHandoffReason = {
                    switch activeToolbarSurface {
                    case .terminal: return .terminal
                    case .notes: return .notes
                    default: return .fullWebView
                    }
                }()
                handoffToWebView(hashRoute: route, reason: reason, profile: profile)
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacToolbarMenuActionActiveWindow)) { note in
                handleToolbarMenuActionNotification(note)
            }
            .onReceive(NotificationCenter.default.publisher(for: MacNetworkPathObserver.networkDidChangeNotification)) { _ in
                handleWindowNetworkDidChange()
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
                nativeHomeStore.stopPolling()
                tabStore.handleSceneDidEnterBackground()
                if appState.isLocked {
                    browserSheetPresentation = nil
                    nativeBrowserStore.handleSceneBackgrounded(isLocked: true)
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
                if isShowingNativeFastPath, let profile = activeProfile, !appState.isLocked {
                    tabStore.handleSceneDidBecomeActive(profile: profile)
                }
            }
    }

    @ViewBuilder
    private func applyTabNotificationObservers<Content: View>(to content: Content) -> some View {
        content
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacNewTabActiveWindow)) { _ in
                guard bridgeController.isKeyWindow,
                      bridgeController.attachedWindow?.attachedSheet == nil,
                      !appState.isLocked,
                      activeProfile != nil else { return }
                presentNewSessionSheet(kind: .codingSession, hostID: resolvedToolbarHostID, prefillCwd: nil)
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacCloseTabActiveWindow)) { _ in
                guard bridgeController.isKeyWindow,
                      bridgeController.attachedWindow?.attachedSheet == nil,
                      !appState.isLocked,
                      isShowingSessionTabSurface,
                      let activeTabID = tabStore.state.activeTabID else { return }
                requestCloseSessionTab(id: activeTabID)
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacCloseOtherTabsActiveWindow)) { _ in
                guard bridgeController.isKeyWindow,
                      bridgeController.attachedWindow?.attachedSheet == nil,
                      !appState.isLocked,
                      isShowingSessionTabSurface,
                      let activeTabID = tabStore.state.activeTabID else { return }
                requestCloseOtherSessionTabs(keeping: activeTabID)
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacNextTabActiveWindow)) { _ in
                guard bridgeController.isKeyWindow,
                      bridgeController.attachedWindow?.attachedSheet == nil,
                      !appState.isLocked,
                      isShowingSessionTabSurface else { return }
                _ = handleControlTabCycle(.nextTab)
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacPreviousTabActiveWindow)) { _ in
                guard bridgeController.isKeyWindow,
                      bridgeController.attachedWindow?.attachedSheet == nil,
                      !appState.isLocked,
                      isShowingSessionTabSurface else { return }
                _ = handleControlTabCycle(.previousTab)
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacMoveTabToNewWindowActiveWindow)) { _ in
                guard bridgeController.isKeyWindow,
                      bridgeController.attachedWindow?.attachedSheet == nil,
                      !appState.isLocked,
                      isShowingSessionTabSurface,
                      let activeTabID = tabStore.state.activeTabID else { return }
                requestMoveSessionTabToNewWindow(id: activeTabID)
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacPinActivePreviewTabActiveWindow)) { _ in
                guard bridgeController.isKeyWindow,
                      bridgeController.attachedWindow?.attachedSheet == nil,
                      !appState.isLocked,
                      isShowingSessionTabSurface,
                      let activeTabID = tabStore.state.activeTabID else { return }
                pinPreviewSessionTab(id: activeTabID)
            }
    }

    @ViewBuilder
    private func applyFeatureNotificationObservers<Content: View>(to content: Content) -> some View {
        content
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenWorktreesActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked,
                      AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appState.isLocked) else { return }
                worktreeManagerInitialHostID = MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID
                    ?? (isShowingNativeFastPath ? nativeHomeStore.selectedHostID : nil)
                showWorktreeManager = true
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenGlobalSearchActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked,
                      AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appState.isLocked) else { return }
                showGlobalSearch = true
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenDiagnosticsActiveWindow)) { _ in
                guard bridgeController.isKeyWindow,
                      AppLockPolicy.allowsDiagnosticsPresentation(isLocked: appState.isLocked) else { return }
                showDiagnostics = true
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacShareRouteQRActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, let profile = activeProfile else { return }
                presentRouteHandoffQR(for: profile)
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenDiffActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, activeProfile != nil,
                      AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else { return }
                if let req = MacOpsPolicy.resolveDiffRequest(
                    fromInspectorURL: bridgeController.effectiveInspectorURL,
                    selectedTarget: fastPathRouter.selectedTarget,
                    isShowingNativeFastPath: isShowingNativeFastPath
                ) {
                    presentDiffViewer(req)
                } else {
                    showToast(NativeToastPayload(kind: .info, message: "Open a session to view its Git diff or artifacts."))
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenFilesActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, activeProfile != nil,
                      AppLockPolicy.allowsFileBrowserPresentation(isLocked: appState.isLocked) else { return }
                if let req = MacOpsPolicy.resolveFileBrowserRequest(
                    fromInspectorURL: bridgeController.effectiveInspectorURL,
                    selectedTarget: fastPathRouter.selectedTarget,
                    isShowingNativeFastPath: isShowingNativeFastPath
                ) {
                    presentFileBrowser(req)
                } else {
                    showToast(NativeToastPayload(kind: .info, message: "Open a coding session to browse workspace files."))
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenArtifactsActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, activeProfile != nil,
                      AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else { return }
                if let req = toolbarCapabilities.artifactsRequest {
                    presentDiffViewer(req)
                } else {
                    showToast(NativeToastPayload(kind: .info, message: "Open a session or Pocket Agent chat to view artifacts."))
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacStopSessionActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, activeProfile != nil else { return }
                if toolbarCapabilities.canStopSession {
                    requestStopActiveSession()
                } else {
                    showToast(NativeToastPayload(kind: .info, message: "Open a live coding or terminal session to stop it."))
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenOpsConsoleActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, activeProfile != nil,
                      AppLockPolicy.allowsOpsConsolePresentation(isLocked: appState.isLocked) else { return }
                let hostID = isShowingNativeFastPath
                    ? nativeHomeStore.selectedHostID
                    : MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID
                presentOpsConsole(MacOpsConsoleRequest(tab: .cron, hostID: hostID))
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenNotesActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, activeProfile != nil,
                      AppLockPolicy.allowsNativeNotesPresentation(isLocked: appState.isLocked) else { return }
                presentNotes(MacNotesOpenRequest())
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenImportTriageActiveWindow)) { _ in
                handleOpenImportTriageNotification()
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenBrowserActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, activeProfile != nil,
                      AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked) else { return }
                presentSharedBrowser(nil)
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenVoiceModeActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, let profile = activeProfile,
                      AppLockPolicy.allowsVoiceModePresentation(isLocked: appState.isLocked) else { return }
                presentVoiceMode(MacVoiceModeOpenPayload(
                    mode: voiceModeStore.voiceHUD.voice.mode,
                    hostLabel: profile.name,
                    triggerWebStart: !voiceModeStore.voiceHUD.voice.active
                ))
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenMeetingRecorderActiveWindow)) { _ in
                guard bridgeController.isKeyWindow, !appState.isLocked, activeProfile != nil,
                      AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: appState.isLocked) else { return }
                let hostID = isShowingNativeFastPath
                    ? nativeHomeStore.selectedHostID
                    : MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID
                presentMeetingRecorder(MacMeetingRecorderOpenRequest(hostID: hostID))
            }
            .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacQuickCaptureCommitted)) { note in
                handleQuickCaptureCommittedNotification(note)
            }
    }

    // Split so the Swift type checker can solve each modifier chain; application order is unchanged.
    private func applyLifecycleHandlers<Content: View>(to content: Content) -> some View {
        applySessionLifecycleHandlers(to: applyNavigationLifecycleHandlers(to: content))
    }

    @ViewBuilder
    private func applyNavigationLifecycleHandlers<Content: View>(to content: Content) -> some View {
        content
            .onChange(of: activeProfile?.id) { _, newID in
                handleActiveProfileIDChanged(newID)
            }
            .onChange(of: activeProfile?.urlString) { _, _ in
                handleActiveProfileURLChanged()
            }
            .onChange(of: appState.fastPathRouter.isFastPathEnabled) { _, enabled in
                handleFastPathEnabledChanged(enabled)
            }
            .onChange(of: appState.fastPathRouter.isNativeTerminalEnabled) { _, enabled in
                fastPathRouter.setNativeTerminalEnabled(enabled)
                if !enabled {
                    _ = tabStore.closeTerminalTabs()
                    fastPathRouter.selectNativeTarget(tabStore.activeTarget)
                }
                syncFastPathBridgeAndTitle()
                syncTabMenuCapabilities()
            }
            .onChange(of: fastPathRouter.activeSurface) { _, _ in
                syncFastPathBridgeAndTitle()
                syncTabMenuCapabilities()
            }
            .onChange(of: fastPathRouter.selectedTarget) { _, _ in
                inspectedMissionCardURL = nil
                syncFastPathBridgeAndTitle()
                syncTabMenuCapabilities()
            }
            .onChange(of: tabStore.state.tabs.count) { _, _ in
                syncTabMenuCapabilities()
            }
            .onChange(of: tabStore.state.activeTabID) { _, _ in
                syncTabMenuCapabilities()
            }
            .onChange(of: noteEditorStore.hasUnsavedChanges) { _, _ in
                syncTabMenuCapabilities()
            }
            .onChange(of: notesBrowserStore.activeDocument?.path) { _, _ in
                syncFastPathBridgeAndTitle()
            }
            .onChange(of: fastPathRouter.isShowingMissionControl) { _, showing in
                if !showing {
                    inspectedMissionCardURL = nil
                }
                syncFastPathBridgeAndTitle()
                syncTabMenuCapabilities()
            }
            .onChange(of: inspectorStore.isInspectorOpen) { _, open in
                if !open {
                    inspectedMissionCardURL = nil
                    syncFastPathBridgeAndTitle()
                }
            }
    }

    @ViewBuilder
    private func applySessionLifecycleHandlers<Content: View>(to content: Content) -> some View {
        content
            .onChange(of: appState.authLogoutSequence) { _, _ in
                dismissTransientOverlaysAndClearInspector()
                handleFastPathSignedOut(shouldReloadWeb: false, profile: activeProfile)
            }
            .onChange(of: appState.authLoginSequence) { _, _ in
                handleAuthLoginSequenceChanged()
            }
            .onChange(of: appState.memoryWipeSequence) { _, _ in
                handleMemoryWipeSequenceChanged()
            }
            .onChange(of: appState.isLocked) { _, locked in
                if locked {
                    isDraggingInspectorDivider = false
                    dragStartRatio = nil
                }
                handleLockStateChanged(locked)
            }
            .onChange(of: appState.isAuthenticated) { _, authenticated in
                if !authenticated {
                    dismissTransientOverlaysAndClearInspector()
                    handleFastPathSignedOut(shouldReloadWeb: false, profile: activeProfile)
                }
            }
            .onDisappear {
                clearAllWindowStores()
                voiceModeStore.teardown()
                MacAudioCoordinator.shared.setWebVoiceActive(false, for: shellWindowID)
                MacAudioCoordinator.shared.unregisterRemoteCommandHandler(for: shellWindowID)
                bridgeController.nativeDiffAskAgentHandler = nil
                bridgeController.pendingNavigation = nil
                bridgeController.pendingChromeAction = nil
                bridgeController.webWindowTitle = nil
                bridgeController.clearAllSurfaceActions()
            }
    }

    @ViewBuilder
    private func applyM2ELifecycleHandlers<Content: View>(to content: Content) -> some View {
        content
            .onChange(of: bridgeController.currentURL) { _, _ in
                syncHandoffForKeyWindow()
            }
            .onChange(of: bridgeController.nativeTargetURL) { _, _ in
                syncHandoffForKeyWindow()
            }
            .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { note in
                if let win = note.object as? NSWindow, win === bridgeController.attachedWindow {
                    syncHandoffForKeyWindow()
                }
            }
            .onChange(of: nativeHomeStore.projects.count) { _, _ in
                syncNativeSpotlightItemsIfNeeded()
            }
            .onChange(of: nativeHomeStore.vaults.count) { _, _ in
                syncNativeSpotlightItemsIfNeeded()
            }
            .onChange(of: appState.spotlightManager.isEnabled) { _, enabled in
                if enabled {
                    syncNativeSpotlightItemsIfNeeded()
                }
            }
            .onChange(of: resolvedToolbarMenuCapabilities) { _, newCaps in
                appState.updateShellWindowToolbarMenuCapabilities(id: shellWindowID, capabilities: newCaps)
            }
    }

    private func handleWindowNetworkDidChange() {
        let online = appState.networkObserver.isOnline
        if let profile = activeProfile, !appState.isLocked, flashcardStudyRequest != nil {
            Task { @MainActor in
                await studyDeckStore.handleNetworkAvailabilityChanged(isOnline: online, profile: profile)
            }
        }
        if online, !appState.isLocked, browserSheetPresentation != nil {
            nativeBrowserStore.handleNetworkPathRecovered()
        }
        if !online {
            nativeHomeStore.stopPolling()
        }
        if isShowingNativeFastPath, let profile = activeProfile, !appState.isLocked {
            tabStore.handleNetworkPathChanged(isOnline: online, profile: profile)
            if online {
                Task { @MainActor in
                    await nativeHomeStore.refresh(for: profile, silent: true)
                    if AppLockPolicy.allowsUsageNetworkActivity(isLocked: appState.isLocked) {
                        await usageStore.refresh(for: profile, knownHosts: nativeHomeStore.hosts, silent: true)
                    }
                    if fastPathRouter.isShowingMissionControl || showMissionControlSheet {
                        await missionControlStore.refresh(for: profile, knownHosts: nativeHomeStore.hosts, silent: true)
                    }
                    await tabStore.refreshOfflineNotesTabsIfOnline(
                        profile: profile,
                        noteEditorStore: noteEditorStore
                    )
                }
            }
        } else {
            tabStore.recordNetworkReachability(isOnline: online)
        }
    }

    private func handleOpenImportTriageNotification() {
        guard bridgeController.isKeyWindow, !appState.isLocked, let profile = activeProfile,
              AppLockPolicy.allowsImportTriagePresentation(isLocked: appState.isLocked) else { return }
        if let activeVault = notesBrowserStore.activeVault {
            presentImportTriage(MacImportTriageRequest(
                vaultID: activeVault.vaultID,
                vaultName: activeVault.name,
                hostID: activeVault.hostID
            ))
        } else if let defaultVault = resolveDefaultNotesVault(for: profile) {
            presentImportTriage(MacImportTriageRequest(
                vaultID: defaultVault.vaultID,
                vaultName: defaultVault.name,
                hostID: defaultVault.hostID
            ))
        } else {
            showToast(NativeToastPayload(kind: .info, message: "No Notes vault available yet for Import Triage."))
        }
    }

    private func handleQuickCaptureCommittedNotification(_ note: Notification) {
        guard let event = note.object as? MacQuickCaptureCommittedEvent,
              let profile = activeProfile,
              !appState.isLocked else { return }
        Task { @MainActor in
            await tabStore.refreshMatchingNotesTabsAfterQuickCapture(
                event: event,
                profile: profile,
                isOnline: appState.networkObserver.isOnline,
                noteEditorStore: noteEditorStore
            )
        }
    }

    private func handleActiveProfileIDChanged(_ newID: UUID?) {
        dismissTransientOverlaysAndClearInspector()
        bridgeController.pendingNavigation = nil
        bridgeController.nativeTargetURL = nil
        bridgeController.webWindowTitle = nil
        bridgeController.clearAllSurfaceActions()
        if newID == nil {
            fastPathRouter.handleServerDeleted(remainingEmpty: appState.serverStore.profiles.isEmpty)
            handleAllWindowStoresServerDeleted()
        } else {
            fastPathRouter.handleServerSwitched()
            handleAllWindowStoresServerSwitched()
        }
        syncFastPathBridgeAndTitle()
    }

    private func handleActiveProfileURLChanged() {
        bridgeController.pendingNavigation = nil
        bridgeController.nativeTargetURL = nil
        bridgeController.webWindowTitle = nil
        bridgeController.clearAllSurfaceActions()
        inspectedMissionCardURL = nil
        handleAllWindowStoresServerSwitched()
        dismissTransientOverlaysAndClearInspector()
        syncFastPathBridgeAndTitle()
    }

    private func handleFastPathEnabledChanged(_ enabled: Bool) {
        fastPathRouter.setFastPathEnabled(enabled)
        if !enabled {
            pendingTabClosePrompt = nil
            nativeHomeStore.clearAll()
            tabStore.clearAll()
            missionControlStore.clearAll()
            usageStore.clearAll()
            noteEditorStore.clearAll()
            studyDeckStore.clearAll()
            importTriageStore.clearAll()
            nativeBrowserStore.disconnectAndWipe()
            browserSheetPresentation = nil
            bridgeController.nativeTargetURL = nil
            inspectedMissionCardURL = nil
        }
        syncFastPathBridgeAndTitle()
        syncTabMenuCapabilities()
    }

    private func handleAuthLoginSequenceChanged() {
        guard let profile = activeProfile,
              !appState.isLocked,
              appState.lastAuthenticatedProfileID == profile.id else {
            return
        }
        setAllWindowStoresAuthenticated(true)
        fastPathRouter.handleAuthenticatedChanged(true)
        syncFastPathBridgeAndTitle()
    }

    private func handleMemoryWipeSequenceChanged() {
        dismissTransientOverlaysAndClearInspector()
        bridgeController.pendingNavigation = nil
        bridgeController.nativeTargetURL = nil
        bridgeController.webWindowTitle = nil
        bridgeController.clearAllSurfaceActions()
        clearAllWindowStores()
        if appState.isLocked {
            setAllWindowStoresLocked(true)
        }
        syncFastPathBridgeAndTitle()
    }

    private func handleLockStateChanged(_ locked: Bool) {
        inspectorStore.setLocked(locked)
        fastPathRouter.setLocked(locked)
        setAllWindowStoresLocked(locked)
        if locked {
            dismissTransientOverlaysAndClearInspector()
            bridgeController.pendingNavigation = nil
            bridgeController.nativeTargetURL = nil
            bridgeController.webWindowTitle = nil
            bridgeController.clearAllSurfaceActions()
            activeToast = nil
            loadError = nil
        }
        syncFastPathBridgeAndTitle()
    }

    private func clearAllWindowStores() {
        inspectorStore.clearTransientState()
        pendingTabClosePrompt = nil
        nativeHomeStore.clearAll()
        tabStore.clearAll()
        missionControlStore.clearAll()
        sessionLauncherStore.clearAll()
        usageStore.clearAll()
        diffViewerStore.clearAll()
        fileBrowserStore.clearAll()
        ciLogStore.clearAll()
        opsConsoleStore.clearAll()
        noteEditorStore.clearAll()
        studyDeckStore.clearAll()
        importTriageStore.clearAll()
        nativeBrowserStore.disconnectAndWipe()
        if appState.isLocked {
            voiceModeStore.setLocked(true)
        } else {
            MacAudioCoordinator.shared.setWebVoiceActive(false, for: shellWindowID)
            voiceModeStore.handleLogout()
        }
        syncTabMenuCapabilities()
    }

    private func setAllWindowStoresLocked(_ locked: Bool) {
        if locked {
            pendingTabClosePrompt = nil
        }
        nativeHomeStore.setLocked(locked)
        tabStore.setLocked(locked)
        missionControlStore.setLocked(locked)
        sessionLauncherStore.setLocked(locked)
        usageStore.setLocked(locked)
        diffViewerStore.setLocked(locked)
        fileBrowserStore.setLocked(locked)
        ciLogStore.setLocked(locked)
        opsConsoleStore.setLocked(locked)
        noteEditorStore.setLocked(locked)
        studyDeckStore.setLocked(locked)
        importTriageStore.setLocked(locked)
        nativeBrowserStore.setLocked(locked)
        voiceModeStore.setLocked(locked)
        syncTabMenuCapabilities()
    }

    private func setAllWindowStoresAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            pendingTabClosePrompt = nil
        }
        nativeHomeStore.setAuthenticated(authenticated, serverID: activeProfile?.id)
        tabStore.setAuthenticated(authenticated)
        missionControlStore.setAuthenticated(authenticated)
        sessionLauncherStore.setAuthenticated(authenticated)
        usageStore.setAuthenticated(authenticated)
        diffViewerStore.setAuthenticated(authenticated)
        fileBrowserStore.setAuthenticated(authenticated)
        ciLogStore.setAuthenticated(authenticated)
        opsConsoleStore.setAuthenticated(authenticated)
        noteEditorStore.setAuthenticated(authenticated)
        studyDeckStore.setAuthenticated(authenticated)
        importTriageStore.setAuthenticated(authenticated)
        nativeBrowserStore.setAuthenticated(authenticated)
        syncTabMenuCapabilities()
    }

    private func handleAllWindowStoresServerSwitched() {
        pendingTabClosePrompt = nil
        nativeHomeStore.handleServerSwitched()
        tabStore.handleServerSwitched()
        missionControlStore.handleServerSwitched()
        sessionLauncherStore.handleServerSwitched()
        usageStore.handleServerSwitched()
        diffViewerStore.handleServerSwitched()
        fileBrowserStore.handleServerSwitched()
        ciLogStore.handleServerSwitched()
        opsConsoleStore.handleServerSwitched()
        noteEditorStore.handleServerSwitched()
        studyDeckStore.handleServerSwitched()
        importTriageStore.handleServerSwitched()
        nativeBrowserStore.handleServerSwitched()
        MacAudioCoordinator.shared.setWebVoiceActive(false, for: shellWindowID)
        voiceModeStore.handleServerSwitched()
        syncTabMenuCapabilities()
    }

    private func handleAllWindowStoresServerDeleted() {
        pendingTabClosePrompt = nil
        nativeHomeStore.handleServerDeleted()
        tabStore.handleServerDeleted()
        missionControlStore.handleServerDeleted()
        sessionLauncherStore.handleServerDeleted()
        usageStore.handleServerDeleted()
        diffViewerStore.handleServerDeleted()
        fileBrowserStore.handleServerDeleted()
        ciLogStore.handleServerDeleted()
        opsConsoleStore.handleServerDeleted()
        noteEditorStore.handleServerDeleted()
        studyDeckStore.handleServerDeleted()
        importTriageStore.handleServerDeleted()
        nativeBrowserStore.handleServerDeleted()
        MacAudioCoordinator.shared.setWebVoiceActive(false, for: shellWindowID)
        voiceModeStore.handleServerDeleted()
        syncTabMenuCapabilities()
    }

    // MARK: - One-Row Native Toolbar (Option A, PA-433)

    @ToolbarContentBuilder
    private var shellToolbarContent: some ToolbarContent {
        if !appState.isLocked, let profile = activeProfile {
            if toolbarCapabilities.canReturnToNativeHome {
                ToolbarItem(placement: .navigation) {
                    Button {
                        fastPathRouter.returnToNativeHome()
                    } label: {
                        Label("Native Home", systemImage: "chevron.left")
                    }
                    .help("Return to Native Home")
                    .accessibilityIdentifier("macShell.returnToNativeHomeButton")
                }
            }

            if let badge = resolvedToolbarHostBadge {
                ToolbarItem(placement: .automatic) {
                    MacHostColorBadgePill(badge: badge, compact: true)
                        .accessibilityIdentifier("macShell.hostColorBadge")
                }
            }

            if !toolbarAttentionItems.isEmpty {
                ToolbarItemGroup(placement: .automatic) {
                    ForEach(toolbarAttentionItems) { item in
                        MacToolbarAttentionButton(
                            item: item,
                            standingNotices: toolbarStandingNotices,
                            isDisabled: appState.isLocked,
                            onActivateAudio: {
                                handleActivateToolbarAudioItem(item, profile: profile)
                            },
                            onOpenInspectorInfo: {
                                syncInspectorTargetURL(for: profile)
                                inspectorStore.openInspector(tab: .info, isLocked: appState.isLocked)
                            }
                        )
                    }
                }
            }

            // Group 1 (Trailing, monochrome): New (Coding Session, Pocket Agent Chat, Voice Mode, Meeting Recorder)
            ToolbarItem(placement: .primaryAction) {
                newToolbarMenu(for: profile)
            }

            // Group 2 (Trailing, monochrome): Diff + More
            ToolbarItemGroup(placement: .primaryAction) {
                Button {
                    if let diffReq = toolbarCapabilities.diffRequest {
                        presentDiffViewer(diffReq)
                    }
                } label: {
                    Label("Diff", systemImage: "doc.text.magnifyingglass")
                }
                .disabled(!toolbarCapabilities.canShowDiff)
                .help(toolbarCapabilities.canShowDiff ? "View Git Diff (⌘⇧D)" : "Open a session to view its Git Diff")
                .accessibilityIdentifier("macShell.diffButton")

                moreToolbarMenu(for: profile)
            }

            // Group 3 (Trailing, monochrome): Inspector toggle
            ToolbarItem(placement: .primaryAction) {
                Toggle(
                    isOn: Binding(
                        get: { inspectorStore.isInspectorOpen },
                        set: { shouldOpen in
                            guard !appState.isLocked else { return }
                            syncInspectorTargetURL(for: profile)
                            if shouldOpen {
                                inspectorStore.openInspector(isLocked: appState.isLocked)
                            } else {
                                inspectorStore.closeInspector()
                            }
                        }
                    )
                ) {
                    Label(
                        inspectorStore.isInspectorOpen ? "Hide Inspector" : "Show Inspector",
                        systemImage: "sidebar.right"
                    )
                }
                .toggleStyle(.button)
                .help(inspectorStore.isInspectorOpen ? "Hide Workspace Inspector (⌘⌥I)" : "Show Workspace Inspector (⌘⌥I)")
                .accessibilityIdentifier("macShell.toggleInspectorButton")
            }
        }
    }

    @ViewBuilder
    private func newToolbarMenu(for profile: ServerProfile) -> some View {
        let hostID = resolvedToolbarHostID
        Menu {
            Button {
                presentNewSessionSheet(kind: .codingSession, hostID: hostID, prefillCwd: nil)
            } label: {
                Label("New Coding Session…", systemImage: "terminal")
            }

            Button {
                presentNewSessionSheet(kind: .pocketAgent, hostID: hostID, prefillCwd: nil)
            } label: {
                Label("New Pocket Agent Chat…", systemImage: "sparkles")
            }

            Divider()

            Button {
                presentVoiceMode(MacVoiceModeOpenPayload(
                    mode: voiceModeStore.voiceHUD.voice.mode,
                    hostLabel: nativeHomeStore.selectedHostLabel ?? profile.name,
                    triggerWebStart: !voiceModeStore.voiceHUD.voice.active
                ))
            } label: {
                Label("Voice Mode…", systemImage: "waveform.circle")
            }

            Button {
                presentMeetingRecorder(MacMeetingRecorderOpenRequest(hostID: hostID))
            } label: {
                Label(
                    appState.meetingRecorder.isRecording
                        ? "Meeting Recorder (\(appState.meetingRecorder.formattedElapsedTotal))…"
                        : "Meeting Recorder…",
                    systemImage: appState.meetingRecorder.isRecording ? "record.circle.fill" : "waveform.badge.mic"
                )
            }
        } label: {
            Label("New", systemImage: "square.and.pencil")
        }
        .menuIndicator(.hidden)
        .help("New Session, Chat, Voice Mode or Meeting Recorder (⌘⇧N)")
        .accessibilityLabel("New")
        .accessibilityIdentifier("macShell.newSessionMenu")
    }

    @ViewBuilder
    private func moreToolbarMenu(for profile: ServerProfile) -> some View {
        let caps = toolbarCapabilities
        let surface = caps.surface
        let hasModeSubmenu = surface == .codingSession
            && nativeChatStore.sessionIsLive
            && !nativeChatStore.availableModes.isEmpty
        let hasChatExportItems = (surface == .codingSession || surface == .plannerChat || surface == .conversation)
            && !nativeChatStore.timeline.isEmpty
        let hasViewSpecificItems = caps.canBrowseFiles
            || caps.canShowArtifacts
            || caps.sharedBrowser != nil
            || caps.parentChatID != nil
            || hasModeSubmenu
            || hasChatExportItems
            || surface == .terminal
            || surface == .notes
            || (surface == .docWorkspace && bridgeController.docWorkspaceRefreshHandler != nil)
            || surface == .fullWeb

        Menu {
            // Current-chat / current-view actions
            if let fileReq = caps.fileBrowserRequest {
                Button {
                    presentFileBrowser(fileReq)
                } label: {
                    Label("Browse Files…", systemImage: "folder")
                }
            }

            if let artifactsReq = caps.artifactsRequest {
                Button {
                    presentDiffViewer(artifactsReq)
                } label: {
                    Label(
                        caps.artifactsCount > 0 ? "View Artifacts (\(caps.artifactsCount))…" : "View Artifacts…",
                        systemImage: "doc.richtext"
                    )
                }
            }

            if let browser = caps.sharedBrowser {
                Button {
                    let req = browser.openRequest(
                        hostID: resolvedToolbarHostID,
                        hostLabel: resolvedToolbarHostBadge?.label
                    )
                    presentSharedBrowser(req)
                } label: {
                    Label(
                        browser.isRunning ? "Open Shared Browser (Running)" : "Open Shared Browser",
                        systemImage: "globe"
                    )
                }
            }

            if let parentChatID = caps.parentChatID {
                Button {
                    let parentTarget = FastPathTargetSelection.plannerChat(
                        chatID: parentChatID,
                        hostID: fastPathRouter.selectedTarget?.hostID,
                        title: "Parent Chat",
                        workspaceName: nativeChatStore.plannerMetadata?.workspaceName
                    )
                    openPermanentTab(parentTarget)
                } label: {
                    Label("Open Parent Chat", systemImage: "arrow.uturn.up")
                }
            }

            if hasModeSubmenu {
                let currentID = nativeChatStore.effectiveModeID
                let isDisconnected = nativeChatStore.connectionBadgeState != .connected
                Menu {
                    ForEach(nativeChatStore.availableModes) { mode in
                        Button {
                            Task { @MainActor in
                                await nativeChatStore.setAgentMode(mode.id, profile: profile)
                            }
                        } label: {
                            if mode.id == currentID {
                                Label(mode.name, systemImage: "checkmark")
                            } else {
                                Text(mode.name)
                            }
                        }
                        .disabled(isDisconnected)
                    }
                } label: {
                    Label("Agent Mode", systemImage: "slider.horizontal.3")
                }
            }

            if hasChatExportItems {
                Button {
                    copyActiveConversationAsMarkdown()
                } label: {
                    Label("Copy Conversation as Markdown", systemImage: "doc.on.doc")
                }
                Button {
                    exportActiveConversationAsMarkdown()
                } label: {
                    Label("Export Conversation as Markdown…", systemImage: "square.and.arrow.up")
                }
            }

            if surface == .terminal {
                moreTerminalActions
            } else if surface == .notes {
                moreNotesActions(for: profile)
            } else if surface == .docWorkspace {
                if let refresh = bridgeController.docWorkspaceRefreshHandler {
                    Button {
                        refresh()
                    } label: {
                        Label("Refresh Documents", systemImage: "arrow.clockwise")
                    }
                }
            } else if surface == .fullWeb {
                Button {
                    bridgeController.reloadWebView()
                } label: {
                    Label("Reload Page", systemImage: "arrow.clockwise")
                }
            }

            if hasViewSpecificItems {
                Divider()
            }

            if caps.canOpenFullWeb {
                Button {
                    let route = currentFullWebRoute(for: profile)
                    let reason: WebViewHandoffReason = {
                        switch surface {
                        case .terminal: return .terminal
                        case .notes: return .notes
                        default: return .fullWebView
                        }
                    }()
                    handoffToWebView(hashRoute: route, reason: reason, profile: profile)
                } label: {
                    Label(
                        surface == .terminal ? "Open in Web Terminal" : "Open in Full Web",
                        systemImage: "safari"
                    )
                }
            } else if caps.canReturnToNativeHome {
                Button {
                    fastPathRouter.returnToNativeHome()
                } label: {
                    Label("Return to Native Home", systemImage: "sidebar.left")
                }
            }

            if let targetRoute = currentNewWindowHashRoute {
                Button {
                    openRouteInNewWindow(targetRoute, profile: profile)
                } label: {
                    Label("Open in New Window", systemImage: "rectangle.badge.plus")
                }
            }

            Button {
                presentRouteHandoffQR(for: profile)
            } label: {
                Label("Share View as QR…", systemImage: "qrcode")
            }

            Button {
                appState.keepAwakeManager.setUserToggle(!appState.keepAwakeManager.isUserToggleEnabled)
            } label: {
                Label(
                    appState.keepAwakeManager.isAssertionActive ? "Keep Display Awake (On)" : "Keep Display Awake",
                    systemImage: appState.keepAwakeManager.isAssertionActive ? "checkmark" : "sun.max"
                )
            }
            .disabled(!appState.keepAwakeManager.canEnable)

            Button {
                guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appState.isLocked) else { return }
                worktreeManagerInitialHostID = resolvedToolbarHostID
                showWorktreeManager = true
            } label: {
                Label("Git Worktrees…", systemImage: "arrow.triangle.branch")
            }

            if caps.canStopSession {
                Divider()
                Button(role: .destructive) {
                    requestStopActiveSession()
                } label: {
                    Label(caps.stopSessionLabel, systemImage: "stop.circle")
                }
                .disabled(nativeChatStore.isStoppingSession || nativeTerminalStore.isStopping)
            }
        } label: {
            Label("More", systemImage: "ellipsis")
        }
        .menuIndicator(.hidden)
        .help("More actions for this view")
        .accessibilityLabel("More")
        .accessibilityIdentifier("macShell.moreMenu")
    }

    @ViewBuilder
    private var moreTerminalActions: some View {
        Button {
            appState.setTerminalOptionAsMeta(!appState.terminalOptionAsMeta)
        } label: {
            Label(
                "Option (⌥) as Meta",
                systemImage: appState.terminalOptionAsMeta ? "checkmark" : "option"
            )
        }

        Menu {
            Button("Zoom In (⌘+)") {
                bridgeController.terminalZoomInHandler?()
            }
            .disabled(bridgeController.terminalFontSizePt >= MacTerminalFontZoom.maxFontSizePt)

            Button("Zoom Out (⌘-)") {
                bridgeController.terminalZoomOutHandler?()
            }
            .disabled(bridgeController.terminalFontSizePt <= MacTerminalFontZoom.minFontSizePt)

            Button("Reset Zoom (⌘0)") {
                bridgeController.terminalZoomResetHandler?()
            }
            .disabled(bridgeController.terminalFontSizePt == MacTerminalFontZoom.defaultFontSizePt)
        } label: {
            Label(
                "Text Size (\(nativeTerminalStore.cols)×\(nativeTerminalStore.rows) · \(bridgeController.terminalFontSizePt)pt)",
                systemImage: "textformat.size"
            )
        }

        Button {
            bridgeController.terminalShowLinksHandler?()
        } label: {
            Label("Detected Links & Commits…", systemImage: "link")
        }

        if appState.summaryManager.shouldShowAction(isLocked: appState.isLocked) {
            Button {
                bridgeController.terminalSummarizeHandler?()
            } label: {
                Label("Summarize Terminal Log…", systemImage: "sparkles")
            }
        }
    }

    @ViewBuilder
    private func moreNotesActions(for profile: ServerProfile) -> some View {
        if case .notesVault(let vaultID, let hostID, let vaultName, _) = fastPathRouter.selectedTarget {
            let effectiveVaultName = notesBrowserStore.activeVault?.name ?? vaultName
            let inkRoute = MacNotesPolicy.resolveInkBreakoutHashRoute(vaultID: vaultID, hostID: hostID)

            Button {
                bridgeController.notesToggleSidebarHandler?()
            } label: {
                Label(
                    bridgeController.notesShowsSidebar ? "Hide Vault Sidebar" : "Show Vault Sidebar",
                    systemImage: "sidebar.left"
                )
            }

            if bridgeController.notesCanNavigateBack {
                Button {
                    bridgeController.notesNavigateBackHandler?()
                } label: {
                    Label("Back to Previous Note", systemImage: "chevron.left")
                }
            }

            if bridgeController.notesCanQuickEdit {
                Button {
                    bridgeController.notesQuickEditHandler?()
                } label: {
                    Label("Quick Edit", systemImage: "square.and.pencil")
                }
            }

            if notesBrowserStore.activeDocument != nil {
                Button {
                    bridgeController.notesToggleAnnotationsHandler?()
                } label: {
                    let count = bridgeController.notesAnnotationCount
                    Label(
                        count > 0 ? "Annotations (\(count))" : "Annotations",
                        systemImage: bridgeController.notesShowsAnnotations ? "checkmark" : "highlighter"
                    )
                }
            }

            Button {
                if notesBrowserStore.activeDocument?.isOfflineFallback == false,
                   let reload = bridgeController.notesReloadNoteHandler {
                    reload()
                } else {
                    bridgeController.notesRefreshVaultHandler?()
                }
            } label: {
                Label("Refresh Vault", systemImage: "arrow.clockwise")
            }

            Divider()

            Button {
                presentFlashcardStudy(MacFlashcardStudyRequest(
                    vaultID: vaultID,
                    vaultName: effectiveVaultName,
                    hostID: hostID,
                    focusPath: notesBrowserStore.activeDocument?.path
                ))
            } label: {
                Label("Flashcard Study…", systemImage: "rectangle.stack")
            }

            Button {
                presentImportTriage(MacImportTriageRequest(
                    vaultID: vaultID,
                    vaultName: effectiveVaultName,
                    hostID: hostID
                ))
            } label: {
                Label("Import Triage…", systemImage: "tray.and.arrow.down")
            }

            Button {
                handoffToWebView(hashRoute: inkRoute, reason: .notes, profile: profile)
            } label: {
                Label("Open Ink Breakout", systemImage: "pencil.and.scribble")
            }

            if bridgeController.notesCanSummarize {
                Button {
                    bridgeController.notesSummarizeNoteHandler?()
                } label: {
                    Label("Summarize Note…", systemImage: "sparkles")
                }
            }
        }
    }

    private func currentFullWebRoute(for profile: ServerProfile) -> String {
        if fastPathRouter.isShowingMissionControl {
            return FastPathRouteBuilder.agentsHash(
                serverKind: profile.kind,
                hostID: missionControlStore.selectedHostFilterID
            )
        }
        if case .notesVault(let vaultID, let hostID, _, _) = fastPathRouter.selectedTarget {
            return MacNotesPolicy.resolveHandoffWebRoute(
                vaultID: vaultID,
                hostID: hostID,
                notePath: notesBrowserStore.activeDocument?.path
            )
        }
        return fastPathRouter.selectedTarget?.fullWebHashRoute
            ?? FastPathRouteBuilder.homeHash(hostID: nativeHomeStore.selectedHostID)
    }

    private var currentNewWindowHashRoute: String? {
        if case .notesVault(let vaultID, let hostID, _, _) = fastPathRouter.selectedTarget {
            return MacNotesPolicy.resolveHandoffWebRoute(
                vaultID: vaultID,
                hostID: hostID,
                notePath: notesBrowserStore.activeDocument?.path
            )
        }
        return fastPathRouter.selectedTarget?.fullWebHashRoute
    }

    private func handleActivateToolbarAudioItem(_ item: MacToolbarAttentionItem, profile: ServerProfile) {
        guard !appState.isLocked else { return }
        switch item.kind {
        case .meetingRecording, .meetingRecordingPaused:
            presentMeetingRecorder(MacMeetingRecorderOpenRequest(hostID: resolvedToolbarHostID))
        case .liveVoiceMic:
            presentVoiceMode(MacVoiceModeOpenPayload(
                mode: voiceModeStore.voiceHUD.voice.mode,
                hostLabel: nativeHomeStore.selectedHostLabel ?? profile.name,
                triggerWebStart: false
            ))
        case .autoApprove, .editsAutoApproved, .desktopControl, .providerNotice:
            break
        }
    }

    private func requestStopActiveSession() {
        guard !appState.isLocked, toolbarCapabilities.canStopSession else { return }
        showingStopSessionConfirmation = true
    }

    private func performConfirmedStopActiveSession() {
        guard !appState.isLocked, let profile = activeProfile else { return }
        switch activeToolbarSurface {
        case .codingSession:
            Task { @MainActor in
                let stopped = await nativeChatStore.stopActiveCodingSession(profile: profile)
                if stopped {
                    showToast(NativeToastPayload(kind: .info, message: "Session stopped"))
                    await nativeHomeStore.refresh(for: profile)
                    await appState.refreshAll()
                }
            }
        case .terminal:
            Task { @MainActor in
                let stopped = await nativeTerminalStore.stopActiveSession()
                if stopped {
                    showToast(NativeToastPayload(kind: .info, message: "Terminal stopped"))
                    await nativeHomeStore.refresh(for: profile)
                    await appState.refreshAll()
                }
            }
        default:
            break
        }
    }

    // MARK: - Native Fast-Path Coordination

    private func configureFastPathCallbacks() {
        nativeHomeStore.onUnauthorized = {
            handleFastPathUnauthorized(for: activeProfile)
        }
        tabStore.configureUnauthorizedHandler {
            handleFastPathUnauthorized(for: activeProfile)
        }
        missionControlStore.onUnauthorized = {
            handleFastPathUnauthorized(for: activeProfile)
        }
        sessionLauncherStore.onUnauthorized = {
            handleFastPathUnauthorized(for: activeProfile)
        }
        usageStore.onUnauthorized = {
            handleFastPathUnauthorized(for: activeProfile)
        }
        noteEditorStore.onUnauthorized = {
            handleFastPathUnauthorized(for: activeProfile)
        }
        studyDeckStore.onUnauthorized = {
            handleFastPathUnauthorized(for: activeProfile)
        }
        importTriageStore.onUnauthorized = {
            handleFastPathUnauthorized(for: activeProfile)
        }
        nativeBrowserStore.onUnauthorized = {
            handleFastPathUnauthorized(for: activeProfile)
        }
        bridgeController.nativeDiffAskAgentHandler = { payload in
            deliverAskAgentToNativeChat(payload)
        }
    }

    private func handleFastPathUnauthorized(for profile: ServerProfile?) {
        let wasAuth = appState.isAuthenticated
        let warmup = fastPathRouter.warmupState
        let shouldReload = MacFastPathPolicy.shouldReloadWebViewOnUnauthorized(
            wasAuthenticated: wasAuth,
            warmupState: warmup,
            isLocked: appState.isLocked
        )
        handleFastPathSignedOut(shouldReloadWeb: shouldReload, profile: profile)
        if let profile {
            appState.handleAuthenticationChanged(false, for: profile)
        }
    }

    private func handleFastPathSignedOut(shouldReloadWeb: Bool, profile: ServerProfile?) {
        pendingTabClosePrompt = nil
        bridgeController.pendingNavigation = nil
        bridgeController.nativeTargetURL = nil
        bridgeController.webWindowTitle = nil
        bridgeController.clearAllSurfaceActions()
        inspectedMissionCardURL = nil
        nativeHomeStore.setAuthenticated(false, serverID: profile?.id ?? activeProfile?.id)
        tabStore.setAuthenticated(false)
        missionControlStore.setAuthenticated(false)
        sessionLauncherStore.setAuthenticated(false)
        usageStore.setAuthenticated(false)
        diffViewerStore.setAuthenticated(false)
        fileBrowserStore.setAuthenticated(false)
        ciLogStore.setAuthenticated(false)
        opsConsoleStore.setAuthenticated(false)
        noteEditorStore.setAuthenticated(false)
        studyDeckStore.setAuthenticated(false)
        importTriageStore.setAuthenticated(false)
        nativeBrowserStore.setAuthenticated(false)
        browserSheetPresentation = nil
        MacAudioCoordinator.shared.setWebVoiceActive(false, for: shellWindowID)
        voiceModeStore.handleLogout()
        if fastPathRouter.isFastPathEnabled {
            fastPathRouter.handleUnauthorizedHandoff()
            if shouldReloadWeb && profile != nil {
                bridgeController.reloadWebView()
            }
        }
        syncFastPathBridgeAndTitle()
        syncTabMenuCapabilities()
    }

    private func handoffToWebView(
        hashRoute: String,
        reason: WebViewHandoffReason,
        profile: ServerProfile
    ) {
        guard !appState.isLocked else { return }
        if fastPathRouter.isFastPathEnabled {
            fastPathRouter.handoffToWebView(reason: reason)
        }
        let normalized = DeepLinkRouter.normalizeHashRoute(hashRoute) ?? hashRoute
        let fallback = DeepLinkRouter.buildURL(baseURLString: profile.urlString, hashOrPath: normalized)
            ?? URL(string: "\(profile.urlString)/\(normalized)")
        bridgeController.navigate(
            payload: NativeNavigateEventPayload(route: normalized, action: nil),
            fallbackURL: fallback,
            expectedProfileID: profile.id
        )
        syncFastPathBridgeAndTitle()
    }

    private func handleIncomingWindowNavigation(
        payload: NativeNavigateEventPayload,
        fallbackURL: URL?,
        expectedProfileID: UUID
    ) {
        guard !appState.isLocked else { return }
        let normalized = DeepLinkRouter.normalizeHashRoute(payload.route) ?? payload.route
        if normalized == "#/inbox" {
            presentAttentionInbox(section: nil)
            return
        }
        if fastPathRouter.isFastPathEnabled && (normalized == "#/agents" || normalized == "#/hub/agents") {
            presentMissionControl()
            return
        }
        if fastPathRouter.isFastPathEnabled && (normalized == "#/" || normalized.isEmpty) {
            fastPathRouter.closeMissionControl()
            fastPathRouter.returnToNativeHome()
            syncFastPathBridgeAndTitle()
            return
        }
        if fastPathRouter.isFastPathEnabled,
           AppLockPolicy.allowsNativeNotesPresentation(isLocked: appState.isLocked),
           let parsedNote = MacNotesPolicy.parseNotesHashRoute(normalized),
           parsedNote.canOpenNatively {
            presentNotes(MacNotesOpenRequest(
                vaultID: parsedNote.vaultID,
                hostID: parsedNote.hostID,
                notePath: parsedNote.notePath,
                openTodayDailyNote: parsedNote.isDailyNoteQuery
            ))
            return
        }
        if fastPathRouter.isFastPathEnabled,
           AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked),
           let parsedBrowser = MacBrowserPolicy.parseBrowserHashRoute(normalized) {
            presentSharedBrowser(
                parsedBrowser.openRequest,
                hostIDOverride: parsedBrowser.hostID
            )
            return
        }
        if fastPathRouter.shouldShowNativeSurface {
            let reason = FastPathRouteBuilder.classifyWebHandoffReason(for: normalized)
            fastPathRouter.handoffToWebView(reason: reason)
        }
        bridgeController.navigate(
            payload: payload,
            fallbackURL: fallbackURL,
            expectedProfileID: expectedProfileID
        )
        syncFastPathBridgeAndTitle()
    }

    private func openRouteInNewWindow(_ hashRoute: String, profile: ServerProfile) {
        guard !appState.isLocked, AppLockPolicy.allows(.windowCreation, isLocked: appState.isLocked) else { return }
        let target = DeepLinkRouter.buildURL(baseURLString: profile.urlString, hashOrPath: hashRoute)
            ?? profile.url
        guard let target else { return }
        let req = WindowLaunchRequest(
            profileID: profile.id,
            urlString: target.absoluteString,
            isBreakout: URLRoutingPolicy.isBreakoutOrMultiWindowURL(target)
        )
        openWindow(id: WindowLaunchRequest.sceneID, value: req)
    }

    private var resolvedOpsHosts: [FleetHostItem] {
        if !nativeHomeStore.hosts.isEmpty {
            return nativeHomeStore.hosts
        }
        return appState.hubHosts.map { row in
            FleetHostItem(
                id: row.id,
                label: row.label,
                enabled: true,
                online: row.online
            )
        }
    }

    private func presentDiffViewer(_ request: DiffViewerOpenRequest) {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else {
            return
        }
        diffViewerRequest = request
    }

    private func presentFileBrowser(_ request: FileBrowserOpenRequest) {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsFileBrowserPresentation(isLocked: appState.isLocked) else {
            return
        }
        fileBrowserRequest = request
    }

    private func presentCiLogViewer(_ request: CiLogViewerRequest) {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsCiLogViewerPresentation(isLocked: appState.isLocked) else {
            return
        }
        ciLogViewerRequest = request
    }

    private func presentOpsConsole(_ request: MacOpsConsoleRequest) {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsOpsConsolePresentation(isLocked: appState.isLocked) else {
            return
        }
        opsConsoleRequest = request
    }

    private func presentNotes(_ request: MacNotesOpenRequest) {
        guard !appState.isLocked,
              let profile = activeProfile,
              AppLockPolicy.allowsNativeNotesPresentation(isLocked: appState.isLocked) else {
            return
        }
        let offlineEnabled = appState.offlineNotesCache.isEnabled
        let cachedNotes = offlineEnabled
            ? appState.offlineNotesCache.notes(forServerID: profile.id.uuidString)
            : []
        let hints = appState.hintsStore.load(forProfileID: profile.id)
        let currentHostID = isShowingNativeFastPath
            ? nativeHomeStore.selectedHostID
            : MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID

        let resolvedVaultID: String
        let resolvedHostID: String?
        let resolvedVaultName: String
        if let explicitVaultID = request.vaultID {
            resolvedVaultID = explicitVaultID
            resolvedHostID = request.hostID
            resolvedVaultName = request.vaultName
                ?? nativeHomeStore.vaults.first(where: { $0.vaultID == explicitVaultID && $0.hostID == request.hostID })?.name
                ?? cachedNotes.first(where: { $0.vaultId == explicitVaultID && $0.hostId == request.hostID })?.vaultName
                ?? explicitVaultID
        } else if request.openTodayDailyNote,
                  let activeVault = tabStore.resolveNotesStore(
                      for: tabStore.activeTarget ?? fastPathRouter.selectedTarget,
                      useTabPool: fastPathRouter.isFastPathEnabled
                  ).activeVault,
                  request.hostID == nil || activeVault.hostID == request.hostID {
            resolvedVaultID = activeVault.vaultID
            resolvedHostID = activeVault.hostID
            resolvedVaultName = activeVault.name
        } else if let fallback = MacNotesPolicy.resolveDefaultVault(
            onlineVaults: nativeHomeStore.vaults,
            offlineNotes: cachedNotes,
            isOfflineCacheEnabled: offlineEnabled,
            hints: hints,
            selectedHostID: currentHostID,
            isHub: profile.kind == .hub,
            isLocked: appState.isLocked
        ) {
            resolvedVaultID = fallback.vaultID
            resolvedHostID = fallback.hostID
            resolvedVaultName = fallback.name
        } else {
            showToast(NativeToastPayload(kind: .info, message: "No Notes vault available yet. Refresh or open Full Web."))
            return
        }

        if fastPathRouter.isFastPathEnabled {
            if profile.kind == .hub, let resolvedHostID, resolvedHostID != nativeHomeStore.selectedHostID {
                Task { @MainActor in
                    await nativeHomeStore.selectHost(resolvedHostID, profile: profile)
                }
            }
            let vaultTarget = FastPathTargetSelection.notesVault(
                vaultID: resolvedVaultID,
                hostID: resolvedHostID,
                name: resolvedVaultName,
                initialNotePath: request.openTodayDailyNote ? nil : request.notePath
            )
            openPermanentTab(vaultTarget)
            let targetStore = tabStore.resolveNotesStore(for: vaultTarget, useTabPool: true)
            if request.openTodayDailyNote {
                targetStore.requestDailyNoteOnAppear(vaultID: resolvedVaultID, hostID: resolvedHostID)
            } else {
                targetStore.bumpOpenNoteRequestNonce()
            }
        } else {
            if request.openTodayDailyNote {
                tabStore.fallbackNotesStore.requestDailyNoteOnAppear(vaultID: resolvedVaultID, hostID: resolvedHostID)
            } else {
                tabStore.fallbackNotesStore.bumpOpenNoteRequestNonce()
            }
            notesBrowserSheetRequest = MacNotesOpenRequest(
                vaultID: resolvedVaultID,
                hostID: resolvedHostID,
                vaultName: resolvedVaultName,
                notePath: request.openTodayDailyNote ? nil : request.notePath,
                openTodayDailyNote: request.openTodayDailyNote
            )
        }
    }

    private func handleAskVaultAI(
        vaultID: String,
        promptText: String,
        hostID: String?,
        profile: ServerProfile
    ) {
        guard !appState.isLocked else { return }
        if fastPathRouter.isFastPathEnabled,
           let planner = MacNotesPolicy.resolveAskVaultAITarget(
               vaultID: vaultID,
               hostID: hostID,
               plannerChats: nativeHomeStore.plannerChats,
               isLocked: appState.isLocked
           ) {
            let target = planner.nativeChatTarget
            tabStore.prefillDraftInMemory(
                promptText,
                profileID: profile.id,
                targetID: target.id
            )
            openPermanentTab(target)
            showToast(NativeToastPayload(kind: .success, message: "Pre-filled Vault AI composer (not sent)"))
        } else {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(promptText, forType: .string)
            presentNewSessionSheet(kind: .pocketAgent, hostID: hostID, prefillCwd: nil)
            showToast(NativeToastPayload(kind: .info, message: "Copied quoted anchor — start a Pocket Agent chat"))
        }
    }

    private func scheduleSheetTransition(
        delayMs: Int = 180,
        _ action: @escaping @MainActor () -> Void
    ) {
        let expectedProfileID = activeProfile?.id
        let expectedWipeSeq = appState.memoryWipeSequence
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(delayMs))
            guard !Task.isCancelled,
                  !appState.isLocked,
                  activeProfile?.id == expectedProfileID,
                  appState.memoryWipeSequence == expectedWipeSeq else {
                return
            }
            action()
        }
    }

    private func syncInspectorTargetURL(for profile: ServerProfile) {
        let showingNative = isShowingNativeFastPath
        if showingNative, let target = fastPathRouter.selectedTarget {
            let nextURL = DeepLinkRouter.buildURL(
                baseURLString: profile.urlString,
                hashOrPath: target.fullWebHashRoute
            )
            if bridgeController.nativeTargetURL != nextURL {
                bridgeController.nativeTargetURL = nextURL
            }
        } else if !showingNative {
            if bridgeController.nativeTargetURL != nil {
                bridgeController.nativeTargetURL = nil
            }
        }
        syncHandoffForKeyWindow()
    }

    private func syncFastPathBridgeAndTitle() {
        bridgeController.loadedProfileID = activeProfile?.id
        appState.updateShellWindow(
            id: shellWindowID,
            profileID: activeProfile?.id,
            isBreakout: isBreakoutWindow
        )
        let showingNative = isShowingNativeFastPath
        if bridgeController.isNativeFastPathActive != showingNative {
            bridgeController.isNativeFastPathActive = showingNative
        }
        if let profile = activeProfile, showingNative {
            let nextURL: URL?
            if fastPathRouter.isShowingMissionControl, inspectorStore.isInspectorOpen, let inspectedMissionCardURL {
                nextURL = inspectedMissionCardURL
            } else if case .notesVault(let vaultID, let hostID, _, _) = fastPathRouter.selectedTarget,
                      let doc = notesBrowserStore.activeDocument,
                      doc.vaultID == vaultID,
                      doc.hostID == hostID {
                nextURL = DeepLinkRouter.buildURL(
                    baseURLString: profile.urlString,
                    hashOrPath: doc.fullWebHashRoute
                )
            } else {
                nextURL = fastPathRouter.selectedTarget.flatMap { target in
                    DeepLinkRouter.buildURL(
                        baseURLString: profile.urlString,
                        hashOrPath: target.fullWebHashRoute
                    )
                }
            }
            if bridgeController.nativeTargetURL != nextURL {
                bridgeController.nativeTargetURL = nextURL
            }
            if let window = bridgeController.attachedWindow {
                let effective = resolvedToolbarTitle
                window.title = effective.title
                window.subtitle = effective.subtitle ?? ""
                window.appearance = nil
                window.backgroundColor = .windowBackgroundColor
            }
        } else if appState.isLocked, let window = bridgeController.attachedWindow {
            window.title = WindowTitleConstants.defaultTitle
            window.subtitle = ""
        } else if !showingNative {
            if bridgeController.nativeTargetURL != nil {
                bridgeController.nativeTargetURL = nil
            }
            if let window = bridgeController.attachedWindow {
                let effective = resolvedToolbarTitle
                window.title = effective.title
                window.subtitle = effective.subtitle ?? ""
            }
        }
        syncHandoffForKeyWindow()
    }

    private func syncHandoffForKeyWindow() {
        guard bridgeController.isKeyWindow else { return }
        guard !appState.isLocked, appState.isAuthenticated, let profile = activeProfile else {
            appState.updateHandoffRoute(profile: nil, currentURL: nil)
            return
        }
        let resolvedURL: URL?
        if isShowingNativeFastPath {
            if let nativeURL = bridgeController.nativeTargetURL {
                resolvedURL = nativeURL
            } else if fastPathRouter.isShowingMissionControl {
                let hash = profile.kind == .hub ? "#/hub/agents" : "#/agents"
                resolvedURL = DeepLinkRouter.buildURL(baseURLString: profile.urlString, hashOrPath: hash)
            } else {
                let hash = FastPathRouteBuilder.homeHash(hostID: nativeHomeStore.selectedHostID)
                resolvedURL = DeepLinkRouter.buildURL(baseURLString: profile.urlString, hashOrPath: hash)
            }
        } else {
            resolvedURL = bridgeController.currentURL ?? profile.url
        }
        appState.updateHandoffRoute(profile: profile, currentURL: resolvedURL)
    }

    private func syncNativeSpotlightItemsIfNeeded() {
        guard isShowingNativeFastPath,
              let profile = activeProfile,
              !nativeHomeStore.projects.isEmpty || !nativeHomeStore.vaults.isEmpty else {
            return
        }
        appState.spotlightManager.syncNativeHomeItems(
            profile: profile,
            projects: nativeHomeStore.projects,
            vaults: nativeHomeStore.vaults,
            isLocked: appState.isLocked
        )
    }

    /// Pre-fills the native chat composer (or inserts a sanitized non-executing bracketed
    /// paste into an active native PTY terminal) strictly in memory. Never auto-sends.
    private func deliverAskAgentToNativeChat(_ payload: DiffViewerAskAgentPayload) -> Bool {
        guard isShowingNativeFastPath, let profile = activeProfile, !appState.isLocked else {
            return false
        }
        if MacOpsPolicy.shouldAcceptAskAgentForTerminal(
            payload: payload,
            activeTarget: fastPathRouter.selectedTarget,
            isLocked: appState.isLocked
        ) {
            return nativeTerminalStore.insertSanitizedPromptReference(payload.promptText)
        }
        switch MacFastPathPolicy.resolveAskAgentTarget(
            payload: payload,
            activeTarget: fastPathRouter.selectedTarget,
            sessions: nativeHomeStore.sessions,
            plannerChats: nativeHomeStore.plannerChats,
            isLocked: appState.isLocked
        ) {
        case .appendToActive:
            nativeChatStore.appendCapturedText(payload.promptText)
            return true
        case .prefillAndSelect(let target):
            tabStore.prefillDraftInMemory(
                payload.promptText,
                profileID: profile.id,
                targetID: target.id
            )
            openPermanentTab(target)
            return true
        case .fallbackCopyOrWeb:
            return false
        }
    }

    /// Delivers a line-level **Ask Agent** reference from `MacNativeDiffViewerView` or
    /// `MacNativeCodeReaderView` strictly as a pre-fill (never auto-sending or executing).
    private func handleAskAgentPrefill(
        _ payload: DiffViewerAskAgentPayload
    ) -> DiffViewerAskAgentDeliveryOutcome {
        guard !appState.isLocked,
              AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else {
            return .unavailable("Unlock PocketAgent before sending a reference.")
        }
        guard activeProfile != nil else {
            return .unavailable("No active server connection. Use Copy instead.")
        }
        if isShowingNativeFastPath {
            if MacOpsPolicy.shouldAcceptAskAgentForTerminal(
                payload: payload,
                activeTarget: fastPathRouter.selectedTarget,
                isLocked: appState.isLocked
            ) {
                if nativeTerminalStore.insertSanitizedPromptReference(payload.promptText) {
                    showToast(NativeToastPayload(kind: .success, message: "Inserted reference (not submitted)"))
                    return .deliveredToNativeComposer
                }
                return .unavailable("Terminal is not connected — reference was not inserted. Use Copy instead.")
            }
            if deliverAskAgentToNativeChat(payload) {
                showToast(NativeToastPayload(kind: .success, message: "Pre-filled composer (not sent)"))
                return .deliveredToNativeComposer
            }
            return .unavailable("Open this session in chat or terminal first, or use Copy instead.")
        }
        if bridgeController.dispatchDiffAskAgent(payload) {
            showToast(NativeToastPayload(kind: .success, message: "Pre-filled composer (not sent)"))
            return .dispatchedToWebView
        }
        return .unavailable("Session composer is unavailable — use Copy instead.")
    }

    // MARK: - M1C Attention Inbox, Mission Control & New Session (PA-419)

    private func resolveDefaultNotesVault(for profile: ServerProfile) -> FleetVaultItem? {
        let offlineEnabled = appState.offlineNotesCache.isEnabled
        let cachedNotes = offlineEnabled
            ? appState.offlineNotesCache.notes(forServerID: profile.id.uuidString)
            : []
        let hints = appState.hintsStore.load(forProfileID: profile.id)
        let currentHostID = isShowingNativeFastPath
            ? nativeHomeStore.selectedHostID
            : MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID
        return MacNotesPolicy.resolveDefaultVault(
            onlineVaults: nativeHomeStore.vaults,
            offlineNotes: cachedNotes,
            isOfflineCacheEnabled: offlineEnabled,
            hints: hints,
            selectedHostID: currentHostID,
            isHub: profile.kind == .hub,
            isLocked: appState.isLocked
        )
    }

    private func presentFlashcardStudy(_ request: MacFlashcardStudyRequest) {
        guard !appState.isLocked,
              let profile = activeProfile,
              AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: appState.isLocked) else {
            return
        }
        if request.vaultID != nil {
            flashcardStudyRequest = request
            return
        }
        if let activeVault = notesBrowserStore.activeVault {
            flashcardStudyRequest = MacFlashcardStudyRequest(
                vaultID: activeVault.vaultID,
                vaultName: activeVault.name,
                hostID: activeVault.hostID,
                focusPath: request.focusPath ?? notesBrowserStore.activeDocument?.path
            )
            return
        }
        if let firstDue = appState.attentionInboxStore.dueReviews.first {
            flashcardStudyRequest = MacNotesPolicy.flashcardRequest(from: firstDue)
            return
        }
        if let fallback = resolveDefaultNotesVault(for: profile) {
            flashcardStudyRequest = MacFlashcardStudyRequest(
                vaultID: fallback.vaultID,
                vaultName: fallback.name,
                hostID: fallback.hostID,
                focusPath: request.focusPath
            )
            return
        }
        flashcardStudyRequest = request
    }

    private func presentOfflineReader() {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsNativeNotesPresentation(isLocked: appState.isLocked) else {
            return
        }
        appState.offlineNotesStore.refresh(for: activeProfile)
        showOfflineReader = true
    }

    private func presentImportTriage(_ request: MacImportTriageRequest) {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsImportTriagePresentation(isLocked: appState.isLocked) else {
            return
        }
        importTriageRequest = request
    }

    private func presentDocWorkspaces(_ request: MacDocWorkspaceOpenRequest?) {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsDocWorkspacesPresentation(isLocked: appState.isLocked) else {
            return
        }
        let hostID = request?.hostID ?? (isShowingNativeFastPath
            ? nativeHomeStore.selectedHostID
            : MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID)
        if fastPathRouter.isFastPathEnabled, let wsID = request?.workspaceID {
            openPermanentTab(.docWorkspace(
                workspaceID: wsID,
                hostID: hostID,
                name: request?.workspaceName ?? wsID
            ))
        } else {
            docWorkspacesSheetRequest = MacDocWorkspaceOpenRequest(
                workspaceID: request?.workspaceID,
                workspaceName: request?.workspaceName,
                hostID: hostID
            )
        }
    }

    private func handlePendingShellPresentation(_ presentation: MacPendingShellPresentation) {
        guard !appState.isLocked else { return }
        switch presentation {
        case .attentionInbox(let section):
            presentAttentionInbox(section: section)
        case .missionControl:
            presentMissionControl()
        case .newSession(let kind):
            let hostID = isShowingNativeFastPath
                ? nativeHomeStore.selectedHostID
                : MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID
            presentNewSessionSheet(kind: kind, hostID: hostID, prefillCwd: nil)
        case .diffViewer(let request):
            presentDiffViewer(request)
        case .fileBrowser(let request):
            presentFileBrowser(request)
        case .ciLogViewer(let request):
            presentCiLogViewer(request)
        case .opsConsole(let request):
            let effectiveHost = request.hostID ?? (isShowingNativeFastPath
                ? nativeHomeStore.selectedHostID
                : MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID)
            presentOpsConsole(MacOpsConsoleRequest(tab: request.tab, hostID: effectiveHost))
        case .notes(let request):
            presentNotes(request)
        case .flashcardStudy(let request):
            presentFlashcardStudy(request)
        case .offlineReader:
            presentOfflineReader()
        case .importTriage(let request):
            presentImportTriage(request)
        case .docWorkspaces(let request):
            presentDocWorkspaces(request)
        case .sharedBrowser(let request, let hostID):
            presentSharedBrowser(request, hostIDOverride: hostID)
        case .voiceMode(let payload):
            presentVoiceMode(payload)
        case .meetingRecorder(let request):
            presentMeetingRecorder(request)
        }
    }

    private func presentVoiceMode(_ payload: MacVoiceModeOpenPayload) {
        guard let profile = activeProfile,
              AppLockPolicy.allowsVoiceModePresentation(isLocked: appState.isLocked) else {
            return
        }
        dismissTransientOverlaysAndClearInspector()
        let hostLabel = payload.hostLabel ?? profile.name
        let opened = voiceModeStore.openVoiceMode(
            mode: payload.mode ?? voiceModeStore.voiceHUD.voice.mode,
            hostLabel: hostLabel
        )
        guard opened else { return }
        voiceModeStore.syncPendingApprovalsCount(appState.attentionInboxStore.approvals.count)
        if !fastPathRouter.shouldMountWebView {
            fastPathRouter.beginDeferredWebViewPrewarm(hasActiveProfile: true)
        }
        if payload.triggerWebStart && !voiceModeStore.voiceHUD.voice.active {
            if let action = voiceModeStore.actionForPrimaryTap() {
                _ = bridgeController.dispatchChromeAction(action)
            }
        }
    }

    private func presentMeetingRecorder(_ request: MacMeetingRecorderOpenRequest) {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: appState.isLocked) else {
            return
        }
        meetingRecorderRequest = request
    }

    private func presentSharedBrowser(
        _ request: NativeBrowserOpenRequest?,
        hostIDOverride: String? = nil
    ) {
        guard let profile = activeProfile else { return }
        let fallbackHostID: String?
        if profile.kind == .hub {
            fallbackHostID = hostIDOverride
                ?? request?.hostID
                ?? (isShowingNativeFastPath
                    ? nativeHomeStore.selectedHostID
                    : MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID)
        } else {
            fallbackHostID = nil
        }

        let decision = MacBrowserPolicy.resolvePresentation(
            request: request,
            fallbackHostID: fallbackHostID,
            isFastPathEnabled: fastPathRouter.isFastPathEnabled,
            isLocked: appState.isLocked
        )
        switch decision {
        case .deniedWhileLocked:
            browserSheetPresentation = nil
            nativeBrowserStore.setLocked(true)
        case .fullWeb(let hashRoute):
            browserSheetPresentation = nil
            nativeBrowserStore.disconnectAndWipe()
            handoffToWebView(hashRoute: hashRoute, reason: .fullWebView, profile: profile)
        case .nativeViewer(let openReq):
            browserSheetPresentation = .viewer(openReq)
        case .nativePicker(let hostID):
            let hostLabel = hostID.flatMap { id in
                nativeHomeStore.hosts.first(where: { $0.id == id })?.label
                    ?? appState.hubHosts.first(where: { $0.id == id })?.label
            }
            browserSheetPresentation = .picker(hostID: hostID, hostLabel: hostLabel)
        }
    }

    private func presentAttentionInbox(section: AttentionInboxSection?) {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsAttentionInboxPresentation(isLocked: appState.isLocked) else {
            return
        }
        attentionInboxInitialSection = section
        showAttentionInbox = true
    }

    private func presentMissionControl() {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsMissionControlPresentation(isLocked: appState.isLocked) else {
            return
        }
        if fastPathRouter.isFastPathEnabled {
            fastPathRouter.openMissionControl()
            syncFastPathBridgeAndTitle()
        } else {
            showMissionControlSheet = true
        }
    }

    private func presentNewSessionSheet(
        kind: NativeSessionLaunchKind,
        hostID: String?,
        prefillCwd: String?
    ) {
        guard !appState.isLocked,
              activeProfile != nil,
              AppLockPolicy.allowsSessionLauncherPresentation(isLocked: appState.isLocked) else {
            return
        }
        newSessionRequest = MacNewSessionSheetRequest(
            initialKind: kind,
            initialHostID: hostID,
            prefillCwd: prefillCwd
        )
    }

    private func openInspectorForMissionCard(
        _ card: MissionControlCard,
        tab: WorkspaceInspectorTab,
        profile: ServerProfile
    ) {
        guard !appState.isLocked else { return }
        if tab == .diff || tab == .artifacts, let baseDiff = card.diffViewerRequest {
            let resolved = DiffViewerOpenRequest(
                sessionId: baseDiff.sessionId,
                hostId: baseDiff.hostId,
                initialPath: baseDiff.initialPath,
                kind: baseDiff.kind,
                initialTab: tab == .artifacts ? .artifacts : .diff,
                transport: baseDiff.transport
            )
            presentDiffViewer(resolved)
            return
        }
        if tab == .code, let fileReq = MacOpsPolicy.resolveFileBrowserRequest(for: card) {
            presentFileBrowser(fileReq)
            return
        }
        let targetURL = DeepLinkRouter.buildURL(
            baseURLString: profile.urlString,
            hashOrPath: card.fullWebHashRoute
        )
        inspectedMissionCardURL = targetURL
        bridgeController.isNativeFastPathActive = isShowingNativeFastPath
        bridgeController.nativeTargetURL = targetURL
        if !fastPathRouter.isShowingMissionControl && !isShowingNativeFastPath {
            let reason: WebViewHandoffReason = card.kind == .terminalSession ? .terminal : .fullWebView
            handoffToWebView(hashRoute: card.fullWebHashRoute, reason: reason, profile: profile)
        }
        inspectorStore.openInspector(tab: tab, isLocked: appState.isLocked)
    }

    private func handleNewSessionCreated(
        _ result: NativeSessionLaunchResult,
        profile: ServerProfile
    ) {
        newSessionRequest = nil
        sessionLauncherStore.clearAll()

        let destination = MacFastPathPolicy.resolveNewSessionDestination(
            result: result,
            isFastPathEnabled: fastPathRouter.isFastPathEnabled,
            useNativeTerminal: fastPathRouter.shouldUseNativeTerminal
        )
        switch destination {
        case .nativeChat(let target, let initialPrompt):
            if let initialPrompt, !initialPrompt.isEmpty {
                tabStore.queueInitialPromptForLaunch(
                    initialPrompt,
                    profileID: profile.id,
                    targetID: target.id
                )
            }
            openPermanentTab(target)
        case .nativeTerminal(let target):
            openPermanentTab(target)
        case .webView(let hashRoute, let reason):
            handoffToWebView(hashRoute: hashRoute, reason: reason, profile: profile)
        }

        Task { @MainActor in
            await nativeHomeStore.refresh(for: profile)
            if fastPathRouter.isShowingMissionControl || showMissionControlSheet {
                await missionControlStore.refresh(for: profile, knownHosts: nativeHomeStore.hosts, silent: true)
            }
            await appState.refreshAll()
        }
    }

    private func handleInboxWebEvent(
        _ payload: AttentionInboxWebEventPayload,
        profile: ServerProfile?
    ) {
        if let profile {
            NotificationCenter.default.post(
                name: .pocketAgentMacAttentionAction,
                object: MacScopedAttentionAction(profileID: profile.id, payload: payload)
            )
            Task { @MainActor in
                await appState.refreshAll()
                if isShowingNativeFastPath {
                    await nativeHomeStore.refresh(for: profile)
                }
                if fastPathRouter.isShowingMissionControl || showMissionControlSheet {
                    await missionControlStore.refresh(for: profile, knownHosts: nativeHomeStore.hosts, silent: true)
                }
            }
        }
    }

    private func dismissTransientOverlaysAndClearInspector() {
        inspectorStore.clearTransientState()
        showingStopSessionConfirmation = false
        pendingTabClosePrompt = nil
        showServerSwitcher = false
        showWorktreeManager = false
        worktreeManagerInitialHostID = nil
        showGlobalSearch = false
        showDiagnostics = false
        showAttentionInbox = false
        attentionInboxInitialSection = nil
        showMissionControlSheet = false
        newSessionRequest = nil
        diffViewerRequest = nil
        fileBrowserRequest = nil
        ciLogViewerRequest = nil
        opsConsoleRequest = nil
        notesBrowserSheetRequest = nil
        flashcardStudyRequest = nil
        showOfflineReader = false
        importTriageRequest = nil
        docWorkspacesSheetRequest = nil
        browserSheetPresentation = nil
        nativeBrowserStore.disconnectAndWipe()
        meetingRecorderRequest = nil
        bridgeController.pendingChromeAction = nil
        inspectedMissionCardURL = nil
        routeHandoffItem = nil
    }

    private func presentRouteHandoffQR(for profile: ServerProfile) {
        guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appState.isLocked) else { return }
        switch RouteHandoffQRBuilder.build(
            fromCurrentURL: bridgeController.effectiveInspectorURL ?? profile.url,
            profile: profile
        ) {
        case .success(let payload):
            let hostID = MacInspectorRouteParser.parse(url: bridgeController.effectiveInspectorURL).hostID
                ?? (isShowingNativeFastPath ? nativeHomeStore.selectedHostID : nil)
            let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: hostID)
            routeHandoffItem = MacRouteHandoffSheetItem(
                payload: payload,
                serverName: profile.name,
                colorBadge: badge
            )
        case .failure(let error):
            showToast(NativeToastPayload(
                kind: .info,
                message: error.errorDescription ?? "Cannot share this route as a QR code."
            ))
        }
    }

    private func showToast(_ toast: NativeToastPayload) {
        toastDismissTask?.cancel()
        withAnimation(.spring(duration: 0.25)) {
            activeToast = toast
        }
        toastDismissTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(1600))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.2)) {
                activeToast = nil
            }
        }
    }

    // MARK: - Session Tabs & Unsaved Note Close Guard (PA-437)

    private var currentUnsavedNoteSnapshot: MacTabUnsavedNoteSnapshot? {
        guard !appState.isLocked,
              noteEditorStore.hasUnsavedChanges,
              let vaultID = noteEditorStore.vaultID else {
            return nil
        }
        return MacTabUnsavedNoteSnapshot(
            vaultID: vaultID,
            hostID: noteEditorStore.hostID,
            summary: noteEditorStore.unsavedDraftSummary ?? "unsaved note",
            canSave: noteEditorStore.canSave,
            hasConflict: noteEditorStore.parkedConflict != nil
        )
    }

    private var protectedDirtyPreviewTabIDs: Set<String> {
        guard let unsaved = currentUnsavedNoteSnapshot else { return [] }
        return Set(
            tabStore.state.tabs
                .filter { $0.isPreview && MacSessionTabClosePlanner.tabMatchesUnsavedNote($0, unsavedNote: unsaved) }
                .map(\.id)
        )
    }

    private func openPreviewTab(_ target: FastPathTargetSelection) {
        guard !appState.isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: appState.isLocked) else {
            return
        }
        _ = tabStore.openPreview(target, protectedPreviewIDs: protectedDirtyPreviewTabIDs)
        fastPathRouter.selectNativeTarget(tabStore.activeTarget)
        syncFastPathBridgeAndTitle()
        syncTabMenuCapabilities()
    }

    private func openPermanentTab(
        _ target: FastPathTargetSelection,
        initialScrollState: MacTabScrollState? = nil
    ) {
        guard !appState.isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: appState.isLocked) else {
            return
        }
        _ = tabStore.openPermanent(target, initialScrollState: initialScrollState)
        fastPathRouter.selectNativeTarget(tabStore.activeTarget)
        syncFastPathBridgeAndTitle()
        syncTabMenuCapabilities()
    }

    private func selectSessionTab(id: String) {
        guard !appState.isLocked else { return }
        _ = tabStore.selectTab(id: id)
        fastPathRouter.selectNativeTarget(tabStore.activeTarget)
        syncFastPathBridgeAndTitle()
        syncTabMenuCapabilities()
    }

    private func pinPreviewSessionTab(id: String) {
        guard !appState.isLocked else { return }
        _ = tabStore.pinPreviewTab(id: id)
        syncTabMenuCapabilities()
    }

    private func handleSessionResumed(
        oldTabID: String,
        newTarget: FastPathTargetSelection,
        pendingPrompt: String,
        pendingAttachmentIDs: [String],
        profile: ServerProfile
    ) {
        guard !appState.isLocked,
              AppLockPolicy.allowsFastPathPresentation(isLocked: appState.isLocked) else {
            return
        }
        _ = tabStore.replaceTabWithResumedSession(
            oldTabID: oldTabID,
            newTarget: newTarget,
            initialPrompt: pendingPrompt,
            initialAttachmentIDs: pendingAttachmentIDs,
            profileID: profile.id,
            profile: profile
        )
        fastPathRouter.selectNativeTarget(tabStore.activeTarget)
        syncFastPathBridgeAndTitle()
        syncTabMenuCapabilities()
        Task { @MainActor in
            await nativeHomeStore.refresh(for: profile)
        }
    }

    private func copyActiveConversationAsMarkdown() {
        guard !appState.isLocked, let target = fastPathRouter.selectedTarget else { return }
        let markdown = NativeChatTranscriptExporter.toMarkdown(
            title: target.displayTitle,
            timeline: nativeChatStore.timeline,
            compactionSummaries: nativeChatStore.compactionDetailsByID,
            commandOutputIDs: nativeChatStore.commandOutputIDs,
            pageDeltaIDs: Set(nativeChatStore.pageDeltasByID.keys)
        )
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        if pb.setString(markdown, forType: .string) {
            showToast(NativeToastPayload(kind: .clipboard, message: "Copied conversation as Markdown"))
        }
    }

    private func exportActiveConversationAsMarkdown() {
        guard !appState.isLocked, let target = fastPathRouter.selectedTarget else { return }
        let markdown = NativeChatTranscriptExporter.toMarkdown(
            title: target.displayTitle,
            timeline: nativeChatStore.timeline,
            compactionSummaries: nativeChatStore.compactionDetailsByID,
            commandOutputIDs: nativeChatStore.commandOutputIDs,
            pageDeltaIDs: Set(nativeChatStore.pageDeltasByID.keys)
        )
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let suggested = FilenameSanitizer.sanitize(
            NativeChatTranscriptExporter.suggestedFilename(title: target.displayTitle)
        )
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggested
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        let saveToURL: @MainActor (URL?) -> Void = { url in
            guard let url, !appState.isLocked else { return }
            do {
                try Data(markdown.utf8).write(to: url, options: [.atomic])
                showToast(NativeToastPayload(kind: .success, message: "Exported \(url.lastPathComponent)"))
            } catch {
                showToast(NativeToastPayload(kind: .info, message: "Export failed: \(error.localizedDescription)"))
            }
        }
        if let window = bridgeController.attachedWindow ?? NSApp.keyWindow {
            panel.beginSheetModal(for: window) { response in
                saveToURL(response == .OK ? panel.url : nil)
            }
        } else {
            panel.begin { response in
                saveToURL(response == .OK ? panel.url : nil)
            }
        }
    }

    private func moveSessionTab(id: String, toIndex destinationIndex: Int) {
        guard !appState.isLocked else { return }
        _ = tabStore.moveTab(id: id, toIndex: destinationIndex)
    }

    private func handleControlTabCycle(_ action: MacSessionTabShortcutAction) -> Bool {
        guard !appState.isLocked,
              isShowingSessionTabSurface,
              tabStore.state.tabs.count >= 2 else {
            return false
        }
        switch action {
        case .nextTab:
            _ = tabStore.selectNextTab()
        case .previousTab:
            _ = tabStore.selectPreviousTab()
        case .newTab, .closeTab:
            return false
        }
        fastPathRouter.selectNativeTarget(tabStore.activeTarget)
        syncFastPathBridgeAndTitle()
        syncTabMenuCapabilities()
        return true
    }

    private func requestCloseSessionTab(id: String) {
        guard !appState.isLocked else { return }
        executeClosePlan(candidateTabIDs: [id])
    }

    private func requestCloseOtherSessionTabs(keeping keepID: String) {
        guard !appState.isLocked else { return }
        let others = tabStore.state.closeableOtherTabIDs(keeping: keepID)
        executeClosePlan(candidateTabIDs: others, keepFocusID: keepID)
    }

    private func executeClosePlan(
        candidateTabIDs: [String],
        keepFocusID: String? = nil
    ) {
        guard !appState.isLocked else { return }
        let plan = MacSessionTabClosePlanner.planClose(
            candidateTabIDs: candidateTabIDs,
            in: tabStore.state,
            unsavedNote: currentUnsavedNoteSnapshot
        )
        switch plan {
        case .closeImmediately(let ids):
            for id in ids {
                _ = tabStore.closeTab(id: id, profileID: activeProfile?.id, clearDraft: true)
            }
            if let keepFocusID, tabStore.state.tab(id: keepFocusID) != nil {
                _ = tabStore.selectTab(id: keepFocusID)
            }
            fastPathRouter.selectNativeTarget(tabStore.activeTarget)
            syncFastPathBridgeAndTitle()
            syncTabMenuCapabilities()

        case .closeCleanThenPrompt(let cleanTabIDs, let dirtyTabID, let remainingAfterDirty, let unsavedNote):
            for id in cleanTabIDs {
                _ = tabStore.closeTab(id: id, profileID: activeProfile?.id, clearDraft: true)
            }
            _ = tabStore.selectTab(id: dirtyTabID)
            fastPathRouter.selectNativeTarget(tabStore.activeTarget)
            syncFastPathBridgeAndTitle()
            syncTabMenuCapabilities()
            pendingTabClosePrompt = MacPendingTabClosePrompt(
                dirtyTabID: dirtyTabID,
                unsavedNote: unsavedNote,
                mode: .closeTabs(remainingAfterDirty: remainingAfterDirty, keepFocusID: keepFocusID)
            )
        }
    }

    private func requestMoveSessionTabToNewWindow(id: String) {
        guard !appState.isLocked,
              AppLockPolicy.allows(.windowCreation, isLocked: appState.isLocked),
              let tab = tabStore.state.tab(id: id) else {
            return
        }
        if let unsaved = currentUnsavedNoteSnapshot,
           MacSessionTabClosePlanner.tabMatchesUnsavedNote(tab, unsavedNote: unsaved) {
            _ = tabStore.selectTab(id: id)
            fastPathRouter.selectNativeTarget(tabStore.activeTarget)
            syncFastPathBridgeAndTitle()
            syncTabMenuCapabilities()
            pendingTabClosePrompt = MacPendingTabClosePrompt(
                dirtyTabID: id,
                unsavedNote: unsaved,
                mode: .moveToNewWindow
            )
            return
        }
        performMoveSessionTabToNewWindow(id: id)
    }

    private func performMoveSessionTabToNewWindow(id: String) {
        guard !appState.isLocked,
              let profile = activeProfile,
              let tab = tabStore.state.tab(id: id) else {
            return
        }
        let draft = tabStore.draftText(forProfileID: profile.id, targetID: tab.id)
        let attachments = tabStore.stagedAttachments(forProfileID: profile.id, targetID: tab.id)
        let uploadedAttachmentIDs = tabStore.pendingUploadedAttachmentIDs(forProfileID: profile.id, targetID: tab.id)
        let launchID = UUID()
        appState.stageMovedTabForNewWindow(
            requestID: launchID,
            payload: MacMovedTabWindowPayload(
                profileID: profile.id,
                target: tab.target,
                draftText: draft,
                stagedAttachments: attachments,
                pendingUploadedAttachmentIDs: uploadedAttachmentIDs,
                scrollState: tabStore.scrollState(for: tab.id)
            )
        )
        let req = WindowLaunchRequest(
            id: launchID,
            profileID: profile.id,
            urlString: profile.urlString,
            isBreakout: false
        )
        openWindow(id: WindowLaunchRequest.sceneID, value: req)
        _ = tabStore.closeTab(id: id, profileID: profile.id, clearDraft: true)
        fastPathRouter.selectNativeTarget(tabStore.activeTarget)
        syncFastPathBridgeAndTitle()
        syncTabMenuCapabilities()
    }

    private func consumeMovedTabLaunchIfNeeded() {
        guard !hasConsumedMovedTabLaunch,
              !appState.isLocked,
              let reqID = launchRequest?.id,
              let profile = activeProfile else {
            return
        }
        hasConsumedMovedTabLaunch = true
        guard let payload = appState.consumeMovedTabForNewWindow(
            requestID: reqID,
            expectedProfileID: profile.id
        ) else {
            return
        }
        if let draft = payload.draftText, !draft.isEmpty {
            tabStore.prefillDraftInMemory(draft, profileID: profile.id, targetID: payload.target.id)
        }
        if !payload.stagedAttachments.isEmpty {
            tabStore.prefillStagedAttachmentsInMemory(
                payload.stagedAttachments,
                profileID: profile.id,
                targetID: payload.target.id
            )
        }
        if !payload.pendingUploadedAttachmentIDs.isEmpty {
            tabStore.prefillUploadedAttachmentIDsInMemory(
                payload.pendingUploadedAttachmentIDs,
                profileID: profile.id,
                targetID: payload.target.id
            )
        }
        openPermanentTab(payload.target, initialScrollState: payload.scrollState)
    }

    private func performSaveAndContinuePendingTabPrompt(_ prompt: MacPendingTabClosePrompt) {
        guard !appState.isLocked, let profile = activeProfile, !isSavingNoteBeforeTabClose else { return }
        isSavingNoteBeforeTabClose = true
        Task { @MainActor in
            defer { isSavingNoteBeforeTabClose = false }
            let outcome = await noteEditorStore.save(profile: profile)
            guard !appState.isLocked else {
                pendingTabClosePrompt = nil
                return
            }
            switch outcome {
            case .saved(let snapshot):
                tabStore.notesStore(for: prompt.dirtyTabID).applyQuickEditorSave(
                    vaultID: snapshot.vaultID,
                    hostID: snapshot.hostID,
                    path: snapshot.path,
                    content: snapshot.content,
                    version: snapshot.version,
                    size: snapshot.size,
                    mtimeMs: snapshot.mtimeMs,
                    profile: profile
                )
                noteEditorStore.exitEditMode()
                pendingTabClosePrompt = nil
                continueAfterResolvedDirtyTab(prompt)
            case .versionConflict:
                pendingTabClosePrompt = nil
                showToast(NativeToastPayload(kind: .info, message: "Save conflict detected — resolve it before closing."))
            case .forbiddenPath(let path):
                pendingTabClosePrompt = nil
                showToast(NativeToastPayload(kind: .info, message: "Cannot save protected path: \(path)"))
            case .unauthorized:
                pendingTabClosePrompt = nil
                handleFastPathUnauthorized(for: profile)
            case .offline(let msg), .failed(let msg):
                pendingTabClosePrompt = nil
                showToast(NativeToastPayload(kind: .info, message: msg))
            }
        }
    }

    private func performDiscardAndContinuePendingTabPrompt(_ prompt: MacPendingTabClosePrompt) {
        pendingTabClosePrompt = nil
        noteEditorStore.exitEditMode()
        continueAfterResolvedDirtyTab(prompt)
    }

    private func continueAfterResolvedDirtyTab(_ prompt: MacPendingTabClosePrompt) {
        switch prompt.mode {
        case .closeTabs(let remainingAfterDirty, let keepFocusID):
            _ = tabStore.closeTab(id: prompt.dirtyTabID, profileID: activeProfile?.id, clearDraft: true)
            if !remainingAfterDirty.isEmpty {
                executeClosePlan(candidateTabIDs: remainingAfterDirty, keepFocusID: keepFocusID)
            } else {
                if let keepFocusID, tabStore.state.tab(id: keepFocusID) != nil {
                    _ = tabStore.selectTab(id: keepFocusID)
                }
                fastPathRouter.selectNativeTarget(tabStore.activeTarget)
                syncFastPathBridgeAndTitle()
                syncTabMenuCapabilities()
            }
        case .moveToNewWindow:
            performMoveSessionTabToNewWindow(id: prompt.dirtyTabID)
        }
    }

    private var resolvedToolbarMenuCapabilities: MacWindowToolbarMenuCapabilities {
        _ = bridgeController.surfaceActionRevision
        let caps = toolbarCapabilities
        let hasNotesVaultTarget: Bool = {
            if case .notesVault = fastPathRouter.selectedTarget { return true }
            return false
        }()
        let hasNotesRefreshHandler = (
            notesBrowserStore.activeDocument?.isOfflineFallback == false
                && bridgeController.notesReloadNoteHandler != nil
        ) || (bridgeController.notesRefreshVaultHandler != nil)
        return MacWindowToolbarMenuCapabilities.build(
            isLocked: appState.isLocked,
            hasActiveProfile: activeProfile != nil,
            hasAttachedSheet: false,
            toolbarCapabilities: caps,
            sessionIsLive: nativeChatStore.sessionIsLive,
            isChatConnected: nativeChatStore.connectionBadgeState == .connected,
            availableAgentModes: nativeChatStore.availableModes,
            currentAgentModeID: nativeChatStore.effectiveModeID,
            hasConversationTimeline: !nativeChatStore.timeline.isEmpty,
            hasNewWindowRoute: currentNewWindowHashRoute != nil,
            terminalFontSizePt: bridgeController.terminalFontSizePt,
            terminalCols: nativeTerminalStore.cols,
            terminalRows: nativeTerminalStore.rows,
            hasTerminalZoomInHandler: bridgeController.terminalZoomInHandler != nil,
            hasTerminalZoomOutHandler: bridgeController.terminalZoomOutHandler != nil,
            hasTerminalZoomResetHandler: bridgeController.terminalZoomResetHandler != nil,
            hasTerminalShowLinksHandler: bridgeController.terminalShowLinksHandler != nil,
            hasTerminalSummarizeHandler: bridgeController.terminalSummarizeHandler != nil,
            canShowSummaryAction: appState.summaryManager.shouldShowAction(isLocked: appState.isLocked),
            hasNotesVaultTarget: hasNotesVaultTarget,
            hasActiveNoteDocument: notesBrowserStore.activeDocument != nil,
            notesShowsSidebar: bridgeController.notesShowsSidebar,
            hasNotesToggleSidebarHandler: bridgeController.notesToggleSidebarHandler != nil,
            notesCanNavigateBack: bridgeController.notesCanNavigateBack,
            hasNotesNavigateBackHandler: bridgeController.notesNavigateBackHandler != nil,
            notesCanQuickEdit: bridgeController.notesCanQuickEdit,
            hasNotesQuickEditHandler: bridgeController.notesQuickEditHandler != nil,
            notesShowsAnnotations: bridgeController.notesShowsAnnotations,
            notesAnnotationCount: bridgeController.notesAnnotationCount,
            hasNotesToggleAnnotationsHandler: bridgeController.notesToggleAnnotationsHandler != nil,
            hasNotesRefreshHandler: hasNotesRefreshHandler,
            notesCanSummarize: bridgeController.notesCanSummarize,
            hasNotesSummarizeHandler: bridgeController.notesSummarizeNoteHandler != nil,
            hasDocWorkspaceRefreshHandler: bridgeController.docWorkspaceRefreshHandler != nil
        )
    }

    private func syncToolbarMenuCapabilities() {
        appState.updateShellWindowToolbarMenuCapabilities(
            id: shellWindowID,
            capabilities: resolvedToolbarMenuCapabilities
        )
    }

    private func handleToolbarMenuActionNotification(_ note: Notification) {
        guard bridgeController.isKeyWindow,
              bridgeController.attachedWindow?.attachedSheet == nil,
              !appState.isLocked,
              let profile = activeProfile,
              let action = note.object as? MacToolbarMenuAction else {
            return
        }
        let caps = toolbarCapabilities
        let surface = caps.surface
        switch action {
        case .openParentChat:
            guard surface == .plannerChat, let parentChatID = caps.parentChatID else { return }
            let parentTarget = FastPathTargetSelection.plannerChat(
                chatID: parentChatID,
                hostID: fastPathRouter.selectedTarget?.hostID,
                title: "Parent Chat",
                workspaceName: nativeChatStore.plannerMetadata?.workspaceName
            )
            openPermanentTab(parentTarget)
        case .selectAgentMode(let modeID):
            guard surface == .codingSession,
                  nativeChatStore.sessionIsLive,
                  nativeChatStore.connectionBadgeState == .connected,
                  nativeChatStore.availableModes.contains(where: { $0.id == modeID }) else {
                return
            }
            Task { @MainActor in
                await nativeChatStore.setAgentMode(modeID, profile: profile)
            }
        case .copyConversationAsMarkdown:
            guard (surface == .codingSession || surface == .plannerChat || surface == .conversation),
                  !nativeChatStore.timeline.isEmpty else {
                return
            }
            copyActiveConversationAsMarkdown()
        case .exportConversationAsMarkdown:
            guard (surface == .codingSession || surface == .plannerChat || surface == .conversation),
                  !nativeChatStore.timeline.isEmpty else {
                return
            }
            exportActiveConversationAsMarkdown()
        case .openCurrentInNewWindow:
            guard let targetRoute = currentNewWindowHashRoute else { return }
            openRouteInNewWindow(targetRoute, profile: profile)
        case .refreshDocuments:
            guard surface == .docWorkspace else { return }
            bridgeController.docWorkspaceRefreshHandler?()
        case .terminalZoomIn:
            guard surface == .terminal,
                  bridgeController.terminalFontSizePt < MacTerminalFontZoom.maxFontSizePt else { return }
            bridgeController.terminalZoomInHandler?()
        case .terminalZoomOut:
            guard surface == .terminal,
                  bridgeController.terminalFontSizePt > MacTerminalFontZoom.minFontSizePt else { return }
            bridgeController.terminalZoomOutHandler?()
        case .terminalZoomReset:
            guard surface == .terminal,
                  bridgeController.terminalFontSizePt != MacTerminalFontZoom.defaultFontSizePt else { return }
            bridgeController.terminalZoomResetHandler?()
        case .terminalShowLinks:
            guard surface == .terminal else { return }
            bridgeController.terminalShowLinksHandler?()
        case .terminalSummarize:
            guard surface == .terminal,
                  appState.summaryManager.shouldShowAction(isLocked: appState.isLocked) else { return }
            bridgeController.terminalSummarizeHandler?()
        case .notesToggleSidebar:
            guard surface == .notes else { return }
            bridgeController.notesToggleSidebarHandler?()
        case .notesNavigateBack:
            guard surface == .notes, bridgeController.notesCanNavigateBack else { return }
            bridgeController.notesNavigateBackHandler?()
        case .notesQuickEdit:
            guard surface == .notes, bridgeController.notesCanQuickEdit else { return }
            bridgeController.notesQuickEditHandler?()
        case .notesToggleAnnotations:
            guard surface == .notes, notesBrowserStore.activeDocument != nil else { return }
            bridgeController.notesToggleAnnotationsHandler?()
        case .notesRefreshVault:
            guard surface == .notes else { return }
            if notesBrowserStore.activeDocument?.isOfflineFallback == false,
               let reload = bridgeController.notesReloadNoteHandler {
                reload()
            } else {
                bridgeController.notesRefreshVaultHandler?()
            }
        case .notesOpenInkBreakout:
            guard surface == .notes,
                  case .notesVault(let vaultID, let hostID, _, _) = fastPathRouter.selectedTarget else {
                return
            }
            let inkRoute = MacNotesPolicy.resolveInkBreakoutHashRoute(vaultID: vaultID, hostID: hostID)
            handoffToWebView(hashRoute: inkRoute, reason: .notes, profile: profile)
        case .notesSummarizeNote:
            guard surface == .notes,
                  bridgeController.notesCanSummarize,
                  appState.summaryManager.shouldShowAction(isLocked: appState.isLocked) else { return }
            bridgeController.notesSummarizeNoteHandler?()
        }
    }

    private func syncTabMenuCapabilities() {
        let activeTabHasUnsavedNote: Bool = {
            guard let activeTab = tabStore.state.activeTab else { return false }
            return MacSessionTabClosePlanner.tabMatchesUnsavedNote(
                activeTab,
                unsavedNote: currentUnsavedNoteSnapshot
            )
        }()
        let hasSheet = bridgeController.attachedWindow?.attachedSheet != nil
        let caps = MacWindowTabMenuCapabilities.build(
            isLocked: appState.isLocked,
            isNativeFastPathActive: isShowingNativeFastPath,
            isShowingMissionControl: fastPathRouter.isShowingMissionControl,
            hasAttachedSheet: hasSheet,
            state: tabStore.state,
            activeTabHasUnsavedNote: activeTabHasUnsavedNote
        )
        appState.updateShellWindowTabCapabilities(id: shellWindowID, capabilities: caps)
        syncToolbarMenuCapabilities()
    }

    private func toastIcon(_ kind: NativeToastKind) -> String {
        switch kind {
        case .clipboard: return "doc.on.clipboard"
        case .success: return "checkmark.circle.fill"
        case .info: return "info.circle"
        }
    }
}

// MARK: - First-Run Onboarding & Server Switcher Sheet

struct MacServerOnboardingView: View {
    @ObservedObject var appState: MacAppState
    @StateObject private var bonjour = MacBonjourBrowser()

    @State private var draftProfileID = UUID()
    @State private var serverURL = ""
    @State private var displayName = ""
    @State private var colorTag: HostColorTag?
    @State private var importedCertificate: MTLSClientIdentityMetadata?
    @State private var didImportCertDuringDraft = false
    @State private var didSave = false
    @State private var isProbing = false
    @State private var probeResult: HealthProbeSuccess?
    @State private var errorMessage: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    Label("Connect PocketAgent", systemImage: "terminal.fill")
                        .font(.title2.weight(.semibold))
                    Text("Enter your PocketAgent Hub or standalone server URL, or pick a nearby server discovered via Bonjour. Session cookies stay in persistent native WebKit storage.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }

                VStack(alignment: .leading, spacing: 8) {
                    TextField("https://hub.example.com or http://100.x.y.z:8787", text: $serverURL)
                        .textFieldStyle(.roundedBorder)
                    TextField("Display name (optional)", text: $displayName)
                        .textFieldStyle(.roundedBorder)
                }

                bonjourSection

                MacHostColorTagPicker(selection: $colorTag)

                MacMTLSCertificateSection(
                    profileID: draftProfileID,
                    serverURLString: serverURL,
                    isLocked: appState.isLocked,
                    importedMetadata: $importedCertificate,
                    onDidImport: {
                        didImportCertDuringDraft = true
                    }
                )

                if let notice = TransportNotice.forURLString(serverURL) {
                    Text("\(notice.title): \(notice.message)")
                        .font(.caption)
                        .foregroundStyle(notice.severity == .warning ? .orange : .secondary)
                }

                if let success = probeResult {
                    Label(
                        "Reachable \(success.kind.displayName) (v\(success.version))",
                        systemImage: "checkmark.circle.fill"
                    )
                    .font(.caption)
                    .foregroundStyle(.green)
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(.red)
                }

                HStack {
                    Button("Test Connection") {
                        Task { @MainActor in await probe() }
                    }
                    .disabled(isProbing || serverURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                    Spacer()

                    Button("Connect") {
                        Task { @MainActor in await saveAndConnect() }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(isProbing || serverURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .padding(28)
            .frame(maxWidth: 500)
            .frame(maxWidth: .infinity)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear {
            if !appState.isLocked {
                bonjour.start()
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                bonjour.stop()
            } else {
                bonjour.start()
            }
        }
        .onDisappear {
            bonjour.stop()
            if !didSave && didImportCertDuringDraft {
                ClientIdentityStore.shared.removeIdentity(forProfileID: draftProfileID)
                didImportCertDuringDraft = false
                importedCertificate = nil
            }
        }
    }

    private var bonjourSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Label("Nearby Servers (Bonjour)", systemImage: "bonjour")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                if bonjour.state == .browsing {
                    ProgressView()
                        .controlSize(.mini)
                }
                Spacer()
            }

            if bonjour.state == .permissionDenied {
                Text("Local network discovery permission denied. Allow PocketAgent in System Settings → Privacy & Security → Local Network, or enter a URL manually.")
                    .font(.caption2)
                    .foregroundStyle(.orange)
            } else if case .failed(let msg) = bonjour.state {
                Text(msg)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            } else if bonjour.servers.isEmpty {
                Text("Searching for \(BonjourDiscoveryConstants.serviceType) on your local network… Selecting a server fills its URL and checks /health without auto-connecting.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            } else {
                VStack(spacing: 4) {
                    ForEach(bonjour.servers) { server in
                        Button {
                            serverURL = server.urlString
                            displayName = server.displayName
                            probeResult = nil
                            errorMessage = nil
                            Task { @MainActor in await probe() }
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: server.role == .hub ? "network" : "server.rack")
                                    .foregroundStyle(Color.accentColor)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(server.displayName)
                                        .font(.caption.weight(.medium))
                                    Text(server.urlString)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                if let ver = server.version {
                                    Text("v\(ver)")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Text("Fill & Test")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(Color.accentColor)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 6))
                    }
                }
            }
        }
    }

    private func probe() async {
        isProbing = true
        errorMessage = nil
        defer { isProbing = false }

        let client = HealthProbeClient()
        switch await client.probe(rawURLString: serverURL) {
        case .success(let ok):
            probeResult = ok
        case .failure(let fail):
            probeResult = nil
            errorMessage = fail.guidance.map { "\(fail.title): \($0)" } ?? "\(fail.title): \(fail.message)"
        }
    }

    private func saveAndConnect() async {
        isProbing = true
        errorMessage = nil
        defer { isProbing = false }

        let client = HealthProbeClient()
        let probedKind: ServerKind
        let probedVersion: String?
        switch await client.probe(rawURLString: serverURL) {
        case .success(let ok):
            probedKind = ok.kind
            probedVersion = ok.version
        case .failure(let fail):
            if fail.kind == .invalidURL || fail.kind == .atsBlocked {
                errorMessage = fail.guidance ?? fail.message
                return
            }
            probedKind = .unknown
            probedVersion = nil
        }

        do {
            let added = try appState.serverStore.add(
                id: draftProfileID,
                name: displayName,
                urlString: serverURL,
                kind: probedKind,
                lastVersion: probedVersion,
                colorTag: colorTag,
                select: true
            )
            // Ensure any imported draft mTLS cert still matches the final saved origin.
            ClientIdentityStore.shared.handleServerOriginChanged(
                profileID: added.id,
                oldOrigin: nil,
                newOrigin: added.origin
            )
            didSave = true
            await appState.refreshAll()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct MacServerSwitcherSheet: View {
    @ObservedObject var appState: MacAppState
    @Binding var isPresented: Bool

    @State private var newURL = ""
    @State private var newName = ""
    @State private var newColorTag: HostColorTag?
    @State private var addError: String?
    @State private var editingProfile: ServerProfile?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("PocketAgent Servers")
                    .font(.headline)
                Spacer()
                Button("Done") { isPresented = false }
                    .keyboardShortcut(.escape, modifiers: [])
            }

            List {
                ForEach(appState.serverStore.profiles) { profile in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(profile.name)
                                    .font(.body.weight(.medium))
                                if let tag = profile.colorTag {
                                    MacHostColorBadgePill(tag: tag, label: tag.displayName, compact: true)
                                }
                                if ClientIdentityStore.shared.metadata(forProfileID: profile.id) != nil {
                                    Image(systemName: "key.fill")
                                        .font(.caption2)
                                        .foregroundStyle(.green)
                                        .help("mTLS client certificate configured")
                                }
                            }
                            Text(profile.urlString)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button("Edit…") {
                            editingProfile = profile
                        }
                        .controlSize(.small)
                        if profile.id == appState.serverStore.activeProfileID {
                            Image(systemName: "checkmark.circle.fill")
                                .foregroundStyle(Color.accentColor)
                        } else {
                            Button("Select") {
                                appState.selectServer(id: profile.id)
                                isPresented = false
                            }
                            .controlSize(.small)
                        }
                        Button(role: .destructive) {
                            appState.deleteServer(id: profile.id)
                        } label: {
                            Image(systemName: "trash")
                        }
                        .buttonStyle(.borderless)
                    }
                }
            }
            .frame(height: 190)

            Divider()

            VStack(alignment: .leading, spacing: 8) {
                Text("Add Server")
                    .font(.subheadline.weight(.medium))
                HStack(spacing: 8) {
                    TextField("https://hub.example.com", text: $newURL)
                        .textFieldStyle(.roundedBorder)
                    TextField("Name", text: $newName)
                        .textFieldStyle(.roundedBorder)
                        .frame(width: 140)
                    Button("Add") {
                        addError = nil
                        do {
                            _ = try appState.serverStore.add(
                                name: newName,
                                urlString: newURL,
                                colorTag: newColorTag,
                                select: true
                            )
                            newURL = ""
                            newName = ""
                            newColorTag = nil
                            isPresented = false
                            Task { @MainActor in
                                await appState.refreshAll()
                            }
                        } catch {
                            addError = error.localizedDescription
                        }
                    }
                    .disabled(newURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                MacHostColorTagPicker(selection: $newColorTag, title: "Color Tag (optional)")
                if let addError {
                    Text(addError)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }

            Divider()

            HStack {
                Text("PocketAgent macOS v\(AppMetadata.displayVersion) · Bundle com.shifamily.pocketagent.macos")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("switcher.appVersionFooter")
                Spacer()
            }
        }
        .padding(18)
        .frame(width: 520)
        .sheet(item: $editingProfile) { profile in
            MacServerEditSheet(appState: appState, profile: profile) {
                editingProfile = nil
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                editingProfile = nil
                isPresented = false
            }
        }
    }
}

// MARK: - Resizable Docked Inspector Divider & Drag Shield (PA-438)

/// Quiet, HIG-aligned resizable divider between the primary workspace pane and the
/// docked macOS Workspace Inspector (PA-438).
///
/// Measures drags in the stationary outer split container's named coordinate space so
/// moving the divider never collapses or oscillates `DragGesture.translation`.
private struct MacInspectorResizeDivider: View {
    static let hitTargetWidth: CGFloat = 9

    let coordinateSpaceName: String
    let inspectorWidth: Double
    @Binding var isDragging: Bool
    let onDragChanged: (Double) -> Void
    let onDragEnded: (Double) -> Void
    let onResetDefault: () -> Void
    let onStepAdjust: (WorkspaceSplitLayoutCalculator.InspectorWidthAdjustmentDirection) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var isHovered = false
    @State private var isPushedResizeCursor = false

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var isActive: Bool {
        isHovered || isDragging
    }

    private var separatorColor: Color {
        if isDragging {
            return Color.accentColor.opacity(isIncreaseContrast ? 0.90 : 0.65)
        }
        if isHovered {
            return Color(nsColor: .separatorColor).opacity(isIncreaseContrast ? 1.0 : 0.85)
        }
        return Color(nsColor: .separatorColor).opacity(isIncreaseContrast ? 0.95 : 0.60)
    }

    private var gripColor: Color {
        if isDragging {
            return Color.accentColor.opacity(isIncreaseContrast ? 0.95 : 0.85)
        }
        if isHovered {
            return Color(nsColor: .secondaryLabelColor).opacity(isIncreaseContrast ? 0.95 : 0.72)
        }
        return Color(nsColor: .tertiaryLabelColor).opacity(
            isIncreaseContrast ? 0.85 : (colorScheme == .dark ? 0.65 : 0.55)
        )
    }

    private var gripWidth: CGFloat {
        isActive ? 3.5 : 3.0
    }

    private var gripHeight: CGFloat {
        isActive ? 32 : 24
    }

    var body: some View {
        ZStack {
            Rectangle()
                .fill(separatorColor)
                .frame(width: isIncreaseContrast ? 1.25 : 1.0)

            Capsule(style: .continuous)
                .fill(gripColor)
                .frame(width: gripWidth, height: gripHeight)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(Rectangle())
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.12), value: isActive)
        .onHover { hovering in
            isHovered = hovering
            syncResizeCursor(active: hovering || isDragging)
        }
        .onChange(of: isDragging) { _, dragging in
            syncResizeCursor(active: isHovered || dragging)
        }
        .onDisappear {
            isHovered = false
            if isDragging {
                isDragging = false
            }
            syncResizeCursor(active: false)
        }
        .gesture(
            DragGesture(minimumDistance: 2, coordinateSpace: .named(coordinateSpaceName))
                .onChanged { value in
                    if !isDragging {
                        isDragging = true
                    }
                    onDragChanged(Double(value.translation.width))
                }
                .onEnded { value in
                    isDragging = false
                    onDragEnded(Double(value.translation.width))
                }
        )
        .simultaneousGesture(
            TapGesture(count: 2)
                .onEnded {
                    isDragging = false
                    if reduceMotion {
                        onResetDefault()
                    } else {
                        withAnimation(.easeOut(duration: 0.16)) {
                            onResetDefault()
                        }
                    }
                }
        )
        .help("Drag to resize inspector · Double-click to reset width")
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Inspector width")
        .accessibilityValue("\(Int(inspectorWidth.rounded())) points")
        .accessibilityHint("Adjust to resize the inspector, or double-click to reset to default width")
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment:
                onStepAdjust(.widenInspector)
            case .decrement:
                onStepAdjust(.narrowInspector)
            @unknown default:
                break
            }
        }
        .accessibilityIdentifier("macShell.inspectorResizeDivider")
    }

    private func syncResizeCursor(active: Bool) {
        if active && !isPushedResizeCursor {
            NSCursor.resizeLeftRight.push()
            isPushedResizeCursor = true
        } else if !active && isPushedResizeCursor {
            NSCursor.pop()
            isPushedResizeCursor = false
        }
    }
}

/// Full-bounds transparent AppKit overlay mounted strictly while dragging the
/// inspector divider (PA-438). Covers `WKWebView` and AppKit text/terminal views so
/// their cursor rects and tracking areas cannot interrupt dragging or reset the cursor.
private struct MacDividerDragShieldView: NSViewRepresentable {
    let onCancelStaleDrag: @MainActor () -> Void

    func makeNSView(context: Context) -> ShieldNSView {
        let view = ShieldNSView()
        view.onCancelStaleDrag = onCancelStaleDrag
        return view
    }

    func updateNSView(_ nsView: ShieldNSView, context: Context) {
        nsView.onCancelStaleDrag = onCancelStaleDrag
        nsView.window?.invalidateCursorRects(for: nsView)
    }

    @MainActor
    final class ShieldNSView: NSView {
        var onCancelStaleDrag: (@MainActor () -> Void)?

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true
            layer?.backgroundColor = NSColor.clear.cgColor
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        override func resetCursorRects() {
            super.resetCursorRects()
            addCursorRect(bounds, cursor: .resizeLeftRight)
        }

        override func cursorUpdate(with event: NSEvent) {
            NSCursor.resizeLeftRight.set()
        }

        override func mouseDown(with event: NSEvent) {
            onCancelStaleDrag?()
            super.mouseDown(with: event)
        }

        override func mouseUp(with event: NSEvent) {
            onCancelStaleDrag?()
            super.mouseUp(with: event)
        }
    }
}
#endif
