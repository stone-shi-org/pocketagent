#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore
import UIKit
import WebKit

/// Observable connection and navigation state exposed by `PocketWebViewController`.
@MainActor
public final class WebShellState: ObservableObject {
    @Published public var isLoading = false
    @Published public var estimatedProgress: Double = 0
    @Published public var currentURL: URL?
    @Published public var loadError: HealthProbeFailure?
    @Published public var hasLoadedOnce = false
    @Published public var hasFinishedInitialPaint = false
    @Published public var themeSurface: ThemeSurfacePayload = .defaultLight
    @Published public var windowTitle: WindowTitlePayload?

    public init() {}
}

/// Request delivered from SwiftUI menu bar / hold-Cmd HUD into `PocketWebViewController`.
public struct WebHardwareKeyCommand: Equatable, Sendable {
    public let id: UUID
    public let action: HardwareKeyAction

    public init(id: UUID = UUID(), action: HardwareKeyAction) {
        self.id = id
        self.action = action
    }
}

/// Request delivered from SwiftUI native chrome overlays (Bottom Dock, Approval
/// Banner, Voice HUD, iPad Live Status Pill) into `PocketWebViewController`.
public struct WebChromeActionCommand: Equatable, Sendable {
    public let id: UUID
    public let payload: NativeChromeActionPayload

    public init(id: UUID = UUID(), payload: NativeChromeActionPayload) {
        self.id = id
        self.payload = payload
    }
}

/// Request delivered from SwiftUI `AttentionInboxView` to notify the open SPA
/// after an approval decision, CI failure send, or digest checkbox toggle.
public struct WebAttentionInboxEventCommand: Equatable, Sendable {
    public let id: UUID
    public let payload: AttentionInboxWebEventPayload

    public init(id: UUID = UUID(), payload: AttentionInboxWebEventPayload) {
        self.id = id
        self.payload = payload
    }
}

/// Request delivered from SwiftUI `TerminalMacroBarView` to dispatch a validated
/// macro key sequence via origin-scoped `pocketagent:native-key` (PA-362).
public struct WebNativeKeyDispatchCommand: Equatable, Sendable {
    public let id: UUID
    public let payload: NativeKeyEventPayload

    public init(id: UUID = UUID(), payload: NativeKeyEventPayload) {
        self.id = id
        self.payload = payload
    }
}

/// Request delivered from SwiftUI `NativeDiffViewerView` when the user taps
/// "Ask Agent about this line" — strictly pre-fills the composer, never auto-sends (PA-362).
public struct WebDiffAskAgentCommand: Equatable, Sendable {
    public let id: UUID
    public let payload: DiffViewerAskAgentPayload

    public init(id: UUID = UUID(), payload: DiffViewerAskAgentPayload) {
        self.id = id
        self.payload = payload
    }
}

/// Request delivered from SwiftUI into `PocketWebViewController` to navigate the SPA.
public struct WebNavigationCommand: Equatable, Sendable {
    public let id: UUID
    public let resolved: ResolvedRoute
    public let actionOverride: DeepLinkAction?
    public let notificationTag: String?

    public init(
        id: UUID = UUID(),
        resolved: ResolvedRoute,
        actionOverride: DeepLinkAction? = nil,
        notificationTag: String? = nil
    ) {
        self.id = id
        self.resolved = resolved
        self.actionOverride = actionOverride
        self.notificationTag = notificationTag
    }
}

/// `WKWebView` subclass that suppresses iOS's Undo/Redo/Paste shortcut bar
/// (`inputAssistantItem`) while the terminal (`xterm.js`) is focused so
/// `MobileKeyBar` stays unobstructed.
@MainActor
public final class PocketWKWebView: WKWebView {
    private final class SavedBarGroups {
        let leading: [UIBarButtonItemGroup]
        let trailing: [UIBarButtonItemGroup]
        init(leading: [UIBarButtonItemGroup], trailing: [UIBarButtonItemGroup]) {
            self.leading = leading
            self.trailing = trailing
        }
    }

    public var suppressInputAssistant = false {
        didSet {
            guard suppressInputAssistant != oldValue else { return }
            applyInputAssistantSuppression()
        }
    }

    private let savedGroups = NSMapTable<UIResponder, SavedBarGroups>.weakToStrongObjects()

    public func applyInputAssistantSuppression() {
        var targets: [UIResponder] = [self]
        if let first = findFirstResponder(in: self), first !== self {
            targets.append(first)
        }
        for subview in scrollView.subviews where subview !== self {
            if !targets.contains(where: { $0 === subview }) {
                targets.append(subview)
            }
        }

        for responder in targets {
            let item = responder.inputAssistantItem
            if suppressInputAssistant {
                if savedGroups.object(forKey: responder) == nil {
                    savedGroups.setObject(
                        SavedBarGroups(
                            leading: item.leadingBarButtonGroups,
                            trailing: item.trailingBarButtonGroups
                        ),
                        forKey: responder
                    )
                }
                if !item.leadingBarButtonGroups.isEmpty {
                    item.leadingBarButtonGroups = []
                }
                if !item.trailingBarButtonGroups.isEmpty {
                    item.trailingBarButtonGroups = []
                }
            } else if let saved = savedGroups.object(forKey: responder) {
                item.leadingBarButtonGroups = saved.leading
                item.trailingBarButtonGroups = saved.trailing
                savedGroups.removeObject(forKey: responder)
            }
            if responder.isFirstResponder {
                responder.reloadInputViews()
            }
        }
    }

    private func findFirstResponder(in view: UIView) -> UIView? {
        if view.isFirstResponder { return view }
        for subview in view.subviews {
            if let found = findFirstResponder(in: subview) {
                return found
            }
        }
        return nil
    }
}

/// Hosts the persistent, edge-to-edge `WKWebView` pointing at the active PocketAgent server.
///
/// Design invariants:
/// - Loads the configured server as a **top-level document** so `X-Frame-Options: DENY`
///   and `APP_CSP` remain intact.
/// - Uses `WKWebsiteDataStore.default()` so `HttpOnly` session cookies (`pocketagent_sid`
///   and `pocketagent_hub_sid`) and PA-223 sliding expiry survive force-quit and are
///   shared across iPadOS multi-window scenes.
/// - Disables `allowsBackForwardNavigationGestures` to avoid conflicting with Notes
///   sidebar swipe and Ink canvas gestures.
/// - Auto-grants camera/microphone capture and authorizes JS<->Swift bridge messages
///   strictly for the configured main-frame origin via `OriginGuard`.
@MainActor
public final class PocketWebViewController: UIViewController {
    public let webView: PocketWKWebView
    public let shellState: WebShellState
    public let chromeStore: NativeChromeStore?
    public let toastPresenter: ToastPresenter?
    public let isPresentedAsSheet: Bool

    private let audioSessionInstanceID = UUID()
    private let hardwareKeyRouter = HardwareKeyRouter()
    private lazy var downloadHandler = DownloadHandler(
        isLockedProvider: { [weak self] in self?.isCurrentlyLocked ?? false }
    )
    private let lastRouteStore = LastRouteStore()
    private var bridgeHandler: NativeBridgeHandler?
    private var uiDelegateProxy: PocketWebUIDelegate?
    private var isLockedProvider: () -> Bool
    private var isLocked = false

    private var activeProfile: ServerProfile?
    private var activeProfileID: UUID?
    private var activeURLString: String?
    private var originGuard: OriginGuard?
    private var pendingNavigation: NativeNavigateEventPayload?

    private var onDidFinishLoad: ((UUID, Date) -> Void)?
    private var onOpenServerSwitcher: (() -> Void)?
    private var onOpenCommandPalette: (() -> Void)?
    private var onOpenGlobalSearch: (() -> Void)?
    private var onOpenAttentionInbox: ((AttentionInboxSection?) -> Void)?
    private var onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)?
    private var onAuthenticatedChanged: ((Bool) -> Void)?
    private var onNavStateSynced: ((UUID, Origin?, NavStateSyncPayload, Bool) -> Void)?
    private var onOpenWindow: ((WindowLaunchRequest) -> Void)?
    private var onRequestNewWindow: (() -> Void)?
    private var onShellHardwareKeyAction: ((HardwareKeyAction) -> Void)?

    private var progressObservation: NSKeyValueObservation?
    private var loadingObservation: NSKeyValueObservation?
    private var urlObservation: NSKeyValueObservation?
    private var keyboardObserver: NSObjectProtocol?
    private var spotlightResyncObserver: NSObjectProtocol?
    private var commandPaletteResyncObserver: NSObjectProtocol?
    private var offlineNotesResyncObserver: NSObjectProtocol?
    private var networkPathObserver: NSObjectProtocol?
    private var handoffPreferenceObserver: NSObjectProtocol?
    private var pendingSpotlightResyncReason: SpotlightResyncReason?
    private var pendingCommandPaletteResyncReason: CommandPaletteResyncReason?
    private var pendingOfflineNotesResyncReason: OfflineNotesResyncReason?
    private var pendingNetworkChange: NetworkChangeEventPayload?
    private var dropTargetController: DropTargetController?
    private var windowTitleState = WindowTitleStateMachine()
    private let handoffManager = HandoffManager()
    private var lastProcessTermination: Date?
    private var consecutiveTerminations = 0
    private var isTornDown = false
    private var isWebAuthenticated = false
    private var activeInkRequestID: String?
    private weak var presentedInkController: UIViewController?
    private var activeScanRequestID: String?
    private weak var presentedScannerController: UIViewController?
    private var activeLiveTextRequestID: String?
    private weak var presentedLiveTextController: UIViewController?
    private var liveTextAuthorizationTask: Task<Void, Never>?
    private var activeQuickLookRequestID: String?
    private var activeQuickLookHandle: QuickLookPresentationHandle?
    private var activePdfInkRequestID: String?
    private var activePdfInkHandle: NativePdfInkPresentationHandle?
    private var isTerminalFocused = false
    private var terminalPinchQuantizer = TerminalPinchQuantizer()
    private var terminalPinchGestureRecognizer: UIPinchGestureRecognizer?
    private var terminalTrackpadQuantizer = TerminalTrackpadQuantizer()
    private var terminalTrackpadPanGestureRecognizer: UIPanGestureRecognizer?
    private var terminalTrackpadLastTranslation: CGPoint = .zero
    private var pendingDiffAskAgent: DiffViewerAskAgentPayload?
    private var swipeBackEnabled = false
    private var swipeBackDidTriggerThresholdHaptic = false
    private var swipeBackGestureRecognizer: UIScreenEdgePanGestureRecognizer?
    private lazy var swipeBackIndicator = SwipeBackEdgeIndicatorView()
    private var currentThemeSurface: ThemeSurfacePayload = .defaultLight
    private var initialPaintRevealTask: Task<Void, Never>?
    private var lastPrefetchedSignature: String?

    public var currentOriginGuard: OriginGuard? {
        originGuard
    }

    public var isCurrentlyLocked: Bool {
        isLocked || isLockedProvider()
    }

    public init(
        shellState: WebShellState,
        chromeStore: NativeChromeStore? = nil,
        toastPresenter: ToastPresenter? = nil,
        isPresentedAsSheet: Bool = false,
        isLockedProvider: @escaping () -> Bool = { false },
        onDidFinishLoad: ((UUID, Date) -> Void)? = nil,
        onOpenServerSwitcher: (() -> Void)? = nil,
        onOpenCommandPalette: (() -> Void)? = nil,
        onOpenGlobalSearch: (() -> Void)? = nil,
        onOpenAttentionInbox: ((AttentionInboxSection?) -> Void)? = nil,
        onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)? = nil,
        onAuthenticatedChanged: ((Bool) -> Void)? = nil,
        onNavStateSynced: ((UUID, Origin?, NavStateSyncPayload, Bool) -> Void)? = nil,
        onOpenWindow: ((WindowLaunchRequest) -> Void)? = nil,
        onRequestNewWindow: (() -> Void)? = nil,
        onShellHardwareKeyAction: ((HardwareKeyAction) -> Void)? = nil
    ) {
        self.shellState = shellState
        self.chromeStore = chromeStore
        self.toastPresenter = toastPresenter
        self.isPresentedAsSheet = isPresentedAsSheet
        self.isLockedProvider = isLockedProvider
        self.onDidFinishLoad = onDidFinishLoad
        self.onOpenServerSwitcher = onOpenServerSwitcher
        self.onOpenCommandPalette = onOpenCommandPalette
        self.onOpenGlobalSearch = onOpenGlobalSearch
        self.onOpenAttentionInbox = onOpenAttentionInbox
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onAuthenticatedChanged = onAuthenticatedChanged
        self.onNavStateSynced = onNavStateSynced
        self.onOpenWindow = onOpenWindow
        self.onRequestNewWindow = onRequestNewWindow
        self.onShellHardwareKeyAction = onShellHardwareKeyAction

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.applicationNameForUserAgent = "PocketAgent-iOS/\(AppMetadata.shortVersion)"

        self.webView = PocketWKWebView(frame: .zero, configuration: config)
        super.init(nibName: nil, bundle: nil)

        let bridge = NativeBridgeHandler(
            originGuardProvider: { [weak self] in self?.originGuard },
            isLockedProvider: { [weak self] in self?.isCurrentlyLocked ?? false },
            onMessage: { [weak self] message in self?.handleBridgeMessage(message) },
            onDeferredMessage: { [weak self] message in self?.handleDeferredBridgeMessage(message) }
        )
        self.bridgeHandler = bridge
        config.userContentController.add(
            WeakScriptMessageHandler(target: bridge),
            name: BridgeMessageDecoder.handlerName
        )

        self.uiDelegateProxy = PocketWebUIDelegate(owner: self)

        AudioSessionManager.shared.registerRemoteCommandHandler(for: audioSessionInstanceID) { [weak self] command in
            self?.handleRemoteMediaCommand(command)
        }
        chromeStore?.onDockVisibilityChanged = { [weak self] visible in
            self?.syncNativeDockAttribute(visible: visible)
        }
        chromeStore?.onTerminalMacroBarVisibilityChanged = { [weak self] visible in
            self?.syncTerminalMacroBarAttribute(visible: visible)
            self?.updateTerminalTrackpadRecognizerState()
        }
        chromeStore?.onVoiceNowPlayingChanged = { [weak self] snapshot in
            guard let self else { return }
            AudioSessionManager.shared.updateNowPlaying(snapshot, for: self.audioSessionInstanceID)
        }
        if !isPresentedAsSheet {
            handoffManager.onActivityChanged = { [weak self] activity in
                self?.view.window?.windowScene?.userActivity = activity
            }
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    deinit {
        let instanceID = audioSessionInstanceID
        Task { @MainActor in
            AudioSessionManager.shared.unregisterRemoteCommandHandler(for: instanceID)
            AudioSessionManager.shared.setActive(false, for: instanceID)
            KeepAwakeManager.shared.releaseWebOwner(instanceID)
        }
    }

    public override var canBecomeFirstResponder: Bool {
        !isCurrentlyLocked
    }

    public override var preferredStatusBarStyle: UIStatusBarStyle {
        currentThemeSurface.prefersLightStatusBarContent ? .lightContent : .darkContent
    }

    public override var keyCommands: [UIKeyCommand]? {
        let isPad = UIDevice.current.userInterfaceIdiom == .pad && !isPresentedAsSheet
        return hardwareKeyRouter.keyCommands(
            action: #selector(handleHardwareKeyCommand(_:)),
            isPad: isPad,
            isLocked: isCurrentlyLocked
        )
    }

    /// Updates App Lock state and dismisses any presented UIKit modals (breakout
    /// sheets, Safari, PencilKit, share sheets, JS dialogs) and keyboard focus
    /// whenever the shell locks.
    public func setLocked(_ locked: Bool) {
        isLocked = locked
        chromeStore?.setLocked(locked)
        if !isPresentedAsSheet {
            KeepAwakeManager.shared.setLocked(locked)
            handoffManager.setLocked(locked)
            PiPStatusMonitor.shared.setLocked(locked)
        }
        windowTitleState.setLocked(locked)
        applyWindowSceneTitle()
        if locked {
            toastPresenter?.dismiss()
            dropTargetController?.cancelActiveDrop()
            isTerminalFocused = false
            pendingDiffAskAgent = nil
            cancelActiveSwipeBackGesture()
            cancelActiveTerminalPinchGesture()
            cancelActiveTerminalTrackpadGesture()
            dismissPresentedModalsForLock()
            webView.endEditing(true)
            resignFirstResponder()
        } else {
            flushPendingNavigationIfNeeded()
            flushPendingDiffAskAgentIfNeeded()
            flushPendingSpotlightResyncIfNeeded()
            flushPendingCommandPaletteResyncIfNeeded()
            flushPendingOfflineNotesResyncIfNeeded()
            flushPendingNetworkChangeIfNeeded()
            // Re-apply scene title on the next main-actor turn as well so any
            // lock-overlay window dismissal cannot leave Stage Manager stale.
            Task { @MainActor [weak self] in
                self?.applyWindowSceneTitle()
            }
        }
        updateSwipeBackRecognizerState()
        updateTerminalPinchRecognizerState()
        updateTerminalTrackpadRecognizerState()
    }

    public func dismissPresentedModalsForLock() {
        dismissActiveInkSheet(notifyWeb: true)
        dismissActiveDocumentScanner(notifyWeb: true)
        dismissActiveLiveTextScanner(notifyReason: .locked)
        dismissActiveQuickLook(notifyReason: .locked)
        dismissActivePdfInk(notifyReason: .locked)
        uiDelegateProxy?.cancelPendingJSDialog()
        if let presented = presentedViewController {
            if let modal = presented as? LockDismissibleModal {
                modal.prepareForLockDismissal()
            }
            dismiss(animated: false)
        }
    }

    public override func viewDidLoad() {
        super.viewDidLoad()

        // Pin WebKit's form controls and CSS color-scheme to PocketAgent's light
        // palette even when the hosting scene flips status bar style for dark terminals.
        overrideUserInterfaceStyle = .light
        view.backgroundColor = .white

        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = uiDelegateProxy
        webView.allowsBackForwardNavigationGestures = false
        webView.isOpaque = true
        webView.backgroundColor = .white
        webView.underPageBackgroundColor = .white
        webView.scrollView.backgroundColor = .white
        webView.scrollView.bounces = false
        applyThemeSurface(currentThemeSurface)
        // Let the web app (`viewport-fit=cover` + `env(safe-area-inset-*)`) manage
        // safe areas directly without double-insetting content.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }
        #endif

        view.addSubview(webView)
        let topAnchor = isPresentedAsSheet ? view.safeAreaLayoutGuide.topAnchor : view.topAnchor
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.topAnchor.constraint(equalTo: topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        installSwipeBackGesture()
        installTerminalPinchGesture()
        installTerminalTrackpadGesture()
        installDropInteraction()
        installObservations()
    }

    public override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        applyWindowSceneTitle()
        if !isPresentedAsSheet {
            view.window?.windowScene?.userActivity = handoffManager.currentActivity
        }
    }

    public func configure(
        isLockedProvider: (() -> Bool)? = nil,
        onDidFinishLoad: ((UUID, Date) -> Void)?,
        onOpenServerSwitcher: (() -> Void)?,
        onOpenCommandPalette: (() -> Void)? = nil,
        onOpenGlobalSearch: (() -> Void)? = nil,
        onOpenAttentionInbox: ((AttentionInboxSection?) -> Void)? = nil,
        onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)? = nil,
        onAuthenticatedChanged: ((Bool) -> Void)? = nil,
        onNavStateSynced: ((UUID, Origin?, NavStateSyncPayload, Bool) -> Void)? = nil,
        onOpenWindow: ((WindowLaunchRequest) -> Void)?,
        onRequestNewWindow: (() -> Void)?,
        onShellHardwareKeyAction: ((HardwareKeyAction) -> Void)? = nil
    ) {
        if let isLockedProvider {
            self.isLockedProvider = isLockedProvider
        }
        self.onDidFinishLoad = onDidFinishLoad
        self.onOpenServerSwitcher = onOpenServerSwitcher
        self.onOpenCommandPalette = onOpenCommandPalette
        self.onOpenGlobalSearch = onOpenGlobalSearch
        self.onOpenAttentionInbox = onOpenAttentionInbox
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onAuthenticatedChanged = onAuthenticatedChanged
        self.onNavStateSynced = onNavStateSynced
        self.onOpenWindow = onOpenWindow
        self.onRequestNewWindow = onRequestNewWindow
        self.onShellHardwareKeyAction = onShellHardwareKeyAction
    }

    /// Releases the script message handler, active downloads, and audio session lease.
    public func teardown() {
        guard !isTornDown else { return }
        isTornDown = true
        isWebAuthenticated = false
        initialPaintRevealTask?.cancel()
        initialPaintRevealTask = nil
        swipeBackEnabled = false
        isTerminalFocused = false
        pendingDiffAskAgent = nil
        cancelActiveSwipeBackGesture()
        cancelActiveTerminalPinchGesture()
        cancelActiveTerminalTrackpadGesture()
        updateSwipeBackRecognizerState()
        updateTerminalPinchRecognizerState()
        updateTerminalTrackpadRecognizerState()
        dropTargetController?.uninstall()
        dropTargetController = nil
        toastPresenter?.dismiss()
        handoffManager.onActivityChanged = nil
        handoffManager.invalidate()
        dismissActiveInkSheet(notifyWeb: false)
        dismissActiveDocumentScanner(notifyWeb: false)
        dismissActiveLiveTextScanner(notifyReason: nil)
        dismissActiveQuickLook(notifyReason: nil)
        dismissActivePdfInk(notifyReason: nil)
        uiDelegateProxy?.cancelPendingJSDialog()
        AudioSessionManager.shared.unregisterRemoteCommandHandler(for: audioSessionInstanceID)
        AudioSessionManager.shared.setActive(false, for: audioSessionInstanceID)
        KeepAwakeManager.shared.releaseWebOwner(audioSessionInstanceID)
        chromeStore?.onDockVisibilityChanged = nil
        chromeStore?.onTerminalMacroBarVisibilityChanged = nil
        chromeStore?.onVoiceNowPlayingChanged = nil
        chromeStore?.teardown()
        webView.suppressInputAssistant = false
        downloadHandler.cancelAll()
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: BridgeMessageDecoder.handlerName
        )
        webView.configuration.userContentController.removeAllUserScripts()
        if let keyboardObserver {
            NotificationCenter.default.removeObserver(keyboardObserver)
            self.keyboardObserver = nil
        }
        if let spotlightResyncObserver {
            NotificationCenter.default.removeObserver(spotlightResyncObserver)
            self.spotlightResyncObserver = nil
        }
        if let commandPaletteResyncObserver {
            NotificationCenter.default.removeObserver(commandPaletteResyncObserver)
            self.commandPaletteResyncObserver = nil
        }
        if let offlineNotesResyncObserver {
            NotificationCenter.default.removeObserver(offlineNotesResyncObserver)
            self.offlineNotesResyncObserver = nil
        }
        if let networkPathObserver {
            NotificationCenter.default.removeObserver(networkPathObserver)
            self.networkPathObserver = nil
        }
        if let handoffPreferenceObserver {
            NotificationCenter.default.removeObserver(handoffPreferenceObserver)
            self.handoffPreferenceObserver = nil
        }
        pendingSpotlightResyncReason = nil
        pendingCommandPaletteResyncReason = nil
        pendingOfflineNotesResyncReason = nil
        pendingNetworkChange = nil
    }

    public func loadIfNeeded(profile: ServerProfile, initialURL: URL? = nil) {
        guard activeProfileID != profile.id || activeURLString != profile.urlString else {
            return
        }
        load(profile: profile, initialURL: initialURL)
    }

    public func load(profile: ServerProfile, initialURL: URL? = nil) {
        initialPaintRevealTask?.cancel()
        initialPaintRevealTask = nil
        lastPrefetchedSignature = nil
        pendingSpotlightResyncReason = nil
        pendingCommandPaletteResyncReason = nil
        pendingOfflineNotesResyncReason = nil
        pendingNetworkChange = nil
        dropTargetController?.cancelActiveDrop()
        if let previousProfileID = activeProfileID, previousProfileID != profile.id {
            SpotlightIndexManager.shared.handleServerSwitched(from: previousProfileID)
            CommandPaletteStore.shared.handleServerSwitched(from: previousProfileID)
            SharedContainerCoordinator.shared.clearEntityCache()
        }
        swipeBackEnabled = false
        isTerminalFocused = false
        pendingDiffAskAgent = nil
        cancelActiveSwipeBackGesture()
        cancelActiveTerminalPinchGesture()
        cancelActiveTerminalTrackpadGesture()
        updateSwipeBackRecognizerState()
        updateTerminalPinchRecognizerState()
        updateTerminalTrackpadRecognizerState()
        toastPresenter?.dismiss()
        handoffManager.handleServerSwitched()
        if !isPresentedAsSheet {
            PiPStatusMonitor.shared.resetOnServerSwitchOrDelete()
        }
        dismissActiveInkSheet(notifyWeb: false)
        dismissActiveDocumentScanner(notifyWeb: false)
        dismissActiveLiveTextScanner(notifyReason: nil)
        dismissActiveQuickLook(notifyReason: nil)
        dismissActivePdfInk(notifyReason: nil)
        AudioSessionManager.shared.setActive(false, for: audioSessionInstanceID)
        KeepAwakeManager.shared.releaseWebOwner(audioSessionInstanceID)
        chromeStore?.applyAudioLease(false)
        chromeStore?.resetStateOnLogoutOrServerSwitch()
        chromeStore?.setHasLoadError(false)
        syncNativeDockAttribute(visible: false)
        syncTerminalMacroBarAttribute(visible: false)
        webView.suppressInputAssistant = false
        windowTitleState.resetForServerSwitch()
        applyWindowSceneTitle()
        applyThemeSurface(.defaultLight)

        activeProfile = profile
        activeProfileID = profile.id
        activeURLString = profile.urlString
        originGuard = OriginGuard(allowedURLString: profile.urlString)
        isWebAuthenticated = false
        shellState.loadError = nil
        shellState.hasLoadedOnce = false
        shellState.hasFinishedInitialPaint = false
        consecutiveTerminations = 0

        installBridgeUserScript()

        guard let baseURL = profile.url else {
            shellState.loadError = HealthProbeFailure(
                kind: .invalidURL,
                title: "Invalid server URL",
                message: "The saved URL \"\(profile.urlString)\" could not be opened."
            )
            return
        }

        let targetURL: URL
        if let initialURL, originGuard?.isSameOriginNavigation(url: initialURL) == true {
            targetURL = initialURL
        } else {
            targetURL = baseURL
        }

        shellState.currentURL = targetURL
        lastRouteStore.record(url: targetURL, for: profile.id)
        var request = URLRequest(url: targetURL)
        request.cachePolicy = .useProtocolCachePolicy
        webView.load(request)
    }

    public func reload() {
        shellState.loadError = nil
        if shellState.hasLoadedOnce,
           let currentURL = webView.url,
           originGuard?.isAllowed(url: currentURL, isMainFrame: true) == true {
            webView.reload()
        } else if let activeURLString, let url = URL(string: activeURLString) {
            shellState.currentURL = url
            webView.load(URLRequest(url: url))
        }
    }

    /// Dispatches a resolved route to the running SPA, or loads the URL if the SPA
    /// is not yet mounted (or is currently sitting on `/code/`).
    public func navigate(
        to resolved: ResolvedRoute,
        actionOverride: DeepLinkAction? = nil,
        notificationTag: String? = nil
    ) {
        let payload = NativeNavigateEventPayload(
            route: resolved.hashRoute,
            action: (actionOverride ?? resolved.action)?.rawValue,
            notificationTag: notificationTag
        )
        let currentURL = webView.url
        let isSameOriginSPA = shellState.hasLoadedOnce
            && originGuard?.isAllowed(url: currentURL, isMainFrame: true) == true
            && !(currentURL?.path.hasPrefix("/code") ?? false)

        if isSameOriginSPA {
            NativeBridgeHandler.dispatchNavigate(payload, to: webView, originGuard: originGuard)
            return
        }

        pendingNavigation = payload
        let fallbackHash = (currentURL?.path.hasPrefix("/code") == true && resolved.hashRoute.isEmpty)
            ? "#/"
            : resolved.hashRoute
        if let activeURLString,
           let target = DeepLinkRouter.buildURL(baseURLString: activeURLString, hashOrPath: fallbackHash) {
            shellState.currentURL = target
            webView.load(URLRequest(url: target))
        }
    }

    /// Nudges WebKit to synchronize its persistent HTTP cookie store to disk
    /// before the app enters the background so force-quit immediately after
    /// sign-in retains `pocketagent_sid` / `pocketagent_hub_sid`.
    public func flushPersistentCookies() {
        webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { _ in }
    }

    /// Routes a `window.open` / `target="_blank"` or `nativeBridge.openWindow` URL.
    public func routeNewWindowURL(_ url: URL) {
        guard AppLockPolicy.allows(.windowCreation, isLocked: isCurrentlyLocked) else { return }
        let supportsMultipleScenes = !isPresentedAsSheet
            && UIDevice.current.userInterfaceIdiom == .pad
            && UIApplication.shared.supportsMultipleScenes

        switch URLRoutingPolicy.classifyNewWindow(
            url: url,
            originGuard: originGuard,
            supportsMultipleScenes: supportsMultipleScenes
        ) {
        case .openNewScene(let target):
            let request = WindowLaunchRequest(
                profileID: activeProfileID,
                urlString: target.absoluteString,
                isBreakout: URLRoutingPolicy.isBreakoutOrMultiWindowURL(target)
            )
            if let onOpenWindow {
                onOpenWindow(request)
            } else {
                PocketWebUIDelegate.requestSceneActivation(
                    for: request,
                    requestingScene: view.window?.windowScene
                )
            }

        case .presentInAppSheet(let target):
            if let profile = activeProfile, !isPresentedAsSheet {
                PocketWebUIDelegate.presentInAppSheet(
                    url: target,
                    profile: profile,
                    from: self,
                    isLockedProvider: { [weak self] in self?.isCurrentlyLocked ?? false }
                ) { [weak self] promotedURL in
                    guard let self, !self.isCurrentlyLocked else { return }
                    self.webView.load(URLRequest(url: promotedURL))
                }
            } else {
                webView.load(URLRequest(url: target))
            }

        case .navigateInPlace(let target):
            webView.load(URLRequest(url: target))

        case .openInSafariViewController(let target):
            PocketWebUIDelegate.presentSafari(url: target, from: self)

        case .openSystemURL(let target):
            UIApplication.shared.open(target, options: [:], completionHandler: nil)

        case .ignore:
            break
        }
    }

    @objc private func handleHardwareKeyCommand(_ command: UIKeyCommand) {
        guard let action = hardwareKeyRouter.resolve(command, isLocked: isCurrentlyLocked) else { return }
        performHardwareKeyAction(action)
    }

    public func performHardwareKeyAction(_ action: HardwareKeyAction) {
        guard AppLockPolicy.allows(.keyCommand, isLocked: isCurrentlyLocked) else { return }
        switch action {
        case .forwardToWeb(let payload):
            NativeBridgeHandler.dispatchNativeKey(payload, to: webView, originGuard: originGuard)
        case .openCommandPalette:
            if !isPresentedAsSheet, let onOpenCommandPalette {
                onOpenCommandPalette()
            } else {
                NativeBridgeHandler.dispatchNativeKey(
                    HardwareKeyCatalog.cmdKFallbackWebPayload,
                    to: webView,
                    originGuard: originGuard
                )
            }
        case .openGlobalSearch:
            if !isPresentedAsSheet, let onOpenGlobalSearch {
                onOpenGlobalSearch()
            }
        case .reload:
            reload()
        case .navigateBack:
            navigateBackSafely()
        case .newWindow:
            onRequestNewWindow?()
        case .toggleWorkspaceInspector,
             .toggleSidebar,
             .newTab,
             .closeTab,
             .previousTab,
             .nextTab,
             .pinActivePreviewTab,
             .closeOtherTabs,
             .newCodingSession,
             .newPocketAgentChat,
             .openQuickCapture,
             .openVoiceMode,
             .openMeetingRecorder,
             .openDiff,
             .openFiles,
             .openAttentionInbox,
             .openActivity,
             .openOpsConsole,
             .openWorktreeManager,
             .toggleFullWeb,
             .stopActiveSession:
            if !isPresentedAsSheet {
                onShellHardwareKeyAction?(action)
            }
        case .openServerSwitcher:
            onOpenServerSwitcher?()
        case .lockApp:
            break
        }
    }

    private func navigateBackSafely() {
        if webView.canGoBack,
           let backURL = webView.backForwardList.backItem?.url,
           originGuard?.isSameOriginNavigation(url: backURL) == true {
            webView.goBack()
            return
        }
        NativeBridgeHandler.dispatchNativeKey(
            NativeKeyEventPayload(key: "[", code: "BracketLeft", metaKey: true),
            to: webView,
            originGuard: originGuard
        )
    }

    public func dispatchChromeAction(_ payload: NativeChromeActionPayload) {
        guard !isTornDown,
              AppLockPolicy.allows(chromeAction: payload.action, isLocked: isCurrentlyLocked) else {
            return
        }
        NativeBridgeHandler.dispatchNativeChromeAction(
            payload,
            to: webView,
            originGuard: originGuard
        )
    }

    public func dispatchAttentionInboxAction(_ payload: AttentionInboxWebEventPayload) {
        guard !isTornDown, !isCurrentlyLocked else { return }
        NativeBridgeHandler.dispatchAttentionInboxAction(
            payload,
            to: webView,
            originGuard: originGuard
        )
    }

    public func dispatchMacroKey(_ payload: NativeKeyEventPayload) {
        guard !isTornDown,
              AppLockPolicy.allowsTerminalMacroDispatch(isLocked: isCurrentlyLocked) else {
            return
        }
        NativeBridgeHandler.dispatchNativeKey(
            payload,
            to: webView,
            originGuard: originGuard
        )
    }

    public func dispatchDiffAskAgent(_ payload: DiffViewerAskAgentPayload) {
        guard !isTornDown,
              AppLockPolicy.allowsDiffViewerPresentation(isLocked: isCurrentlyLocked) else {
            return
        }
        let currentURL = webView.url
        let isSameOriginSPA = shellState.hasLoadedOnce
            && originGuard?.isAllowed(url: currentURL, isMainFrame: true) == true
            && !(currentURL?.path.hasPrefix("/code") ?? false)
        if isSameOriginSPA {
            NativeBridgeHandler.dispatchDiffAskAgent(
                payload,
                to: webView,
                originGuard: originGuard
            )
        } else {
            pendingDiffAskAgent = payload
        }
    }

    public func syncTerminalTrackpadState() {
        updateTerminalTrackpadRecognizerState()
    }

    /// Reads visible/recent PTY terminal text strictly in memory for opt-in
    /// on-device Apple Intelligence error-log summarization (`PA-397`).
    /// Denied while App Lock is active or off-origin; never logged or persisted.
    public func readVisibleTerminalText(completion: @escaping @MainActor (String) -> Void) {
        guard !isTornDown,
              AppLockPolicy.allowsOnDeviceSummary(isLocked: isCurrentlyLocked),
              let originGuard,
              originGuard.isAllowed(url: webView.url, isMainFrame: true) else {
            completion("")
            return
        }
        let maxChars = OnDeviceSummaryConfig.maxInputChars
        let js = """
        (function() {
          try {
            const pty = document.querySelector('.terminal-page--pty');
            if (!pty) return '';
            const el = pty.querySelector('.xterm-accessibility-tree')
              || pty.querySelector('.xterm-rows')
              || pty.querySelector('.xterm');
            if (!el) return '';
            const text = (el.innerText || el.textContent || '').trim();
            if (!text) return '';
            return text.length > \(maxChars) ? text.slice(text.length - \(maxChars)) : text;
          } catch (e) {
            return '';
          }
        })();
        """
        webView.evaluateJavaScript(js) { [weak self] value, _ in
            Task { @MainActor in
                guard let self,
                      !self.isTornDown,
                      AppLockPolicy.allowsOnDeviceSummary(isLocked: self.isCurrentlyLocked) else {
                    completion("")
                    return
                }
                completion((value as? String) ?? "")
            }
        }
    }

    private func handleRemoteMediaCommand(_ command: NativeRemoteMediaCommand) {
        guard !isTornDown else { return }
        let action: NativeChromeActionPayload?
        if let chromeStore {
            action = chromeStore.voice.actionForRemoteCommand(command, isLocked: isCurrentlyLocked)
        } else if let kind = AppLockPolicy.resolveRemoteVoiceCommand(
            command,
            isLocked: isCurrentlyLocked,
            isMuted: false,
            hasActiveAudioLease: AudioSessionManager.shared.isAudioActive
        ) {
            action = NativeChromeActionPayload(action: kind, source: .remoteCommand)
        } else {
            action = nil
        }
        guard let action else { return }
        NativeBridgeHandler.dispatchNativeChromeAction(
            action,
            to: webView,
            originGuard: originGuard
        )
    }

    private func syncNativeDockAttribute(visible: Bool) {
        guard !isTornDown else { return }
        NativeBridgeHandler.syncNativeDockVisibilityAttribute(
            visible: visible,
            to: webView,
            originGuard: originGuard
        )
    }

    private func syncTerminalMacroBarAttribute(visible: Bool) {
        guard !isTornDown else { return }
        NativeBridgeHandler.syncTerminalMacroBarVisibilityAttribute(
            visible: visible,
            to: webView,
            originGuard: originGuard
        )
    }

    private func handleDeferredBridgeMessage(_ message: BridgeMessage) {
        switch message {
        case .showApprovalBanner(let payload):
            // Store strictly in the deferred queue (no visible banner, no haptic)
            // until App Lock unlocks or `dismissApprovalBanner` / logout clears it.
            chromeStore?.applyShowApprovalBanner(payload)
        case .syncSpotlightItems(let request):
            // Buffer latest validated payload strictly in memory (never indexed
            // while locked; cleared on logout/disable/server switch) until unlock.
            SpotlightIndexManager.shared.deferWebItems(request, for: activeProfile)
        case .syncCommandPaletteIndex(let request):
            // Buffer latest validated payload strictly in memory (never shown
            // while locked; cleared on logout/server switch) until unlock.
            CommandPaletteStore.shared.deferWebItems(request, for: activeProfile)
        case .setKeepAwake(true):
            // Record the web's requested keep-awake lease in memory while locked;
            // KeepAwakeState keeps the idle timer enabled until unlock.
            KeepAwakeManager.shared.setWebLease(
                true,
                for: audioSessionInstanceID,
                profileID: activeProfileID
            )
        default:
            break
        }
    }

    private func handleBridgeMessage(_ message: BridgeMessage) {
        guard AppLockPolicy.allows(bridgeMessage: message, isLocked: isCurrentlyLocked) else { return }
        switch message {
        case .setAudioActive(let active):
            AudioSessionManager.shared.setActive(active, for: audioSessionInstanceID)
            chromeStore?.applyAudioLease(active)

        case .notify(let payload):
            guard let origin = originGuard?.allowedOrigin else { return }
            LocalNotificationService.shared.schedule(payload, serverOrigin: origin)
            switch payload.kind {
            case .approval:
                SpokenCueService.shared.announce(
                    SpokenCueRequest(kind: .approvalNeeded),
                    isLocked: isCurrentlyLocked
                )
            case .turnComplete:
                SpokenCueService.shared.announce(
                    SpokenCueRequest(kind: .agentFinished),
                    isLocked: isCurrentlyLocked
                )
            case .idle, .info:
                break
            }

        case .openWindow(let hashOrUrl):
            guard let profile = activeProfile,
                  let target = URLRoutingPolicy.resolveBridgeWindowURL(
                      hashOrUrl: hashOrUrl,
                      profile: profile,
                      originGuard: originGuard
                  ) else {
                return
            }
            routeNewWindowURL(target)

        case .setTerminalFocused(let focused):
            isTerminalFocused = focused
            webView.suppressInputAssistant = focused
            if focused {
                webView.applyInputAssistantSuppression()
            }
            updateTerminalPinchRecognizerState()

        case .openServerSwitcher:
            onOpenServerSwitcher?()

        case .setAuthenticated(let authenticated):
            isWebAuthenticated = authenticated
            chromeStore?.setAuthenticated(authenticated)
            onAuthenticatedChanged?(authenticated)
            windowTitleState.setAuthenticated(authenticated)
            applyWindowSceneTitle()
            if !isPresentedAsSheet {
                handoffManager.setAuthenticated(authenticated)
                if authenticated {
                    handoffManager.updateRoute(profile: activeProfile, currentURL: webView.url)
                }
                PiPStatusMonitor.shared.setAuthenticated(authenticated)
            }
            if !authenticated {
                dismissActivePdfInk(notifyReason: .dismissed)
                toastPresenter?.dismiss()
                pendingNetworkChange = nil
                pendingDiffAskAgent = nil
                isTerminalFocused = false
                cancelActiveTerminalPinchGesture()
                cancelActiveTerminalTrackpadGesture()
                updateTerminalPinchRecognizerState()
                updateTerminalTrackpadRecognizerState()
                AudioSessionManager.shared.setActive(false, for: audioSessionInstanceID)
                KeepAwakeManager.shared.handleLogout(
                    ownerID: audioSessionInstanceID,
                    profileID: activeProfileID
                )
                syncNativeDockAttribute(visible: false)
                syncTerminalMacroBarAttribute(visible: false)
            }
            RemotePushManager.shared.setAuthenticated(authenticated, for: activeProfile)
            SharedContainerCoordinator.shared.setAuthenticated(authenticated, for: activeProfile)
            LiveActivityManager.shared.setAuthenticated(authenticated, for: activeProfile)
            SpokenCueService.shared.setAuthenticated(authenticated)
            WatchConnectivityBridge.shared.handleAuthenticatedChanged(
                authenticated,
                for: activeProfile,
                isLocked: isCurrentlyLocked
            )
            if authenticated {
                SpotlightIndexManager.shared.handleLogin(for: activeProfile, isLocked: isCurrentlyLocked)
                CommandPaletteStore.shared.handleLogin(for: activeProfile)
                OfflineNotesStore.shared.handleLogin(for: activeProfile)
                if let profile = activeProfile, !isCurrentlyLocked {
                    Task { @MainActor [weak self] in
                        guard let self, !self.isTornDown else { return }
                        await OfflineNotesStore.shared.flushStudySyncQueue(
                            for: profile,
                            isLocked: self.isCurrentlyLocked
                        )
                    }
                }
            } else {
                pendingSpotlightResyncReason = nil
                pendingCommandPaletteResyncReason = nil
                pendingOfflineNotesResyncReason = nil
                dropTargetController?.cancelActiveDrop()
                SpotlightIndexManager.shared.handleLogout(for: activeProfile)
                CommandPaletteStore.shared.handleLogout(for: activeProfile)
                OfflineNotesStore.shared.handleLogout(for: activeProfile)
                if let profile = activeProfile {
                    NativeNotesTreePreferences.shared.wipeServer(serverID: profile.id)
                    UserDefaultsLastUsedHostStore.shared.clearHostID(forServerID: profile.id)
                } else {
                    NativeNotesTreePreferences.shared.wipeAll()
                    UserDefaultsLastUsedHostStore.shared.clearAll()
                }
            }

        case .openNativeInkSheet(let request):
            presentNativeInkSheet(request)

        case .openNativePdfInk(let request):
            presentNativePdfInk(request)

        case .syncLiveActivity(let request):
            LiveActivityManager.shared.sync(request, profile: activeProfile)

        case .endLiveActivity(let request):
            LiveActivityManager.shared.end(request, profile: activeProfile)
            let resolvedHostLabel = resolveCachedHostLabel(hostID: request.hostID)
            switch (request.activityKind, request.phase) {
            case (.agent, .completed):
                SpokenCueService.shared.announce(
                    SpokenCueRequest(kind: .agentFinished, hostLabel: resolvedHostLabel),
                    isLocked: isCurrentlyLocked
                )
            case (.ci, .failed):
                SpokenCueService.shared.announce(
                    SpokenCueRequest(kind: .buildFailed),
                    isLocked: isCurrentlyLocked
                )
            case (.ci, .passed):
                SpokenCueService.shared.announce(
                    SpokenCueRequest(kind: .buildPassed),
                    isLocked: isCurrentlyLocked
                )
            default:
                break
            }

        case .openDocumentScanner(let request):
            presentDocumentScanner(request)

        case .openLiveTextScanner(let request):
            presentLiveTextScanner(request)

        case .setPiPMonitor(let active):
            guard !isPresentedAsSheet else { return }
            PiPStatusMonitor.shared.setLocked(isCurrentlyLocked)
            _ = PiPStatusMonitor.shared.setOptedIn(active)

        case .syncPiPStatus(let payload):
            guard !isPresentedAsSheet else { return }
            PiPStatusMonitor.shared.setLocked(isCurrentlyLocked)
            if payload.hasMonitorableActivity {
                PiPStatusMonitor.shared.setAuthenticated(true)
            }
            PiPStatusMonitor.shared.applyStatus(payload)

        case .syncSpotlightItems(let request):
            SpotlightIndexManager.shared.syncWebItems(
                request,
                for: activeProfile,
                isLocked: isCurrentlyLocked
            )

        case .haptic(let style):
            HapticsManager.shared.trigger(style, isLocked: isCurrentlyLocked)

        case .setSwipeBackEnabled(let enabled):
            setSwipeBackEnabled(enabled)

        case .setThemeSurface(let payload):
            applyThemeSurface(payload)
            if !shellState.hasFinishedInitialPaint {
                revealAfterFirstPaint()
            }

        case .syncNavState(let payload):
            chromeStore?.applyNavState(payload)
            if !isPresentedAsSheet {
                if payload.showDock || payload.routeKind != .other || payload.pendingApprovals > 0 || payload.runningAgents > 0 {
                    PiPStatusMonitor.shared.setAuthenticated(true)
                }
                PiPStatusMonitor.shared.applyNavCounts(
                    runningAgents: payload.runningAgents,
                    pendingApprovals: payload.pendingApprovals
                )
                if let profileID = activeProfileID {
                    onNavStateSynced?(profileID, originGuard?.allowedOrigin, payload, isWebAuthenticated)
                }
            }
            updateTerminalPinchRecognizerState()
            updateTerminalTrackpadRecognizerState()

        case .showApprovalBanner(let payload):
            chromeStore?.applyShowApprovalBanner(payload)
            let bannerHostLabel = resolveCachedHostLabel(hostID: payload.hostId)
            SpokenCueService.shared.announce(
                SpokenCueRequest(kind: .approvalNeeded, hostLabel: bannerHostLabel),
                isLocked: isCurrentlyLocked
            )
            WatchConnectivityBridge.shared.handleApprovalBannerShown(
                payload,
                for: activeProfile,
                isLocked: isCurrentlyLocked
            )

        case .dismissApprovalBanner(let payload):
            chromeStore?.applyDismissApprovalBanner(payload)
            WatchConnectivityBridge.shared.handleApprovalBannerDismissed(
                approvalID: payload.approvalId,
                isLocked: isCurrentlyLocked
            )

        case .syncVoiceState(let payload):
            chromeStore?.applyVoiceState(payload)

        case .showToast(let payload):
            toastPresenter?.show(payload, isLocked: isCurrentlyLocked)

        case .setWindowTitle(let payload):
            windowTitleState.apply(payload)
            applyWindowSceneTitle()

        case .setKeepAwake(let active):
            KeepAwakeManager.shared.setWebLease(
                active,
                for: audioSessionInstanceID,
                profileID: activeProfileID
            )

        case .openQuickLook(let request):
            presentQuickLook(request)

        case .syncCommandPaletteIndex(let request):
            CommandPaletteStore.shared.syncWebItems(
                request,
                for: activeProfile,
                isLocked: isCurrentlyLocked
            )

        case .syncOfflineNote(let request):
            OfflineNotesStore.shared.receiveOfflineNote(
                request,
                for: activeProfile,
                isLocked: isCurrentlyLocked
            )

        case .openVoiceMode(let request):
            guard !isCurrentlyLocked else { return }
            let fallbackHost = request.hostLabel ?? activeProfile?.name
            _ = chromeStore?.openVoiceMode(mode: request.mode, hostLabel: fallbackHost)

        case .announceStatusCue(let request):
            SpokenCueService.shared.announce(request, isLocked: isCurrentlyLocked)

        case .openAttentionInbox(let request):
            guard AppLockPolicy.allowsAttentionInboxPresentation(isLocked: isCurrentlyLocked) else {
                return
            }
            onOpenAttentionInbox?(request.section)

        case .openDiffViewer(let request):
            guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: isCurrentlyLocked) else {
                return
            }
            onOpenDiffViewer?(request)

        case .setTerminalTrackpadMode(let request):
            if request.enabled {
                guard AppLockPolicy.allowsTerminalTrackpad(isLocked: isCurrentlyLocked) else {
                    return
                }
                chromeStore?.setTerminalTrackpad(enabled: true, mode: request.mode)
            } else {
                chromeStore?.setTerminalTrackpad(enabled: false, mode: request.mode)
            }
            updateTerminalTrackpadRecognizerState()
        }
    }

    private func resolveCachedHostLabel(hostID: String?) -> String? {
        guard let hostID, !hostID.isEmpty, let profileID = activeProfileID else {
            return nil
        }
        guard let hints = SharedContainerCoordinator.shared.hintsStore.load(forProfileID: profileID) else {
            return nil
        }
        if let matched = hints.hosts.first(where: { $0.id == hostID }) {
            return SpokenCuePolicy.validateHostLabel(matched.label)
        }
        return nil
    }

    private func applyWindowSceneTitle() {
        let effective = AppLockPolicy.effectiveWindowTitle(
            windowTitleState.effective,
            isLocked: isCurrentlyLocked
        )
        let published: WindowTitlePayload? = isCurrentlyLocked ? nil : windowTitleState.effective
        if shellState.windowTitle != published {
            shellState.windowTitle = published
        }
        guard !isPresentedAsSheet else { return }
        guard let scene = view.window?.windowScene else { return }
        scene.title = effective.title
        scene.subtitle = effective.subtitle ?? ""
    }

    private func applyThemeSurface(_ payload: ThemeSurfacePayload) {
        let changed = currentThemeSurface != payload
        currentThemeSurface = payload
        if shellState.themeSurface != payload {
            shellState.themeSurface = payload
        }
        let color = UIColor(
            red: CGFloat(payload.rgb.redUnit),
            green: CGFloat(payload.rgb.greenUnit),
            blue: CGFloat(payload.rgb.blueUnit),
            alpha: 1.0
        )
        view.backgroundColor = color
        webView.backgroundColor = color
        webView.underPageBackgroundColor = color
        webView.scrollView.backgroundColor = color
        if changed {
            setNeedsStatusBarAppearanceUpdate()
        }
    }

    private func scheduleCommittedFallbackReveal() {
        guard !shellState.hasFinishedInitialPaint, initialPaintRevealTask == nil else { return }
        initialPaintRevealTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 6_000_000_000)
            guard !Task.isCancelled, let self, !self.isTornDown else { return }
            self.shellState.hasFinishedInitialPaint = true
            self.initialPaintRevealTask = nil
        }
    }

    private func revealAfterFirstPaint() {
        guard !shellState.hasFinishedInitialPaint else { return }
        initialPaintRevealTask?.cancel()
        initialPaintRevealTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let ceiling = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 220_000_000)
                guard !Task.isCancelled, let self, !self.isTornDown else { return }
                self.shellState.hasFinishedInitialPaint = true
            }
            defer {
                ceiling.cancel()
                self.initialPaintRevealTask = nil
            }
            _ = try? await self.webView.callAsyncJavaScript(
                "return await new Promise(function(resolve){ if (typeof requestAnimationFrame === 'function') { requestAnimationFrame(function(){ resolve(true); }); } else { resolve(true); } });",
                arguments: [:],
                in: nil,
                contentWorld: .page
            )
            guard !Task.isCancelled, !self.isTornDown else { return }
            self.shellState.hasFinishedInitialPaint = true
        }
    }

    private func scheduleAssetPrefetchIfEligible() {
        guard !isTornDown,
              let originGuard,
              let currentURL = webView.url,
              originGuard.isAllowed(url: currentURL, isMainFrame: true),
              !currentURL.path.hasPrefix("/code"),
              let snapshotScript = WebCacheManager.makeAssetTagsSnapshotScript(
                  allowedOrigin: originGuard.allowedOrigin
              ) else {
            return
        }
        let signature = "\(originGuard.allowedOrigin.serialized)|\(currentURL.path)"
        guard lastPrefetchedSignature != signature else { return }
        lastPrefetchedSignature = signature

        Task { @MainActor [weak self] in
            guard let self, !self.isTornDown else { return }
            guard let html = try? await self.webView.evaluateJavaScript(snapshotScript) as? String,
                  !html.isEmpty else {
                return
            }
            WebCacheManager.shared.warmAssets(
                fromHTML: html,
                baseURL: currentURL,
                originGuard: originGuard
            )
        }
    }

    private var isSwipeBackURLAllowed: Bool {
        guard let url = webView.url,
              originGuard?.isAllowed(url: url, isMainFrame: true) == true,
              !url.path.hasPrefix("/code") else {
            return false
        }
        return true
    }

    private var shouldSwipeBackRecognizerBeEnabled: Bool {
        swipeBackEnabled
            && !isCurrentlyLocked
            && !isTornDown
            && isSwipeBackURLAllowed
    }

    private var canSwipeBackNow: Bool {
        shouldSwipeBackRecognizerBeEnabled
            && AppLockPolicy.allows(.bridgeAction, isLocked: isCurrentlyLocked)
            && presentedViewController == nil
    }

    private func setSwipeBackEnabled(_ enabled: Bool) {
        if enabled {
            guard !isCurrentlyLocked,
                  AppLockPolicy.allows(bridgeMessage: .setSwipeBackEnabled(true), isLocked: isCurrentlyLocked),
                  isSwipeBackURLAllowed else {
                swipeBackEnabled = false
                cancelActiveSwipeBackGesture()
                updateSwipeBackRecognizerState()
                return
            }
            swipeBackEnabled = true
        } else {
            swipeBackEnabled = false
            cancelActiveSwipeBackGesture()
        }
        updateSwipeBackRecognizerState()
    }

    private func updateSwipeBackRecognizerState() {
        swipeBackGestureRecognizer?.isEnabled = shouldSwipeBackRecognizerBeEnabled
    }

    private var shouldTerminalPinchBeEnabled: Bool {
        let onTerminalRoute = chromeStore?.dock.nav.routeKind == .terminal
        return (isTerminalFocused || onTerminalRoute)
            && !isCurrentlyLocked
            && !isTornDown
            && isSwipeBackURLAllowed
    }

    private var canTerminalPinchNow: Bool {
        shouldTerminalPinchBeEnabled
            && AppLockPolicy.allows(.bridgeAction, isLocked: isCurrentlyLocked)
            && presentedViewController == nil
    }

    private func installTerminalPinchGesture() {
        let recognizer = UIPinchGestureRecognizer(
            target: self,
            action: #selector(handleTerminalPinch(_:))
        )
        recognizer.cancelsTouchesInView = true
        recognizer.delegate = self
        recognizer.isEnabled = false
        view.addGestureRecognizer(recognizer)
        terminalPinchGestureRecognizer = recognizer
    }

    private func updateTerminalPinchRecognizerState() {
        let enabled = shouldTerminalPinchBeEnabled
        if !enabled {
            terminalPinchQuantizer.end()
        }
        terminalPinchGestureRecognizer?.isEnabled = enabled
    }

    private func cancelActiveTerminalPinchGesture() {
        terminalPinchQuantizer.end()
        if let recognizer = terminalPinchGestureRecognizer, recognizer.isEnabled {
            recognizer.isEnabled = false
            recognizer.isEnabled = shouldTerminalPinchBeEnabled
        }
    }

    @objc private func handleTerminalPinch(_ recognizer: UIPinchGestureRecognizer) {
        guard canTerminalPinchNow else {
            cancelActiveTerminalPinchGesture()
            return
        }
        switch recognizer.state {
        case .began:
            terminalPinchQuantizer.begin()
        case .changed:
            let steps = terminalPinchQuantizer.update(scale: Double(recognizer.scale))
            for delta in steps {
                guard canTerminalPinchNow else { break }
                HapticsManager.shared.trigger(.selection, isLocked: isCurrentlyLocked)
                NativeBridgeHandler.dispatchTerminalZoom(
                    TerminalZoomEventPayload(delta: delta),
                    to: webView,
                    originGuard: originGuard
                )
            }
        case .ended, .cancelled, .failed:
            terminalPinchQuantizer.end()
        default:
            break
        }
    }

    // MARK: - Native PTY Touch Trackpad Mode (PA-362)

    private var shouldTerminalTrackpadBeEnabled: Bool {
        let onTerminalRoute = chromeStore?.dock.nav.routeKind == .terminal
        let enabled = chromeStore?.terminalTrackpadEnabled == true
        return onTerminalRoute
            && enabled
            && !isCurrentlyLocked
            && !isTornDown
            && isSwipeBackURLAllowed
    }

    private var canTerminalTrackpadNow: Bool {
        shouldTerminalTrackpadBeEnabled
            && AppLockPolicy.allowsTerminalTrackpad(isLocked: isCurrentlyLocked)
            && presentedViewController == nil
    }

    private func installTerminalTrackpadGesture() {
        let recognizer = UIPanGestureRecognizer(
            target: self,
            action: #selector(handleTerminalTrackpadPan(_:))
        )
        recognizer.minimumNumberOfTouches = 1
        recognizer.maximumNumberOfTouches = 1
        recognizer.cancelsTouchesInView = true
        recognizer.delegate = self
        recognizer.isEnabled = false
        view.addGestureRecognizer(recognizer)
        terminalTrackpadPanGestureRecognizer = recognizer
    }

    private func updateTerminalTrackpadRecognizerState() {
        let enabled = shouldTerminalTrackpadBeEnabled
        if !enabled {
            terminalTrackpadQuantizer.end()
            terminalTrackpadLastTranslation = .zero
        } else if let mode = chromeStore?.terminalTrackpadMode {
            terminalTrackpadQuantizer.setMode(mode)
        }
        terminalTrackpadPanGestureRecognizer?.isEnabled = enabled
    }

    private func cancelActiveTerminalTrackpadGesture() {
        terminalTrackpadQuantizer.end()
        terminalTrackpadLastTranslation = .zero
        if let recognizer = terminalTrackpadPanGestureRecognizer, recognizer.isEnabled {
            recognizer.isEnabled = false
            recognizer.isEnabled = shouldTerminalTrackpadBeEnabled
        }
    }

    @objc private func handleTerminalTrackpadPan(_ recognizer: UIPanGestureRecognizer) {
        guard canTerminalTrackpadNow else {
            cancelActiveTerminalTrackpadGesture()
            return
        }
        let currentMode = chromeStore?.terminalTrackpadMode ?? .arrows
        switch recognizer.state {
        case .began:
            terminalTrackpadLastTranslation = .zero
            terminalTrackpadQuantizer.begin(mode: currentMode)
        case .changed:
            let translation = recognizer.translation(in: view)
            let dx = Double(translation.x - terminalTrackpadLastTranslation.x)
            let dy = Double(translation.y - terminalTrackpadLastTranslation.y)
            terminalTrackpadLastTranslation = translation
            terminalTrackpadQuantizer.setMode(currentMode)
            let steps = terminalTrackpadQuantizer.update(deltaX: dx, deltaY: dy)
            for step in steps {
                guard canTerminalTrackpadNow else { break }
                HapticsManager.shared.trigger(.selection, isLocked: isCurrentlyLocked)
                NativeBridgeHandler.dispatchNativeKey(
                    step.nativeKeyPayload,
                    to: webView,
                    originGuard: originGuard
                )
            }
        case .ended, .cancelled, .failed:
            terminalTrackpadQuantizer.end()
            terminalTrackpadLastTranslation = .zero
        default:
            break
        }
    }

    private var isDropAllowedNow: Bool {
        !isCurrentlyLocked
            && !isTornDown
            && presentedViewController == nil
            && shellState.loadError == nil
            && AppLockPolicy.allows(.bridgeAction, isLocked: isCurrentlyLocked)
            && isSwipeBackURLAllowed
    }

    private func installDropInteraction() {
        let controller = DropTargetController(
            isAllowedProvider: { [weak self] in self?.isDropAllowedNow ?? false },
            onDropValidated: { [weak self] batch in
                self?.handleValidatedDrop(batch)
            }
        )
        controller.install(on: view)
        dropTargetController = controller
    }

    private func handleValidatedDrop(_ batch: ValidatedDropBatch) {
        guard isDropAllowedNow else { return }
        if !batch.isEmpty {
            HapticsManager.shared.trigger(.light, isLocked: isCurrentlyLocked)
            NativeBridgeHandler.dispatchNativeDrop(
                batch.eventPayload,
                to: webView,
                originGuard: originGuard
            )
        }
        if let warning = batch.warningMessage {
            toastPresenter?.show(
                NativeToastPayload(kind: .info, message: warning),
                isLocked: isCurrentlyLocked
            )
        }
    }

    private func installSwipeBackGesture() {
        // Keep WKWebView's built-in back/forward gesture disabled globally so WebKit
        // never steals Notes sidebar swipes, Ink strokes, or xterm.js touches.
        webView.allowsBackForwardNavigationGestures = false

        let recognizer = UIScreenEdgePanGestureRecognizer(
            target: self,
            action: #selector(handleEdgeSwipeBack(_:))
        )
        recognizer.edges = .left
        recognizer.cancelsTouchesInView = true
        recognizer.delegate = self
        recognizer.isEnabled = false
        view.addGestureRecognizer(recognizer)
        webView.scrollView.panGestureRecognizer.require(toFail: recognizer)
        swipeBackGestureRecognizer = recognizer

        swipeBackIndicator.isHidden = true
        view.addSubview(swipeBackIndicator)
    }

    private func cancelActiveSwipeBackGesture() {
        swipeBackDidTriggerThresholdHaptic = false
        if let recognizer = swipeBackGestureRecognizer, recognizer.isEnabled {
            recognizer.isEnabled = false
            recognizer.isEnabled = shouldSwipeBackRecognizerBeEnabled
        }
        swipeBackIndicator.hide(animated: false)
    }

    @objc private func handleEdgeSwipeBack(_ recognizer: UIScreenEdgePanGestureRecognizer) {
        guard canSwipeBackNow else {
            cancelActiveSwipeBackGesture()
            return
        }

        let commitThreshold: CGFloat = 68
        let hysteresisThreshold: CGFloat = 50
        let flickVelocityThreshold: CGFloat = 500
        let flickMinTranslation: CGFloat = 24

        let translation = recognizer.translation(in: view)
        let velocity = recognizer.velocity(in: view)
        let location = recognizer.location(in: view)
        let clampedX = max(0, translation.x)
        let progress = min(1, clampedX / commitThreshold)

        let minY = view.safeAreaInsets.top + 48
        let maxY = max(minY + 1, view.bounds.height - view.safeAreaInsets.bottom - 48)
        let clampedY = min(max(location.y, minY), maxY)

        switch recognizer.state {
        case .began:
            swipeBackDidTriggerThresholdHaptic = false
            swipeBackIndicator.update(progress: progress, centerY: clampedY, committed: false)

        case .changed:
            if !swipeBackDidTriggerThresholdHaptic && clampedX >= commitThreshold {
                swipeBackDidTriggerThresholdHaptic = true
                HapticsManager.shared.trigger(.light, isLocked: isCurrentlyLocked)
            } else if swipeBackDidTriggerThresholdHaptic && clampedX < hysteresisThreshold {
                swipeBackDidTriggerThresholdHaptic = false
            }
            swipeBackIndicator.update(
                progress: progress,
                centerY: clampedY,
                committed: swipeBackDidTriggerThresholdHaptic
            )

        case .ended:
            let shouldCommit = clampedX >= commitThreshold
                || (velocity.x >= flickVelocityThreshold && clampedX >= flickMinTranslation)
            if shouldCommit && canSwipeBackNow {
                if !swipeBackDidTriggerThresholdHaptic {
                    HapticsManager.shared.trigger(.light, isLocked: isCurrentlyLocked)
                }
                NativeBridgeHandler.dispatchNavigate(
                    NativeNavigateEventPayload(route: "", action: "back"),
                    to: webView,
                    originGuard: originGuard
                )
            }
            swipeBackDidTriggerThresholdHaptic = false
            swipeBackIndicator.hide(animated: !UIAccessibility.isReduceMotionEnabled)

        case .cancelled, .failed:
            swipeBackDidTriggerThresholdHaptic = false
            swipeBackIndicator.hide(animated: !UIAccessibility.isReduceMotionEnabled)

        default:
            break
        }
    }

    private func presentDocumentScanner(_ request: DocumentScanRequest) {
        guard AppLockPolicy.allows(.modalPresentation, isLocked: isCurrentlyLocked),
              AppLockPolicy.allows(.mediaCapture, isLocked: isCurrentlyLocked) else {
            NativeBridgeHandler.dispatchNativeScanResult(
                .cancelled(requestId: request.requestId, reason: .locked),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        guard DocumentScannerPresenter.isSupportedOnCurrentDevice else {
            NativeBridgeHandler.dispatchNativeScanResult(
                .cancelled(requestId: request.requestId, reason: .unavailable),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        guard activeScanRequestID == nil,
              activeLiveTextRequestID == nil,
              activeInkRequestID == nil,
              activeQuickLookRequestID == nil,
              activePdfInkRequestID == nil,
              presentedViewController == nil,
              !isTornDown else {
            NativeBridgeHandler.dispatchNativeScanResult(
                .cancelled(requestId: request.requestId, reason: .busy),
                to: webView,
                originGuard: originGuard
            )
            return
        }

        let requestID = request.requestId
        activeScanRequestID = requestID
        presentedScannerController = DocumentScannerPresenter.present(
            request: request,
            from: self
        ) { [weak self] result in
            guard let self else { return }
            guard self.activeScanRequestID == requestID, !self.isTornDown else { return }
            self.activeScanRequestID = nil
            self.presentedScannerController = nil
            NativeBridgeHandler.dispatchNativeScanResult(
                result,
                to: self.webView,
                originGuard: self.originGuard
            )
        }
    }

    private func dismissActiveDocumentScanner(notifyWeb: Bool) {
        let requestID = activeScanRequestID
        activeScanRequestID = nil
        if let controller = presentedScannerController {
            presentedScannerController = nil
            controller.dismiss(animated: false)
        }
        if notifyWeb, let requestID {
            NativeBridgeHandler.dispatchNativeScanResult(
                .cancelled(requestId: requestID, reason: .dismissed),
                to: webView,
                originGuard: originGuard
            )
        }
    }

    private func presentLiveTextScanner(_ request: LiveTextScanRequest) {
        guard AppLockPolicy.allowsLiveTextScanner(isLocked: isCurrentlyLocked) else {
            NativeBridgeHandler.dispatchNativeLiveTextResult(
                .cancelled(requestId: request.requestId, reason: .locked),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        guard LiveTextScannerPresenter.isDeviceSupported else {
            NativeBridgeHandler.dispatchNativeLiveTextResult(
                .cancelled(requestId: request.requestId, reason: .unavailable),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        let authStatus = LiveTextScannerPresenter.currentCameraAuthorizationStatus()
        if authStatus == .denied || authStatus == .restricted {
            NativeBridgeHandler.dispatchNativeLiveTextResult(
                .cancelled(requestId: request.requestId, reason: .denied),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        guard activeLiveTextRequestID == nil,
              activeScanRequestID == nil,
              activeInkRequestID == nil,
              activeQuickLookRequestID == nil,
              activePdfInkRequestID == nil,
              presentedViewController == nil,
              !isTornDown else {
            NativeBridgeHandler.dispatchNativeLiveTextResult(
                .cancelled(requestId: request.requestId, reason: .busy),
                to: webView,
                originGuard: originGuard
            )
            return
        }

        let requestID = request.requestId
        activeLiveTextRequestID = requestID

        if authStatus == .authorized {
            presentAuthorizedLiveTextScanner(request, cameraAccessGranted: true)
            return
        }

        // Fresh install (`.notDetermined`): request camera permission off-main, then
        // re-check App Lock, request ID ownership, busy state, and VisionKit availability
        // before presenting the viewfinder.
        liveTextAuthorizationTask?.cancel()
        liveTextAuthorizationTask = Task { @MainActor [weak self] in
            let granted = await LiveTextScannerPresenter.requestCameraAccess()
            guard let self else { return }
            self.liveTextAuthorizationTask = nil
            self.presentAuthorizedLiveTextScanner(request, cameraAccessGranted: granted)
        }
    }

    private func presentAuthorizedLiveTextScanner(
        _ request: LiveTextScanRequest,
        cameraAccessGranted: Bool
    ) {
        let requestID = request.requestId
        let decision = LiveTextScannerPolicy.evaluatePostAuthorization(
            isTornDown: isTornDown,
            activeRequestID: activeLiveTextRequestID,
            expectedRequestID: requestID,
            isLocked: isCurrentlyLocked,
            isBusyWithOtherModal: activeScanRequestID != nil
                || activeInkRequestID != nil
                || activeQuickLookRequestID != nil
                || activePdfInkRequestID != nil
                || presentedViewController != nil,
            cameraAccessGranted: cameraAccessGranted,
            isScannerAvailable: LiveTextScannerPresenter.isAvailableNow
        )

        switch decision {
        case .dropStale:
            return
        case .cancel(let reason):
            activeLiveTextRequestID = nil
            NativeBridgeHandler.dispatchNativeLiveTextResult(
                .cancelled(requestId: requestID, reason: reason),
                to: webView,
                originGuard: originGuard
            )
        case .present:
            presentedLiveTextController = LiveTextScannerPresenter.present(
                request: request,
                from: self
            ) { [weak self] result in
                guard let self else { return }
                guard self.activeLiveTextRequestID == requestID, !self.isTornDown else { return }
                self.activeLiveTextRequestID = nil
                self.presentedLiveTextController = nil
                NativeBridgeHandler.dispatchNativeLiveTextResult(
                    result,
                    to: self.webView,
                    originGuard: self.originGuard
                )
            }
        }
    }

    private func dismissActiveLiveTextScanner(notifyReason: LiveTextScanCancelReason?) {
        liveTextAuthorizationTask?.cancel()
        liveTextAuthorizationTask = nil
        let requestID = activeLiveTextRequestID
        activeLiveTextRequestID = nil
        if let controller = presentedLiveTextController {
            presentedLiveTextController = nil
            if let modal = controller as? LockDismissibleModal {
                modal.prepareForLockDismissal()
            }
            controller.dismiss(animated: false)
        }
        if let notifyReason, let requestID {
            NativeBridgeHandler.dispatchNativeLiveTextResult(
                .cancelled(requestId: requestID, reason: notifyReason),
                to: webView,
                originGuard: originGuard
            )
        }
    }

    private func presentNativeInkSheet(_ request: NativeInkRequest) {
        guard AppLockPolicy.allows(.modalPresentation, isLocked: isCurrentlyLocked) else {
            NativeBridgeHandler.dispatchNativeInkResult(
                .cancelled(requestId: request.requestId, reason: .dismissed),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        guard NativeInkSheetPresenter.isSupportedOnCurrentDevice else {
            NativeBridgeHandler.dispatchNativeInkResult(
                .cancelled(requestId: request.requestId, reason: .unavailable),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        guard activeInkRequestID == nil,
              activeScanRequestID == nil,
              activeLiveTextRequestID == nil,
              activeQuickLookRequestID == nil,
              activePdfInkRequestID == nil,
              presentedViewController == nil,
              !isTornDown else {
            NativeBridgeHandler.dispatchNativeInkResult(
                .cancelled(requestId: request.requestId, reason: .busy),
                to: webView,
                originGuard: originGuard
            )
            return
        }

        let requestID = request.requestId
        activeInkRequestID = requestID
        presentedInkController = NativeInkSheetPresenter.present(
            request: request,
            from: self
        ) { [weak self] result in
            guard let self else { return }
            guard self.activeInkRequestID == requestID, !self.isTornDown else { return }
            self.activeInkRequestID = nil
            self.presentedInkController = nil
            NativeBridgeHandler.dispatchNativeInkResult(
                result,
                to: self.webView,
                originGuard: self.originGuard
            )
        }
    }

    private func dismissActiveInkSheet(notifyWeb: Bool) {
        let requestID = activeInkRequestID
        activeInkRequestID = nil
        if let controller = presentedInkController {
            presentedInkController = nil
            controller.dismiss(animated: false)
        }
        if notifyWeb, let requestID {
            NativeBridgeHandler.dispatchNativeInkResult(
                .cancelled(requestId: requestID, reason: .dismissed),
                to: webView,
                originGuard: originGuard
            )
        }
    }

    private func presentQuickLook(_ request: QuickLookRequest) {
        guard AppLockPolicy.allows(.modalPresentation, isLocked: isCurrentlyLocked) else {
            NativeBridgeHandler.dispatchNativeQuickLookResult(
                .cancelled(requestId: request.requestId, reason: .locked),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        guard QuickLookPresenter.isSupportedOnCurrentDevice else {
            NativeBridgeHandler.dispatchNativeQuickLookResult(
                .cancelled(requestId: request.requestId, reason: .unavailable),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        guard let originGuard else {
            NativeBridgeHandler.dispatchNativeQuickLookResult(
                .cancelled(requestId: request.requestId, reason: .unauthorizedOrigin),
                to: webView,
                originGuard: nil
            )
            return
        }
        guard activeQuickLookRequestID == nil,
              activeScanRequestID == nil,
              activeLiveTextRequestID == nil,
              activeInkRequestID == nil,
              activePdfInkRequestID == nil,
              presentedViewController == nil,
              !isTornDown else {
            NativeBridgeHandler.dispatchNativeQuickLookResult(
                .cancelled(requestId: request.requestId, reason: .busy),
                to: webView,
                originGuard: originGuard
            )
            return
        }

        let requestID = request.requestId
        activeQuickLookRequestID = requestID
        activeQuickLookHandle = QuickLookPresenter.present(
            request: request,
            originGuard: originGuard,
            isLockedProvider: { [weak self] in self?.isCurrentlyLocked ?? true },
            from: self
        ) { [weak self] result in
            guard let self else { return }
            guard self.activeQuickLookRequestID == requestID, !self.isTornDown else { return }
            self.activeQuickLookRequestID = nil
            self.activeQuickLookHandle = nil
            NativeBridgeHandler.dispatchNativeQuickLookResult(
                result,
                to: self.webView,
                originGuard: self.originGuard
            )
        }
    }

    private func dismissActiveQuickLook(notifyReason: QuickLookCancelReason?) {
        let requestID = activeQuickLookRequestID
        let handle = activeQuickLookHandle
        activeQuickLookRequestID = nil
        activeQuickLookHandle = nil
        if let handle {
            handle.cancelAndDismiss(notifyReason: nil)
        }
        if let notifyReason, let requestID {
            NativeBridgeHandler.dispatchNativeQuickLookResult(
                .cancelled(requestId: requestID, reason: notifyReason),
                to: webView,
                originGuard: originGuard
            )
        }
    }

    private func presentNativePdfInk(_ request: NativePdfInkRequest) {
        guard AppLockPolicy.allowsNativePdfInkPresentation(isLocked: isCurrentlyLocked) else {
            NativeBridgeHandler.dispatchNativePdfInkResult(
                .cancelled(requestId: request.requestId, reason: .locked),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        guard NativePdfInkPresenter.isSupportedOnCurrentDevice else {
            NativeBridgeHandler.dispatchNativePdfInkResult(
                .cancelled(requestId: request.requestId, reason: .unavailable),
                to: webView,
                originGuard: originGuard
            )
            return
        }
        guard let originGuard else {
            NativeBridgeHandler.dispatchNativePdfInkResult(
                .cancelled(requestId: request.requestId, reason: .unauthorizedOrigin),
                to: webView,
                originGuard: nil
            )
            return
        }
        guard activePdfInkRequestID == nil,
              activeQuickLookRequestID == nil,
              activeScanRequestID == nil,
              activeLiveTextRequestID == nil,
              activeInkRequestID == nil,
              presentedViewController == nil,
              !isTornDown else {
            NativeBridgeHandler.dispatchNativePdfInkResult(
                .cancelled(requestId: request.requestId, reason: .busy),
                to: webView,
                originGuard: originGuard
            )
            return
        }

        let requestID = request.requestId
        activePdfInkRequestID = requestID
        activePdfInkHandle = NativePdfInkPresenter.present(
            request: request,
            originGuard: originGuard,
            isLockedProvider: { [weak self] in self?.isCurrentlyLocked ?? true },
            from: self
        ) { [weak self] result in
            guard let self else { return }
            guard self.activePdfInkRequestID == requestID, !self.isTornDown else { return }
            self.activePdfInkRequestID = nil
            self.activePdfInkHandle = nil
            NativeBridgeHandler.dispatchNativePdfInkResult(
                result,
                to: self.webView,
                originGuard: self.originGuard
            )
        }
    }

    private func dismissActivePdfInk(notifyReason: NativePdfInkCancelReason?) {
        let requestID = activePdfInkRequestID
        let handle = activePdfInkHandle
        activePdfInkRequestID = nil
        activePdfInkHandle = nil
        if let handle {
            handle.cancelAndDismiss(notifyReason: nil)
        }
        if let notifyReason, let requestID {
            NativeBridgeHandler.dispatchNativePdfInkResult(
                .cancelled(requestId: requestID, reason: notifyReason),
                to: webView,
                originGuard: originGuard
            )
        }
    }

    private func installBridgeUserScript() {
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        guard let origin = originGuard?.allowedOrigin,
              let script = NativeBridgeHandler.makeUserScript(
                  allowedOrigin: origin,
                  serverId: activeProfileID?.uuidString.lowercased()
              ) else {
            return
        }
        controller.addUserScript(script)
    }

    private func installObservations() {
        progressObservation = webView.observe(\.estimatedProgress, options: [.new]) { [weak self] _, _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.shellState.estimatedProgress = self.webView.estimatedProgress
            }
        }
        loadingObservation = webView.observe(\.isLoading, options: [.new]) { [weak self] _, _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.shellState.isLoading = self.webView.isLoading
            }
        }
        urlObservation = webView.observe(\.url, options: [.new]) { [weak self] _, _ in
            Task { @MainActor [weak self] in
                guard let self, self.shellState.hasLoadedOnce, let url = self.webView.url else { return }
                self.shellState.currentURL = url
                if self.originGuard?.isAllowed(url: url, isMainFrame: true) != true || url.path.hasPrefix("/code") {
                    self.setSwipeBackEnabled(false)
                    self.isTerminalFocused = false
                    self.chromeStore?.setTerminalTrackpad(enabled: false)
                    self.updateTerminalPinchRecognizerState()
                    self.updateTerminalTrackpadRecognizerState()
                    self.windowTitleState.resetForServerSwitch()
                    self.applyWindowSceneTitle()
                    self.applyThemeSurface(.defaultLight)
                    self.syncNativeDockAttribute(visible: false)
                    self.syncTerminalMacroBarAttribute(visible: false)
                    if !self.isPresentedAsSheet {
                        self.handoffManager.updateRoute(profile: self.activeProfile, currentURL: nil)
                    }
                } else {
                    self.updateSwipeBackRecognizerState()
                    self.updateTerminalPinchRecognizerState()
                    self.updateTerminalTrackpadRecognizerState()
                    if !self.isPresentedAsSheet {
                        self.handoffManager.updateRoute(profile: self.activeProfile, currentURL: url)
                    }
                }
                if let profileID = self.activeProfileID,
                   self.originGuard?.isSameOriginNavigation(url: url) == true {
                    self.lastRouteStore.record(url: url, for: profileID)
                }
            }
        }
        keyboardObserver = NotificationCenter.default.addObserver(
            forName: UIResponder.keyboardWillShowNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.webView.suppressInputAssistant else { return }
                self.webView.applyInputAssistantSuppression()
            }
        }
        spotlightResyncObserver = NotificationCenter.default.addObserver(
            forName: SpotlightIndexManager.resyncRequestedNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let rawReason = notification.userInfo?[SpotlightIndexManager.resyncReasonUserInfoKey] as? String
            Task { @MainActor [weak self] in
                self?.handleSpotlightResyncRequested(rawReason: rawReason)
            }
        }
        commandPaletteResyncObserver = NotificationCenter.default.addObserver(
            forName: CommandPaletteStore.resyncRequestedNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let rawReason = notification.userInfo?[CommandPaletteStore.resyncReasonUserInfoKey] as? String
            Task { @MainActor [weak self] in
                self?.handleCommandPaletteResyncRequested(rawReason: rawReason)
            }
        }
        offlineNotesResyncObserver = NotificationCenter.default.addObserver(
            forName: OfflineNotesStore.resyncRequestedNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let rawReason = notification.userInfo?[OfflineNotesStore.resyncReasonUserInfoKey] as? String
            Task { @MainActor [weak self] in
                self?.handleOfflineNotesResyncRequested(rawReason: rawReason)
            }
        }
        networkPathObserver = NotificationCenter.default.addObserver(
            forName: NetworkPathObserver.networkDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let payload = notification.userInfo?[NetworkPathObserver.payloadUserInfoKey] as? NetworkChangeEventPayload
            Task { @MainActor [weak self] in
                guard let payload else { return }
                self?.handleNetworkPathDidChange(payload)
            }
        }
        if !isPresentedAsSheet {
            handoffPreferenceObserver = NotificationCenter.default.addObserver(
                forName: HandoffManager.preferenceDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                let enabled = notification.userInfo?[HandoffManager.enabledUserInfoKey] as? Bool
                Task { @MainActor [weak self] in
                    guard let self, let enabled else { return }
                    self.handoffManager.syncEnabledPreference(enabled)
                }
            }
        }
    }

    private func handleNavigationError(_ error: Error) {
        let nsError = error as NSError
        // Ignore user/redirect cancellations, intentional policy cancels, and frame-load-interrupted (102)
        // which WebKit also reports when a navigation converts into a WKDownload.
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 {
            return
        }
        let failingURL = nsError.userInfo[NSURLErrorFailingURLErrorKey] as? URL
        let targetURL = failingURL
            ?? (shellState.hasLoadedOnce ? webView.url : nil)
            ?? activeURLString.flatMap(URL.init(string:))
        if let targetURL {
            shellState.currentURL = targetURL
        }
        initialPaintRevealTask?.cancel()
        initialPaintRevealTask = nil
        shellState.isLoading = false
        shellState.hasFinishedInitialPaint = true
        shellState.loadError = HealthProbeFailure.from(error: error, targetURL: targetURL)
        chromeStore?.setHasLoadError(true)
        if !isPresentedAsSheet {
            handoffManager.setConnected(false)
        }
        KeepAwakeManager.shared.releaseWebOwner(audioSessionInstanceID)
    }

    private func handleNetworkPathDidChange(_ payload: NetworkChangeEventPayload) {
        guard !isTornDown else { return }
        if !isPresentedAsSheet {
            handoffManager.setConnected(payload.online)
        }
        guard payload.online else { return }
        if !isCurrentlyLocked, let profile = activeProfile {
            Task { @MainActor [weak self] in
                guard let self, !self.isTornDown, !self.isCurrentlyLocked else { return }
                await OfflineNotesStore.shared.flushStudySyncQueue(
                    for: profile,
                    isLocked: self.isCurrentlyLocked
                )
            }
        }
        if isCurrentlyLocked || !shellState.hasLoadedOnce {
            pendingNetworkChange = payload
            return
        }
        dispatchNetworkChangeIfEligible(payload)
    }

    private func flushPendingNetworkChangeIfNeeded() {
        guard !isTornDown,
              !isCurrentlyLocked,
              shellState.hasLoadedOnce,
              let pending = pendingNetworkChange else {
            return
        }
        pendingNetworkChange = nil
        dispatchNetworkChangeIfEligible(pending)
    }

    private func dispatchNetworkChangeIfEligible(_ payload: NetworkChangeEventPayload) {
        guard !isTornDown,
              !isCurrentlyLocked,
              originGuard?.isAllowed(url: webView.url, isMainFrame: true) == true,
              !(webView.url?.path.hasPrefix("/code") ?? false) else {
            return
        }
        NativeBridgeHandler.dispatchNetworkChange(
            payload,
            to: webView,
            originGuard: originGuard
        )
    }

    private func flushPendingNavigationIfNeeded() {
        guard !isCurrentlyLocked,
              let pending = pendingNavigation,
              originGuard?.isAllowed(url: webView.url, isMainFrame: true) == true else {
            return
        }
        pendingNavigation = nil
        NativeBridgeHandler.dispatchNavigate(pending, to: webView, originGuard: originGuard)
    }

    private func flushPendingDiffAskAgentIfNeeded() {
        guard !isCurrentlyLocked,
              shellState.hasLoadedOnce,
              let pending = pendingDiffAskAgent,
              originGuard?.isAllowed(url: webView.url, isMainFrame: true) == true,
              !(webView.url?.path.hasPrefix("/code") ?? false) else {
            return
        }
        pendingDiffAskAgent = nil
        NativeBridgeHandler.dispatchDiffAskAgent(pending, to: webView, originGuard: originGuard)
    }

    private func handleSpotlightResyncRequested(rawReason: String?) {
        guard !isTornDown, SpotlightIndexManager.shared.isEnabled else {
            pendingSpotlightResyncReason = nil
            return
        }
        let reason = rawReason.flatMap(SpotlightResyncReason.init(rawValue:)) ?? .enabled
        pendingSpotlightResyncReason = reason
        flushPendingSpotlightResyncIfNeeded()
    }

    private func flushPendingSpotlightResyncIfNeeded() {
        guard !isTornDown else { return }
        guard SpotlightIndexManager.shared.isEnabled else {
            pendingSpotlightResyncReason = nil
            return
        }
        guard !isCurrentlyLocked,
              shellState.hasLoadedOnce,
              let reason = pendingSpotlightResyncReason,
              originGuard?.isAllowed(url: webView.url, isMainFrame: true) == true,
              !(webView.url?.path.hasPrefix("/code") ?? false) else {
            return
        }
        pendingSpotlightResyncReason = nil
        NativeBridgeHandler.dispatchSpotlightResync(
            SpotlightResyncEventPayload(reason: reason),
            to: webView,
            originGuard: originGuard
        )
    }

    private func handleCommandPaletteResyncRequested(rawReason: String?) {
        guard !isTornDown else { return }
        let reason = rawReason.flatMap(CommandPaletteResyncReason.init(rawValue:)) ?? .unlocked
        pendingCommandPaletteResyncReason = reason
        flushPendingCommandPaletteResyncIfNeeded()
    }

    private func flushPendingCommandPaletteResyncIfNeeded() {
        guard !isTornDown,
              !isCurrentlyLocked,
              shellState.hasLoadedOnce,
              let reason = pendingCommandPaletteResyncReason,
              originGuard?.isAllowed(url: webView.url, isMainFrame: true) == true,
              !(webView.url?.path.hasPrefix("/code") ?? false) else {
            return
        }
        pendingCommandPaletteResyncReason = nil
        NativeBridgeHandler.dispatchCommandPaletteResync(
            CommandPaletteResyncEventPayload(reason: reason),
            to: webView,
            originGuard: originGuard
        )
    }

    private func handleOfflineNotesResyncRequested(rawReason: String?) {
        guard !isTornDown, OfflineNotesStore.shared.isEnabled else {
            pendingOfflineNotesResyncReason = nil
            return
        }
        let reason = rawReason.flatMap(OfflineNotesResyncReason.init(rawValue:)) ?? .enabled
        pendingOfflineNotesResyncReason = reason
        flushPendingOfflineNotesResyncIfNeeded()
    }

    private func flushPendingOfflineNotesResyncIfNeeded() {
        guard !isTornDown else { return }
        guard OfflineNotesStore.shared.isEnabled else {
            pendingOfflineNotesResyncReason = nil
            return
        }
        guard !isCurrentlyLocked,
              shellState.hasLoadedOnce,
              let reason = pendingOfflineNotesResyncReason,
              originGuard?.isAllowed(url: webView.url, isMainFrame: true) == true,
              !(webView.url?.path.hasPrefix("/code") ?? false) else {
            return
        }
        pendingOfflineNotesResyncReason = nil
        NativeBridgeHandler.dispatchOfflineNotesResync(
            OfflineNotesResyncEventPayload(reason: reason),
            to: webView,
            originGuard: originGuard
        )
    }
}

extension PocketWebViewController: WKNavigationDelegate {
    public func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        shellState.isLoading = true
        shellState.loadError = nil
    }

    public func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        shellState.loadError = nil
        chromeStore?.setHasLoadError(false)
        shellState.hasLoadedOnce = true
        if let url = webView.url {
            shellState.currentURL = url
            if originGuard?.isAllowed(url: url, isMainFrame: true) != true || url.path.hasPrefix("/code") {
                setSwipeBackEnabled(false)
                isTerminalFocused = false
                chromeStore?.setTerminalTrackpad(enabled: false)
                updateTerminalPinchRecognizerState()
                updateTerminalTrackpadRecognizerState()
                applyThemeSurface(.defaultLight)
                syncNativeDockAttribute(visible: false)
                syncTerminalMacroBarAttribute(visible: false)
            }
        }
        consecutiveTerminations = 0
        scheduleCommittedFallbackReveal()
    }

    public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        shellState.isLoading = false
        shellState.loadError = nil
        chromeStore?.setHasLoadError(false)
        shellState.hasLoadedOnce = true
        if let url = webView.url {
            shellState.currentURL = url
            if let activeProfileID, originGuard?.isSameOriginNavigation(url: url) == true {
                lastRouteStore.record(url: url, for: activeProfileID)
            }
            if !isPresentedAsSheet {
                handoffManager.setConnected(true)
                handoffManager.updateRoute(profile: activeProfile, currentURL: url)
            }
        }
        if let activeProfileID {
            onDidFinishLoad?(activeProfileID, Date())
        }
        syncNativeDockAttribute(visible: chromeStore?.shouldReserveDockBottomInset ?? false)
        syncTerminalMacroBarAttribute(visible: chromeStore?.isTerminalMacroBarVisible ?? false)
        applyWindowSceneTitle()
        revealAfterFirstPaint()
        scheduleAssetPrefetchIfEligible()
        flushPendingNavigationIfNeeded()
        flushPendingDiffAskAgentIfNeeded()
        flushPendingSpotlightResyncIfNeeded()
        flushPendingCommandPaletteResyncIfNeeded()
        flushPendingOfflineNotesResyncIfNeeded()
        flushPendingNetworkChangeIfNeeded()
    }

    public func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        handleNavigationError(error)
    }

    public func webView(
        _ webView: WKWebView,
        didFail navigation: WKNavigation!,
        withError error: Error
    ) {
        handleNavigationError(error)
    }

    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        AudioSessionManager.shared.setActive(false, for: audioSessionInstanceID)
        KeepAwakeManager.shared.releaseWebOwner(audioSessionInstanceID)
        chromeStore?.applyAudioLease(false)
        chromeStore?.resetStateOnLogoutOrServerSwitch()
        toastPresenter?.dismiss()
        isTerminalFocused = false
        pendingDiffAskAgent = nil
        cancelActiveTerminalPinchGesture()
        cancelActiveTerminalTrackpadGesture()
        updateTerminalPinchRecognizerState()
        updateTerminalTrackpadRecognizerState()
        windowTitleState.resetForServerSwitch()
        applyWindowSceneTitle()
        if !isPresentedAsSheet {
            handoffManager.setConnected(false)
            PiPStatusMonitor.shared.stopImmediately()
        }
        self.webView.suppressInputAssistant = false
        setSwipeBackEnabled(false)
        applyThemeSurface(.defaultLight)

        let now = Date()
        if let last = lastProcessTermination, now.timeIntervalSince(last) < 15 {
            consecutiveTerminations += 1
        } else {
            consecutiveTerminations = 1
        }
        lastProcessTermination = now

        if consecutiveTerminations <= 1 {
            reload()
        } else {
            shellState.loadError = HealthProbeFailure(
                kind: .unreachable,
                title: "Page stopped responding",
                message: "The WebKit content process terminated unexpectedly.",
                guidance: "Tap Retry to reload the page."
            )
        }
    }

    public func webView(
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

    public func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.shouldPerformDownload {
            decisionHandler(.download)
            return
        }

        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }

        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "mailto" || scheme == "tel" {
            if AppLockPolicy.allows(.externalNavigation, isLocked: isCurrentlyLocked) {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
            decisionHandler(.cancel)
            return
        }

        if scheme == "http" || scheme == "https" {
            // Let WebKit forward `target="_blank"` navigations into
            // `WKUIDelegate.webView(_:createWebViewWith:for:windowFeatures:)`
            // so `window.open` and `target="_blank"` share one routing path.
            if navigationAction.targetFrame == nil {
                decisionHandler(.allow)
                return
            }

            // Open user-clicked external links in SFSafariViewController so the user
            // is never stranded off-origin in a chromeless shell. Non-link navigations
            // (such as reverse-proxy SSO redirects) remain inside WKWebView.
            let isSameOrigin = originGuard?.isSameOriginNavigation(url: url) ?? false
            if navigationAction.targetFrame?.isMainFrame == true,
               navigationAction.navigationType == .linkActivated,
               !isSameOrigin {
                if AppLockPolicy.allows(.externalNavigation, isLocked: isCurrentlyLocked) {
                    PocketWebUIDelegate.presentSafari(url: url, from: self)
                }
                decisionHandler(.cancel)
                return
            }
        }

        decisionHandler(.allow)
    }

    public func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
    ) {
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    public func webView(
        _ webView: WKWebView,
        navigationAction: WKNavigationAction,
        didBecome download: WKDownload
    ) {
        downloadHandler.attach(download, presenter: self)
    }

    public func webView(
        _ webView: WKWebView,
        navigationResponse: WKNavigationResponse,
        didBecome download: WKDownload
    ) {
        downloadHandler.attach(download, presenter: self)
    }
}

extension PocketWebViewController: UIGestureRecognizerDelegate {
    public func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        if gestureRecognizer === terminalPinchGestureRecognizer {
            return canTerminalPinchNow
        }
        if gestureRecognizer === terminalTrackpadPanGestureRecognizer {
            guard canTerminalTrackpadNow else { return false }
            let loc = gestureRecognizer.location(in: view)
            // Keep topbar controls and bottom MobileKeyBar/TerminalMacroBarView tappable.
            let minY = view.safeAreaInsets.top + 56
            let maxY = view.bounds.height - view.safeAreaInsets.bottom - 104
            return loc.y >= minY && loc.y <= maxY
        }
        guard gestureRecognizer === swipeBackGestureRecognizer else { return true }
        guard canSwipeBackNow else { return false }
        if let pan = gestureRecognizer as? UIPanGestureRecognizer {
            let velocity = pan.velocity(in: view)
            // Require rightward intent so vertical scrolling near the left edge is not hijacked.
            if velocity.x < 0 { return false }
            if abs(velocity.y) > 0 && velocity.x < abs(velocity.y) * 0.75 {
                return false
            }
        }
        return true
    }

    public func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        if gestureRecognizer === terminalPinchGestureRecognizer {
            // Only while PTY terminal pinch is active, prevent WKScrollView from
            // intercepting the pinch as page zoom; Notes/Ink/Chat stay untouched.
            return canTerminalPinchNow && (otherGestureRecognizer is UIPinchGestureRecognizer)
        }
        if gestureRecognizer === terminalTrackpadPanGestureRecognizer {
            return canTerminalTrackpadNow && (otherGestureRecognizer is UIPanGestureRecognizer)
        }
        guard gestureRecognizer === swipeBackGestureRecognizer else { return false }
        // Require WKScrollView and inner overflow scroll views (WKChildScrollView)
        // to yield to the left-edge recognizer on enabled detail routes.
        return canSwipeBackNow && (otherGestureRecognizer is UIPanGestureRecognizer)
    }

    public func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        if gestureRecognizer === terminalPinchGestureRecognizer || gestureRecognizer === terminalTrackpadPanGestureRecognizer {
            return false
        }
        guard gestureRecognizer === swipeBackGestureRecognizer else { return false }
        // Allow simultaneous touch tracking with WebKit's non-pan touch recognizer
        // (UIWebTouchEventsGestureRecognizer) so it does not prevent the left-edge
        // pan from beginning on scrollable or interactive detail pages.
        return canSwipeBackNow && !(otherGestureRecognizer is UIPanGestureRecognizer)
    }
}

/// Subtle translucent left-edge chevron indicator rendered during an active
/// native swipe-back gesture.
@MainActor
private final class SwipeBackEdgeIndicatorView: UIView {
    private let pillSize: CGFloat = 36
    private let blurView = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterialLight))
    private let chevronView = UIImageView()

    override init(frame: CGRect) {
        super.init(frame: CGRect(x: -44, y: 0, width: 36, height: 36))
        isUserInteractionEnabled = false
        isAccessibilityElement = false

        blurView.frame = bounds
        blurView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        blurView.layer.cornerRadius = pillSize / 2
        blurView.clipsToBounds = true
        blurView.layer.borderWidth = 0.5
        blurView.layer.borderColor = UIColor.black.withAlphaComponent(0.12).cgColor
        addSubview(blurView)

        let config = UIImage.SymbolConfiguration(pointSize: 14, weight: .semibold)
        chevronView.image = UIImage(systemName: "chevron.left", withConfiguration: config)
        chevronView.tintColor = UIColor(red: 11.0 / 255.0, green: 11.0 / 255.0, blue: 13.0 / 255.0, alpha: 0.85)
        chevronView.contentMode = .center
        chevronView.frame = bounds
        chevronView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        blurView.contentView.addSubview(chevronView)

        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = 0.14
        layer.shadowRadius = 8
        layer.shadowOffset = CGSize(width: 0, height: 2)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func update(progress: CGFloat, centerY: CGFloat, committed: Bool) {
        isHidden = false
        let clamped = max(0, min(1, progress))
        let reduceMotion = UIAccessibility.isReduceMotionEnabled
        let targetX = reduceMotion
            ? 14 + pillSize / 2
            : (-pillSize / 2) + clamped * (14 + pillSize)
        center = CGPoint(x: targetX, y: centerY)
        alpha = max(0.18, clamped)
        let scale: CGFloat = committed ? 1.08 : (0.86 + 0.14 * clamped)
        transform = reduceMotion ? .identity : CGAffineTransform(scaleX: scale, y: scale)
        chevronView.tintColor = committed
            ? UIColor(red: 10.0 / 255.0, green: 102.0 / 255.0, blue: 1.0, alpha: 1.0)
            : UIColor(red: 11.0 / 255.0, green: 11.0 / 255.0, blue: 13.0 / 255.0, alpha: 0.85)
    }

    func hide(animated: Bool) {
        guard !isHidden else { return }
        if !animated {
            isHidden = true
            alpha = 0
            transform = .identity
            return
        }
        UIView.animate(
            withDuration: 0.18,
            delay: 0,
            options: [.curveEaseOut, .beginFromCurrentState]
        ) {
            self.alpha = 0
            self.center.x = -self.pillSize
            self.transform = CGAffineTransform(scaleX: 0.84, y: 0.84)
        } completion: { finished in
            if finished && self.alpha == 0 {
                self.isHidden = true
                self.transform = .identity
            }
        }
    }
}
#endif
