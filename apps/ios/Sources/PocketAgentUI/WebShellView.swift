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
    public let profile: ServerProfile
    public let initialURL: URL?
    @ObservedObject public var shellState: WebShellState
    public let reloadToken: Int
    public let flushCookiesToken: Int
    public let navigationCommand: WebNavigationCommand?
    public var onDidFinishLoad: ((UUID, Date) -> Void)?
    public var onOpenServerSwitcher: (() -> Void)?
    public var onOpenWindow: ((WindowLaunchRequest) -> Void)?
    public var onRequestNewWindow: (() -> Void)?

    public init(
        profile: ServerProfile,
        initialURL: URL? = nil,
        shellState: WebShellState,
        reloadToken: Int,
        flushCookiesToken: Int,
        navigationCommand: WebNavigationCommand? = nil,
        onDidFinishLoad: ((UUID, Date) -> Void)? = nil,
        onOpenServerSwitcher: (() -> Void)? = nil,
        onOpenWindow: ((WindowLaunchRequest) -> Void)? = nil,
        onRequestNewWindow: (() -> Void)? = nil
    ) {
        self.profile = profile
        self.initialURL = initialURL
        self.shellState = shellState
        self.reloadToken = reloadToken
        self.flushCookiesToken = flushCookiesToken
        self.navigationCommand = navigationCommand
        self.onDidFinishLoad = onDidFinishLoad
        self.onOpenServerSwitcher = onOpenServerSwitcher
        self.onOpenWindow = onOpenWindow
        self.onRequestNewWindow = onRequestNewWindow
    }

    public var body: some View {
        WebViewRepresentable(
            profile: profile,
            initialURL: initialURL,
            shellState: shellState,
            reloadToken: reloadToken,
            flushCookiesToken: flushCookiesToken,
            navigationCommand: navigationCommand,
            onDidFinishLoad: onDidFinishLoad,
            onOpenServerSwitcher: onOpenServerSwitcher,
            onOpenWindow: onOpenWindow,
            onRequestNewWindow: onRequestNewWindow
        )
        .ignoresSafeArea(.keyboard)
    }
}

private struct WebViewRepresentable: UIViewControllerRepresentable {
    let profile: ServerProfile
    let initialURL: URL?
    let shellState: WebShellState
    let reloadToken: Int
    let flushCookiesToken: Int
    let navigationCommand: WebNavigationCommand?
    let onDidFinishLoad: ((UUID, Date) -> Void)?
    let onOpenServerSwitcher: (() -> Void)?
    let onOpenWindow: ((WindowLaunchRequest) -> Void)?
    let onRequestNewWindow: (() -> Void)?

    final class Coordinator {
        var lastProfileID: UUID?
        var lastURLString: String?
        var lastReloadToken: Int
        var lastFlushCookiesToken: Int
        var lastNavigationCommandID: UUID?

        init(reloadToken: Int, flushCookiesToken: Int) {
            self.lastReloadToken = reloadToken
            self.lastFlushCookiesToken = flushCookiesToken
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(reloadToken: reloadToken, flushCookiesToken: flushCookiesToken)
    }

    func makeUIViewController(context: Context) -> PocketWebViewController {
        let controller = PocketWebViewController(
            shellState: shellState,
            onDidFinishLoad: onDidFinishLoad,
            onOpenServerSwitcher: onOpenServerSwitcher,
            onOpenWindow: onOpenWindow,
            onRequestNewWindow: onRequestNewWindow
        )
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
            onDidFinishLoad: onDidFinishLoad,
            onOpenServerSwitcher: onOpenServerSwitcher,
            onOpenWindow: onOpenWindow,
            onRequestNewWindow: onRequestNewWindow
        )

        if context.coordinator.lastProfileID != profile.id
            || context.coordinator.lastURLString != profile.urlString {
            context.coordinator.lastProfileID = profile.id
            context.coordinator.lastURLString = profile.urlString
            let updatedProfile = profile
            Task { @MainActor in
                uiViewController.loadIfNeeded(profile: updatedProfile)
            }
        }

        if context.coordinator.lastReloadToken != reloadToken {
            context.coordinator.lastReloadToken = reloadToken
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
    }

    static func dismantleUIViewController(_ uiViewController: PocketWebViewController, coordinator: Coordinator) {
        uiViewController.teardown()
    }
}
#endif
