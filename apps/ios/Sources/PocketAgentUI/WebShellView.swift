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
    @ObservedObject public var shellState: WebShellState
    public let reloadToken: Int
    public let flushCookiesToken: Int
    public var onDidFinishLoad: ((UUID, Date) -> Void)?

    public init(
        profile: ServerProfile,
        shellState: WebShellState,
        reloadToken: Int,
        flushCookiesToken: Int,
        onDidFinishLoad: ((UUID, Date) -> Void)? = nil
    ) {
        self.profile = profile
        self.shellState = shellState
        self.reloadToken = reloadToken
        self.flushCookiesToken = flushCookiesToken
        self.onDidFinishLoad = onDidFinishLoad
    }

    public var body: some View {
        WebViewRepresentable(
            profile: profile,
            shellState: shellState,
            reloadToken: reloadToken,
            flushCookiesToken: flushCookiesToken,
            onDidFinishLoad: onDidFinishLoad
        )
        .ignoresSafeArea(.keyboard)
    }
}

private struct WebViewRepresentable: UIViewControllerRepresentable {
    let profile: ServerProfile
    let shellState: WebShellState
    let reloadToken: Int
    let flushCookiesToken: Int
    let onDidFinishLoad: ((UUID, Date) -> Void)?

    final class Coordinator {
        var lastProfileID: UUID?
        var lastURLString: String?
        var lastReloadToken: Int
        var lastFlushCookiesToken: Int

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
            onDidFinishLoad: onDidFinishLoad
        )
        context.coordinator.lastProfileID = profile.id
        context.coordinator.lastURLString = profile.urlString
        let initialProfile = profile
        Task { @MainActor in
            controller.load(profile: initialProfile)
        }
        return controller
    }

    func updateUIViewController(_ uiViewController: PocketWebViewController, context: Context) {
        uiViewController.configure(onDidFinishLoad: onDidFinishLoad)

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
    }
}
#endif
