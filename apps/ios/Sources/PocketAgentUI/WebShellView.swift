#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// SwiftUI wrapper around `PocketWebViewController`.
///
/// Leaves the container safe areas intact (with a white edge-to-edge backdrop
/// behind the status bar and home indicator in `RootShellView`) so PocketAgent's
/// desktop/iPad layout and detached sidebar never collide with the status bar or
/// Dynamic Island, and applies `.ignoresSafeArea(.keyboard)` so WebKit shrinks
/// `window.visualViewport` cleanly to match `useVisualViewportBox` and
/// `MobileKeyBar` without double-shrinking the view frame.
public struct WebShellView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    public let profile: ServerProfile
    public let initialURL: URL?
    @ObservedObject public var shellState: WebShellState
    public let chromeStore: NativeChromeStore?
    public let toastPresenter: ToastPresenter?
    public let reloadToken: Int
    public let flushCookiesToken: Int
    public let navigationCommand: WebNavigationCommand?
    public let hardwareKeyCommand: WebHardwareKeyCommand?
    public let chromeActionCommand: WebChromeActionCommand?
    public let inboxEventCommand: WebAttentionInboxEventCommand?
    public let macroKeyCommand: WebNativeKeyDispatchCommand?
    public let diffAskAgentCommand: WebDiffAskAgentCommand?
    public let trackpadSyncToken: Int
    public let summarizeTerminalToken: Int
    public let isLocked: Bool
    public let isLockedProvider: () -> Bool
    public var onDidFinishLoad: ((UUID, Date) -> Void)?
    public var onOpenServerSwitcher: (() -> Void)?
    public var onOpenCommandPalette: (() -> Void)?
    public var onOpenGlobalSearch: (() -> Void)?
    public var onOpenAttentionInbox: ((AttentionInboxSection?) -> Void)?
    public var onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)?
    public var onTerminalTextCaptured: ((String) -> Void)?
    public var onAuthenticatedChanged: ((Bool) -> Void)?
    public var onNavStateSynced: ((UUID, Origin?, NavStateSyncPayload, Bool) -> Void)?
    public var onOpenWindow: ((WindowLaunchRequest) -> Void)?
    public var onRequestNewWindow: (() -> Void)?
    public var onShellHardwareKeyAction: ((HardwareKeyAction) -> Void)?

    public init(
        profile: ServerProfile,
        initialURL: URL? = nil,
        shellState: WebShellState,
        chromeStore: NativeChromeStore? = nil,
        toastPresenter: ToastPresenter? = nil,
        reloadToken: Int,
        flushCookiesToken: Int,
        navigationCommand: WebNavigationCommand? = nil,
        hardwareKeyCommand: WebHardwareKeyCommand? = nil,
        chromeActionCommand: WebChromeActionCommand? = nil,
        inboxEventCommand: WebAttentionInboxEventCommand? = nil,
        macroKeyCommand: WebNativeKeyDispatchCommand? = nil,
        diffAskAgentCommand: WebDiffAskAgentCommand? = nil,
        trackpadSyncToken: Int = 0,
        summarizeTerminalToken: Int = 0,
        isLocked: Bool = false,
        isLockedProvider: @escaping () -> Bool = { false },
        onDidFinishLoad: ((UUID, Date) -> Void)? = nil,
        onOpenServerSwitcher: (() -> Void)? = nil,
        onOpenCommandPalette: (() -> Void)? = nil,
        onOpenGlobalSearch: (() -> Void)? = nil,
        onOpenAttentionInbox: ((AttentionInboxSection?) -> Void)? = nil,
        onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)? = nil,
        onTerminalTextCaptured: ((String) -> Void)? = nil,
        onAuthenticatedChanged: ((Bool) -> Void)? = nil,
        onNavStateSynced: ((UUID, Origin?, NavStateSyncPayload, Bool) -> Void)? = nil,
        onOpenWindow: ((WindowLaunchRequest) -> Void)? = nil,
        onRequestNewWindow: (() -> Void)? = nil,
        onShellHardwareKeyAction: ((HardwareKeyAction) -> Void)? = nil
    ) {
        self.profile = profile
        self.initialURL = initialURL
        self.shellState = shellState
        self.chromeStore = chromeStore
        self.toastPresenter = toastPresenter
        self.reloadToken = reloadToken
        self.flushCookiesToken = flushCookiesToken
        self.navigationCommand = navigationCommand
        self.hardwareKeyCommand = hardwareKeyCommand
        self.chromeActionCommand = chromeActionCommand
        self.inboxEventCommand = inboxEventCommand
        self.macroKeyCommand = macroKeyCommand
        self.diffAskAgentCommand = diffAskAgentCommand
        self.trackpadSyncToken = trackpadSyncToken
        self.summarizeTerminalToken = summarizeTerminalToken
        self.isLocked = isLocked
        self.isLockedProvider = isLockedProvider
        self.onDidFinishLoad = onDidFinishLoad
        self.onOpenServerSwitcher = onOpenServerSwitcher
        self.onOpenCommandPalette = onOpenCommandPalette
        self.onOpenGlobalSearch = onOpenGlobalSearch
        self.onOpenAttentionInbox = onOpenAttentionInbox
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onTerminalTextCaptured = onTerminalTextCaptured
        self.onAuthenticatedChanged = onAuthenticatedChanged
        self.onNavStateSynced = onNavStateSynced
        self.onOpenWindow = onOpenWindow
        self.onRequestNewWindow = onRequestNewWindow
        self.onShellHardwareKeyAction = onShellHardwareKeyAction
    }

    private var shouldShowLaunchSkeleton: Bool {
        !isLocked && shellState.loadError == nil && !shellState.hasFinishedInitialPaint
    }

    public var body: some View {
        ZStack {
            WebViewRepresentable(
                profile: profile,
                initialURL: initialURL,
                shellState: shellState,
                chromeStore: chromeStore,
                toastPresenter: toastPresenter,
                reloadToken: reloadToken,
                flushCookiesToken: flushCookiesToken,
                navigationCommand: navigationCommand,
                hardwareKeyCommand: hardwareKeyCommand,
                chromeActionCommand: chromeActionCommand,
                inboxEventCommand: inboxEventCommand,
                macroKeyCommand: macroKeyCommand,
                diffAskAgentCommand: diffAskAgentCommand,
                trackpadSyncToken: trackpadSyncToken,
                summarizeTerminalToken: summarizeTerminalToken,
                isLocked: isLocked,
                isLockedProvider: isLockedProvider,
                onDidFinishLoad: onDidFinishLoad,
                onOpenServerSwitcher: onOpenServerSwitcher,
                onOpenCommandPalette: onOpenCommandPalette,
                onOpenGlobalSearch: onOpenGlobalSearch,
                onOpenAttentionInbox: onOpenAttentionInbox,
                onOpenDiffViewer: onOpenDiffViewer,
                onTerminalTextCaptured: onTerminalTextCaptured,
                onAuthenticatedChanged: onAuthenticatedChanged,
                onNavStateSynced: onNavStateSynced,
                onOpenWindow: onOpenWindow,
                onRequestNewWindow: onRequestNewWindow,
                onShellHardwareKeyAction: onShellHardwareKeyAction
            )
            .ignoresSafeArea(.keyboard)

            if !isLocked && shellState.loadError == nil {
                LaunchSkeletonView()
                    .opacity(shouldShowLaunchSkeleton ? 1 : 0)
                    .allowsHitTesting(false)
                    .accessibilityHidden(!shouldShowLaunchSkeleton)
                    .animation(
                        reduceMotion ? nil : .easeOut(duration: 0.22),
                        value: shouldShowLaunchSkeleton
                    )
            }
        }
    }
}

private struct WebViewRepresentable: UIViewControllerRepresentable {
    let profile: ServerProfile
    let initialURL: URL?
    let shellState: WebShellState
    let chromeStore: NativeChromeStore?
    let toastPresenter: ToastPresenter?
    let reloadToken: Int
    let flushCookiesToken: Int
    let navigationCommand: WebNavigationCommand?
    let hardwareKeyCommand: WebHardwareKeyCommand?
    let chromeActionCommand: WebChromeActionCommand?
    let inboxEventCommand: WebAttentionInboxEventCommand?
    let macroKeyCommand: WebNativeKeyDispatchCommand?
    let diffAskAgentCommand: WebDiffAskAgentCommand?
    let trackpadSyncToken: Int
    let summarizeTerminalToken: Int
    let isLocked: Bool
    let isLockedProvider: () -> Bool
    let onDidFinishLoad: ((UUID, Date) -> Void)?
    let onOpenServerSwitcher: (() -> Void)?
    let onOpenCommandPalette: (() -> Void)?
    let onOpenGlobalSearch: (() -> Void)?
    let onOpenAttentionInbox: ((AttentionInboxSection?) -> Void)?
    let onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)?
    let onTerminalTextCaptured: ((String) -> Void)?
    let onAuthenticatedChanged: ((Bool) -> Void)?
    let onNavStateSynced: ((UUID, Origin?, NavStateSyncPayload, Bool) -> Void)?
    let onOpenWindow: ((WindowLaunchRequest) -> Void)?
    let onRequestNewWindow: (() -> Void)?
    let onShellHardwareKeyAction: ((HardwareKeyAction) -> Void)?

    final class Coordinator {
        var lastProfileID: UUID?
        var lastURLString: String?
        var lastReloadToken: Int
        var lastFlushCookiesToken: Int
        var lastNavigationCommandID: UUID?
        var lastHardwareKeyCommandID: UUID?
        var lastChromeActionCommandID: UUID?
        var lastInboxEventCommandID: UUID?
        var lastMacroKeyCommandID: UUID?
        var lastDiffAskAgentCommandID: UUID?
        var lastTrackpadSyncToken: Int
        var lastSummarizeTerminalToken: Int
        var lastIsLocked: Bool

        init(
            reloadToken: Int,
            flushCookiesToken: Int,
            trackpadSyncToken: Int,
            summarizeTerminalToken: Int,
            isLocked: Bool
        ) {
            self.lastReloadToken = reloadToken
            self.lastFlushCookiesToken = flushCookiesToken
            self.lastTrackpadSyncToken = trackpadSyncToken
            self.lastSummarizeTerminalToken = summarizeTerminalToken
            self.lastIsLocked = isLocked
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(
            reloadToken: reloadToken,
            flushCookiesToken: flushCookiesToken,
            trackpadSyncToken: trackpadSyncToken,
            summarizeTerminalToken: summarizeTerminalToken,
            isLocked: isLocked
        )
    }

    func makeUIViewController(context: Context) -> PocketWebViewController {
        let controller = PocketWebViewController(
            shellState: shellState,
            chromeStore: chromeStore,
            toastPresenter: toastPresenter,
            isLockedProvider: isLockedProvider,
            onDidFinishLoad: onDidFinishLoad,
            onOpenServerSwitcher: onOpenServerSwitcher,
            onOpenCommandPalette: onOpenCommandPalette,
            onOpenGlobalSearch: onOpenGlobalSearch,
            onOpenAttentionInbox: onOpenAttentionInbox,
            onOpenDiffViewer: onOpenDiffViewer,
            onAuthenticatedChanged: onAuthenticatedChanged,
            onNavStateSynced: onNavStateSynced,
            onOpenWindow: onOpenWindow,
            onRequestNewWindow: onRequestNewWindow,
            onShellHardwareKeyAction: onShellHardwareKeyAction
        )
        controller.setLocked(isLocked)
        context.coordinator.lastProfileID = profile.id
        context.coordinator.lastURLString = profile.urlString
        let initialProfile = profile
        let startURL = initialURL
        let initialCommand = navigationCommand
        if let initialCommand {
            context.coordinator.lastNavigationCommandID = initialCommand.id
        }
        Task { @MainActor in
            controller.load(profile: initialProfile, initialURL: startURL)
            if let initialCommand {
                controller.navigate(
                    to: initialCommand.resolved,
                    actionOverride: initialCommand.actionOverride,
                    notificationTag: initialCommand.notificationTag
                )
            }
        }
        return controller
    }

    func updateUIViewController(_ uiViewController: PocketWebViewController, context: Context) {
        uiViewController.configure(
            isLockedProvider: isLockedProvider,
            onDidFinishLoad: onDidFinishLoad,
            onOpenServerSwitcher: onOpenServerSwitcher,
            onOpenCommandPalette: onOpenCommandPalette,
            onOpenGlobalSearch: onOpenGlobalSearch,
            onOpenAttentionInbox: onOpenAttentionInbox,
            onOpenDiffViewer: onOpenDiffViewer,
            onAuthenticatedChanged: onAuthenticatedChanged,
            onNavStateSynced: onNavStateSynced,
            onOpenWindow: onOpenWindow,
            onRequestNewWindow: onRequestNewWindow,
            onShellHardwareKeyAction: onShellHardwareKeyAction
        )

        if context.coordinator.lastIsLocked != isLocked {
            context.coordinator.lastIsLocked = isLocked
            uiViewController.setLocked(isLocked)
        }

        let profileChanged = context.coordinator.lastProfileID != profile.id
            || context.coordinator.lastURLString != profile.urlString
        let reloadRequested = context.coordinator.lastReloadToken != reloadToken
        if profileChanged {
            context.coordinator.lastProfileID = profile.id
            context.coordinator.lastURLString = profile.urlString
        }
        if reloadRequested {
            context.coordinator.lastReloadToken = reloadToken
        }

        if profileChanged {
            let updatedProfile = profile
            Task { @MainActor in
                uiViewController.loadIfNeeded(profile: updatedProfile)
            }
        } else if reloadRequested {
            Task { @MainActor in
                uiViewController.reload()
            }
        }
        if context.coordinator.lastFlushCookiesToken != flushCookiesToken {
            context.coordinator.lastFlushCookiesToken = flushCookiesToken
            Task { @MainActor in
                uiViewController.flushPersistentCookies()
            }
        }
        if let command = navigationCommand,
           context.coordinator.lastNavigationCommandID != command.id {
            context.coordinator.lastNavigationCommandID = command.id
            Task { @MainActor in
                uiViewController.navigate(
                    to: command.resolved,
                    actionOverride: command.actionOverride,
                    notificationTag: command.notificationTag
                )
            }
        }
        if let keyCommand = hardwareKeyCommand,
           context.coordinator.lastHardwareKeyCommandID != keyCommand.id {
            context.coordinator.lastHardwareKeyCommandID = keyCommand.id
            Task { @MainActor in
                uiViewController.performHardwareKeyAction(keyCommand.action)
            }
        }
        if let chromeCommand = chromeActionCommand,
           context.coordinator.lastChromeActionCommandID != chromeCommand.id {
            context.coordinator.lastChromeActionCommandID = chromeCommand.id
            Task { @MainActor in
                uiViewController.dispatchChromeAction(chromeCommand.payload)
            }
        }
        if let inboxCommand = inboxEventCommand,
           context.coordinator.lastInboxEventCommandID != inboxCommand.id {
            context.coordinator.lastInboxEventCommandID = inboxCommand.id
            Task { @MainActor in
                uiViewController.dispatchAttentionInboxAction(inboxCommand.payload)
            }
        }
        if let macroCommand = macroKeyCommand,
           context.coordinator.lastMacroKeyCommandID != macroCommand.id {
            context.coordinator.lastMacroKeyCommandID = macroCommand.id
            Task { @MainActor in
                uiViewController.dispatchMacroKey(macroCommand.payload)
            }
        }
        if let askCommand = diffAskAgentCommand,
           context.coordinator.lastDiffAskAgentCommandID != askCommand.id {
            context.coordinator.lastDiffAskAgentCommandID = askCommand.id
            Task { @MainActor in
                uiViewController.dispatchDiffAskAgent(askCommand.payload)
            }
        }
        if context.coordinator.lastTrackpadSyncToken != trackpadSyncToken {
            context.coordinator.lastTrackpadSyncToken = trackpadSyncToken
            Task { @MainActor in
                uiViewController.syncTerminalTrackpadState()
            }
        }
        if context.coordinator.lastSummarizeTerminalToken != summarizeTerminalToken {
            context.coordinator.lastSummarizeTerminalToken = summarizeTerminalToken
            let callback = onTerminalTextCaptured
            Task { @MainActor in
                uiViewController.readVisibleTerminalText { text in
                    callback?(text)
                }
            }
        }
    }

    static func dismantleUIViewController(_ uiViewController: PocketWebViewController, coordinator: Coordinator) {
        uiViewController.teardown()
    }
}
#endif
