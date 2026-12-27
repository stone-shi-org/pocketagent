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
private enum MacBridgeScriptLoader {
    static func makeUserScript(allowedOrigin: Origin, serverId: String?) -> WKUserScript? {
        guard let url = Bundle.main.url(forResource: "BridgeScript", withExtension: "js"),
              let source = try? String(contentsOf: url, encoding: .utf8) else {
            return nil
        }
        let version = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "0.1.0"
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
    public var loadedProfileID: UUID?
    public weak var attachedWindow: NSWindow?
    @Published public var currentURL: URL?
    var navigateHandler: (@MainActor (NativeNavigateEventPayload, URL?, UUID) -> Void)?
    var dispatchDiffAskAgentHandler: (@MainActor (DiffViewerAskAgentPayload) -> Bool)?

    public init() {}

    public var isKeyWindow: Bool {
        attachedWindow?.isKeyWindow == true
    }

    public func navigate(payload: NativeNavigateEventPayload, fallbackURL: URL?, expectedProfileID: UUID) {
        navigateHandler?(payload, fallbackURL, expectedProfileID)
    }

    @discardableResult
    public func dispatchDiffAskAgent(_ payload: DiffViewerAskAgentPayload) -> Bool {
        dispatchDiffAskAgentHandler?(payload) ?? false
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

    func makeCoordinator() -> Coordinator {
        Coordinator(
            windowID: windowID,
            bridgeController: bridgeController,
            isBreakout: isBreakout,
            appState: appState,
            onNavigate: onNavigate,
            onShowServerSwitcher: onShowServerSwitcher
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
            onShowServerSwitcher: onShowServerSwitcher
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

        private weak var attachedWindow: NSWindow?
        nonisolated(unsafe) private var observers: [NSObjectProtocol] = []

        init(
            windowID: UUID,
            bridgeController: MacShellWindowBridgeController,
            isBreakout: Bool,
            appState: MacAppState,
            onNavigate: @escaping @MainActor (NativeNavigateEventPayload, URL?, UUID) -> Void,
            onShowServerSwitcher: @escaping @MainActor () -> Void
        ) {
            self.windowID = windowID
            self.bridgeController = bridgeController
            self.isBreakout = isBreakout
            self.appState = appState
            self.onNavigate = onNavigate
            self.onShowServerSwitcher = onShowServerSwitcher
        }

        deinit {
            for token in observers {
                NotificationCenter.default.removeObserver(token)
            }
        }

        func update(
            isBreakout: Bool,
            onNavigate: @escaping @MainActor (NativeNavigateEventPayload, URL?, UUID) -> Void,
            onShowServerSwitcher: @escaping @MainActor () -> Void
        ) {
            self.isBreakout = isBreakout
            self.onNavigate = onNavigate
            self.onShowServerSwitcher = onShowServerSwitcher
            let profileID = bridgeController.loadedProfileID
            if let window = attachedWindow {
                appState.registerShellWindow(
                    id: windowID,
                    window: window,
                    profileID: profileID,
                    isBreakout: isBreakout,
                    onNavigate: onNavigate,
                    onShowServerSwitcher: onShowServerSwitcher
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
            appState.registerShellWindow(
                id: windowID,
                window: window,
                profileID: profileID,
                isBreakout: isBreakout,
                onNavigate: onNavigate,
                onShowServerSwitcher: onShowServerSwitcher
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
                forName: NSWindow.willCloseNotification,
                object: window,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.detach()
                }
            })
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
        }
    }
}

/// Chromeless `WKWebView` wrapper sharing `WKWebsiteDataStore.default()` cookies
/// across all macOS windows and enforcing `OriginGuard` on every JS<->Swift message.
struct MacWebViewRepresentable: NSViewRepresentable {
    let shellWindowID: UUID
    let isBreakout: Bool
    let profile: ServerProfile
    let initialURL: URL
    let appState: MacAppState
    let bridgeController: MacShellWindowBridgeController
    let onOpenNewWindow: (URL) -> Void
    let onShowServerSwitcher: () -> Void
    let onToast: (NativeToastPayload) -> Void
    let onLoadError: (String?) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(
            shellWindowID: shellWindowID,
            isBreakout: isBreakout,
            profile: profile,
            appState: appState,
            bridgeController: bridgeController,
            onOpenNewWindow: onOpenNewWindow,
            onShowServerSwitcher: onShowServerSwitcher,
            onToast: onToast,
            onLoadError: onLoadError
        )
    }

    func makeNSView(context: Context) -> WKWebView {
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

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsMagnification = false
        context.coordinator.attach(webView: webView, profile: profile)
        webView.load(URLRequest(url: initialURL))
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        context.coordinator.updateCallbacks(
            onOpenNewWindow: onOpenNewWindow,
            onShowServerSwitcher: onShowServerSwitcher,
            onToast: onToast,
            onLoadError: onLoadError
        )
        if context.coordinator.profile.id != profile.id || context.coordinator.profile.urlString != profile.urlString {
            context.coordinator.reconfigure(webView: webView, profile: profile, targetURL: initialURL)
        }
    }

    static func dismantleNSView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.detachBridgeController()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: BridgeMessageDecoder.handlerName)
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        let shellWindowID: UUID
        let isBreakout: Bool
        var profile: ServerProfile
        let appState: MacAppState
        let bridgeController: MacShellWindowBridgeController
        var onOpenNewWindow: (URL) -> Void
        var onShowServerSwitcher: () -> Void
        var onToast: (NativeToastPayload) -> Void
        var onLoadError: (String?) -> Void

        private weak var webView: WKWebView?
        private var urlObservation: NSKeyValueObservation?
        private var originGuard: OriginGuard?
        private let downloadHandler = MacDownloadHandler()
        nonisolated(unsafe) private var observers: [NSObjectProtocol] = []

        init(
            shellWindowID: UUID,
            isBreakout: Bool,
            profile: ServerProfile,
            appState: MacAppState,
            bridgeController: MacShellWindowBridgeController,
            onOpenNewWindow: @escaping (URL) -> Void,
            onShowServerSwitcher: @escaping () -> Void,
            onToast: @escaping (NativeToastPayload) -> Void,
            onLoadError: @escaping (String?) -> Void
        ) {
            self.shellWindowID = shellWindowID
            self.isBreakout = isBreakout
            self.profile = profile
            self.appState = appState
            self.bridgeController = bridgeController
            self.originGuard = OriginGuard(allowedURLString: profile.urlString)
            self.onOpenNewWindow = onOpenNewWindow
            self.onShowServerSwitcher = onShowServerSwitcher
            self.onToast = onToast
            self.onLoadError = onLoadError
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
                guard let self, let webView = self.webView, let originGuard = self.originGuard,
                      originGuard.isAllowed(url: webView.url, isMainFrame: true) else {
                    return false
                }
                self.dispatchEvent(name: "pocketagent:native-diff-ask-agent", payload: payload)
                return true
            }
        }

        func detachBridgeController() {
            urlObservation?.invalidate()
            urlObservation = nil
            bridgeController.navigateHandler = nil
            bridgeController.dispatchDiffAskAgentHandler = nil
            bridgeController.loadedProfileID = nil
            bridgeController.currentURL = nil
            appState.updateShellWindow(id: shellWindowID, profileID: nil, isBreakout: isBreakout)
        }

        /// Routes strictly inside this window only when its active profile matches
        /// `expectedProfileID`, preventing another server's route or IDs from ever
        /// landing in the wrong server's window.
        func navigate(payload: NativeNavigateEventPayload, fallbackURL: URL?, expectedProfileID: UUID) {
            guard profile.id == expectedProfileID, let webView, let originGuard else {
                return
            }
            if originGuard.isAllowed(url: webView.url, isMainFrame: true) {
                dispatchEvent(name: "pocketagent:navigate", payload: payload)
            } else if let fallbackURL, originGuard.isSameOriginNavigation(url: fallbackURL) {
                webView.load(URLRequest(url: fallbackURL))
            }
        }

        func attach(webView: WKWebView, profile: ServerProfile) {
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
        }

        func updateCallbacks(
            onOpenNewWindow: @escaping (URL) -> Void,
            onShowServerSwitcher: @escaping () -> Void,
            onToast: @escaping (NativeToastPayload) -> Void,
            onLoadError: @escaping (String?) -> Void
        ) {
            self.onOpenNewWindow = onOpenNewWindow
            self.onShowServerSwitcher = onShowServerSwitcher
            self.onToast = onToast
            self.onLoadError = onLoadError
        }

        func reconfigure(webView: WKWebView, profile: ServerProfile, targetURL: URL) {
            self.profile = profile
            self.originGuard = OriginGuard(allowedURLString: profile.urlString)
            bridgeController.loadedProfileID = profile.id
            bridgeController.currentURL = targetURL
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
                    guard let self, let webView = self.webView, webView.window?.isKeyWindow == true else { return }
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
                    guard let self, let webView = self.webView, webView.window?.isKeyWindow == true else { return }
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
                forName: .pocketAgentMacAttentionAction,
                object: nil,
                queue: .main
            ) { [weak self] note in
                let scoped = note.object as? MacScopedAttentionAction
                Task { @MainActor [weak self] in
                    guard let self, let scoped, scoped.profileID == self.profile.id else { return }
                    self.dispatchEvent(name: "pocketagent:attention-inbox-action", payload: scoped.payload)
                }
            })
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
                webView?.window?.title = payload.title
                webView?.window?.subtitle = payload.subtitle ?? ""

            case .syncCommandPaletteIndex(let request):
                appState.syncCommandPaletteItems(request, for: profile)

            case .openServerSwitcher:
                onShowServerSwitcher()

            case .setAuthenticated(let authenticated):
                appState.handleAuthenticationChanged(authenticated, for: profile)

            case .notify(let payload):
                MacLocalNotificationManager.shared.post(payload)

            case .showToast(let toast):
                onToast(toast)

            case .setAudioActive,
                 .setTerminalFocused,
                 .openNativeInkSheet,
                 .syncLiveActivity,
                 .endLiveActivity,
                 .openDocumentScanner,
                 .syncSpotlightItems,
                 .haptic,
                 .setSwipeBackEnabled,
                 .setThemeSurface,
                 .syncNavState,
                 .showApprovalBanner,
                 .dismissApprovalBanner,
                 .syncVoiceState,
                 .setKeepAwake,
                 .openQuickLook,
                 .syncOfflineNote,
                 .openVoiceMode,
                 .announceStatusCue,
                 .openAttentionInbox,
                 .openLiveTextScanner,
                 .setPiPMonitor,
                 .syncPiPStatus,
                 .openDiffViewer,
                 .setTerminalTrackpadMode:
                // iOS-specific or not advertised on macOS capabilities; safely ignored.
                break
            }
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
                decisionHandler(.download)
                return
            }
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            if navigationAction.targetFrame == nil {
                routeNewWindowURL(url)
                decisionHandler(.cancel)
                return
            }
            if navigationAction.targetFrame?.isMainFrame == true,
               navigationAction.navigationType == .linkActivated {
                switch MacWindowRoutingPolicy.classifyNewWindow(url: url, originGuard: originGuard) {
                case .openNewWindow:
                    decisionHandler(.allow)
                case .openInDefaultBrowser(let ext), .openSystemURL(let ext):
                    NSWorkspace.shared.open(ext)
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
                decisionHandler(.download)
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
            bridgeController.currentURL = webView.url
            onLoadError(nil)
            Task { @MainActor [weak self] in
                guard let self else { return }
                await self.appState.syncSessionCookie(for: self.profile)
                await self.appState.flushOfflineCaptures(for: self.profile)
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
            if let url = navigationAction.request.url {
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

    @Environment(\.openWindow) private var openWindow
    @State private var shellWindowID = UUID()
    @StateObject private var bridgeController = MacShellWindowBridgeController()
    @StateObject private var inspectorStore = WorkspaceInspectorStore()
    @State private var showServerSwitcher = false
    @State private var showWorktreeManager = false
    @State private var worktreeManagerInitialHostID: String?
    @State private var showGlobalSearch = false
    @State private var loadError: String?
    @State private var activeToast: NativeToastPayload?
    @State private var toastDismissTask: Task<Void, Never>?
    @State private var dragStartRatio: Double?

    public init(appState: MacAppState, launchRequest: WindowLaunchRequest? = nil) {
        self.appState = appState
        self.launchRequest = launchRequest
    }

    private var activeProfile: ServerProfile? {
        if let profileID = launchRequest?.profileID,
           let matched = appState.serverStore.profile(id: profileID) {
            return matched
        }
        return appState.serverStore.activeProfile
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

    public var body: some View {
        ZStack(alignment: .top) {
            if let profile = activeProfile, let url = targetURL {
                GeometryReader { proxy in
                    let showDocked = inspectorStore.isInspectorOpen
                        && WorkspaceSplitLayoutCalculator.presentationMode(
                            isRegularWidth: true,
                            containerWidth: Double(proxy.size.width),
                            isMac: true
                        ) == .dockedSideBySide
                    let widths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
                        totalWidth: Double(proxy.size.width),
                        primaryRatio: inspectorStore.primaryRatio
                    )
                    HStack(spacing: 0) {
                        MacWebViewRepresentable(
                            shellWindowID: shellWindowID,
                            isBreakout: isBreakoutWindow,
                            profile: profile,
                            initialURL: url,
                            appState: appState,
                            bridgeController: bridgeController,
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
                            onToast: { toast in
                                showToast(toast)
                            },
                            onLoadError: { err in
                                loadError = err
                            }
                        )
                        .frame(
                            width: showDocked ? CGFloat(widths.primaryWidth) : proxy.size.width,
                            height: proxy.size.height
                        )

                        if showDocked {
                            Rectangle()
                                .fill(Color(nsColor: .separatorColor))
                                .frame(width: CGFloat(widths.dividerWidth), height: proxy.size.height)
                                .gesture(
                                    DragGesture(minimumDistance: 2)
                                        .onChanged { value in
                                            let start = dragStartRatio ?? inspectorStore.primaryRatio
                                            if dragStartRatio == nil { dragStartRatio = start }
                                            let next = WorkspaceSplitLayoutCalculator.updatedRatio(
                                                startingRatio: start,
                                                dragTranslationX: Double(value.translation.width),
                                                totalWidth: Double(proxy.size.width)
                                            )
                                            inspectorStore.setPrimaryRatio(next, persist: false)
                                        }
                                        .onEnded { value in
                                            let start = dragStartRatio ?? inspectorStore.primaryRatio
                                            let finalRatio = WorkspaceSplitLayoutCalculator.updatedRatio(
                                                startingRatio: start,
                                                dragTranslationX: Double(value.translation.width),
                                                totalWidth: Double(proxy.size.width)
                                            )
                                            dragStartRatio = nil
                                            inspectorStore.setPrimaryRatio(finalRatio, persist: true)
                                        }
                                )

                            MacWorkspaceInspectorView(
                                appState: appState,
                                inspectorStore: inspectorStore,
                                bridgeController: bridgeController,
                                profile: profile,
                                onOpenWorktreeManager: { hostID in
                                    worktreeManagerInitialHostID = hostID
                                    showWorktreeManager = true
                                },
                                onOpenRouteInWindow: { hashRoute in
                                    let payload = NativeNavigateEventPayload(route: hashRoute, action: nil)
                                    let fallback = URL(string: "\(profile.urlString)/\(hashRoute)")
                                    bridgeController.navigate(
                                        payload: payload,
                                        fallbackURL: fallback,
                                        expectedProfileID: profile.id
                                    )
                                },
                                onToast: { toast in
                                    showToast(toast)
                                }
                            )
                            .id(profile.id)
                            .frame(width: CGFloat(widths.inspectorWidth), height: proxy.size.height)
                        }
                    }
                    .onAppear {
                        inspectorStore.updateDeviceClass(.mac)
                    }
                }
            } else {
                MacServerOnboardingView(appState: appState)
            }

            if let error = loadError {
                HStack(spacing: 10) {
                    Image(systemName: "wifi.exclamationmark")
                        .foregroundStyle(.orange)
                    Text("Connection error: \(error)")
                        .font(.caption)
                        .lineLimit(1)
                    Spacer()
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
                .padding(.top, 14)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .frame(minWidth: 720, minHeight: 480)
        .background(
            MacShellWindowRegistrar(
                windowID: shellWindowID,
                bridgeController: bridgeController,
                isBreakout: isBreakoutWindow,
                appState: appState,
                onNavigate: { payload, fallbackURL, expectedProfileID in
                    bridgeController.navigate(
                        payload: payload,
                        fallbackURL: fallbackURL,
                        expectedProfileID: expectedProfileID
                    )
                },
                onShowServerSwitcher: {
                    showServerSwitcher = true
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
            if appState.consumePendingServerSwitcherPresentation() {
                showServerSwitcher = true
            }
        }
        .sheet(isPresented: $showServerSwitcher) {
            MacServerSwitcherSheet(appState: appState, isPresented: $showServerSwitcher)
        }
        .sheet(isPresented: $showWorktreeManager) {
            VStack(spacing: 0) {
                MacWorktreeManagerView(
                    appState: appState,
                    initialHostID: worktreeManagerInitialHostID ?? MacInspectorRouteParser.parse(url: bridgeController.currentURL).hostID,
                    onOpenLaunchedRoute: { hashRoute in
                        showWorktreeManager = false
                        if let profile = activeProfile {
                            let payload = NativeNavigateEventPayload(route: hashRoute, action: nil)
                            let fallback = URL(string: "\(profile.urlString)/\(hashRoute)")
                            bridgeController.navigate(
                                payload: payload,
                                fallbackURL: fallback,
                                expectedProfileID: profile.id
                            )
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
        .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacToggleInspectorActiveWindow)) { _ in
            guard bridgeController.isKeyWindow else { return }
            inspectorStore.toggleInspector(isLocked: false)
        }
        .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenWorktreesActiveWindow)) { _ in
            guard bridgeController.isKeyWindow else { return }
            worktreeManagerInitialHostID = MacInspectorRouteParser.parse(url: bridgeController.currentURL).hostID
            showWorktreeManager = true
        }
        .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacOpenGlobalSearchActiveWindow)) { _ in
            guard bridgeController.isKeyWindow else { return }
            showGlobalSearch = true
        }
        .onChange(of: activeProfile?.id) { _, _ in
            inspectorStore.clearTransientState()
            showWorktreeManager = false
            worktreeManagerInitialHostID = nil
            showGlobalSearch = false
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            inspectorStore.clearTransientState()
            showWorktreeManager = false
            worktreeManagerInitialHostID = nil
            showGlobalSearch = false
        }
        .onChange(of: appState.isAuthenticated) { _, authenticated in
            if !authenticated {
                inspectorStore.clearTransientState()
                showWorktreeManager = false
                worktreeManagerInitialHostID = nil
                showGlobalSearch = false
            }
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

    @State private var serverURL = ""
    @State private var displayName = ""
    @State private var isProbing = false
    @State private var probeResult: HealthProbeSuccess?
    @State private var errorMessage: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 6) {
                Label("Connect PocketAgent", systemImage: "terminal.fill")
                    .font(.title2.weight(.semibold))
                Text("Enter your PocketAgent Hub or standalone server URL. Session cookies stay in persistent native WebKit storage.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            VStack(alignment: .leading, spacing: 8) {
                TextField("https://hub.example.com or http://100.x.y.z:8787", text: $serverURL)
                    .textFieldStyle(.roundedBorder)
                TextField("Display name (optional)", text: $displayName)
                    .textFieldStyle(.roundedBorder)
            }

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
        .frame(maxWidth: 460)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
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
            _ = try appState.serverStore.add(
                name: displayName,
                urlString: serverURL,
                kind: probedKind,
                lastVersion: probedVersion,
                select: true
            )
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
    @State private var addError: String?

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
                            Text(profile.name)
                                .font(.body.weight(.medium))
                            Text(profile.urlString)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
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
            .frame(height: 180)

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
                            _ = try appState.serverStore.add(name: newName, urlString: newURL, select: true)
                            newURL = ""
                            newName = ""
                            isPresented = false
                        } catch {
                            addError = error.localizedDescription
                        }
                    }
                    .disabled(newURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                if let addError {
                    Text(addError)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }
        }
        .padding(18)
        .frame(width: 480)
    }
}
#endif
