#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SafariServices
import UIKit
import WebKit

extension UIViewController {
    /// Walks `presentedViewController` so alerts, share sheets, and Safari sheets
    /// never fail silently when another sheet is already displayed.
    var topmostPresentedViewController: UIViewController {
        var current: UIViewController = self
        while let next = current.presentedViewController, !next.isBeingDismissed {
            current = next
        }
        return current
    }
}

/// Handles `WKUIDelegate` (origin-scoped media permissions, `window.open` / `target="_blank"`
/// breakout routing, and JS dialogs) plus `SFSafariViewController` and iPhone sheet presentation.
@MainActor
public final class PocketWebUIDelegate: NSObject, WKUIDelegate {
    private weak var owner: PocketWebViewController?

    public init(owner: PocketWebViewController) {
        self.owner = owner
        super.init()
    }

    public func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
    ) {
        guard let originGuard = owner?.currentOriginGuard else {
            decisionHandler(.deny)
            return
        }
        let granted = originGuard.shouldGrantMediaPermission(
            securityOriginScheme: origin.protocol,
            host: origin.host,
            port: origin.port,
            isMainFrame: frame.isMainFrame,
            frameURL: frame.request.url
        )
        decisionHandler(granted ? .grant : .deny)
    }

    public func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard let owner, let url = navigationAction.request.url else { return nil }
        owner.routeNewWindowURL(url)
        return nil
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor () -> Void
    ) {
        guard let presenter = owner?.topmostPresentedViewController else {
            completionHandler()
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        presenter.present(alert, animated: true)
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (Bool) -> Void
    ) {
        guard let presenter = owner?.topmostPresentedViewController else {
            completionHandler(false)
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        presenter.present(alert, animated: true)
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (String?) -> Void
    ) {
        guard let presenter = owner?.topmostPresentedViewController else {
            completionHandler(nil)
            return
        }
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        presenter.present(alert, animated: true)
    }

    /// Presents an external `http(s)` URL in `SFSafariViewController` so the user
    /// keeps navigation controls and is never stranded off-origin.
    public static func presentSafari(url: URL, from presenter: UIViewController) {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return
        }
        let config = SFSafariViewController.Configuration()
        config.entersReaderIfAvailable = false
        let safari = SFSafariViewController(url: url, configuration: config)
        safari.preferredControlTintColor = UIColor(
            red: 0x0A / 255.0,
            green: 0x66 / 255.0,
            blue: 0xFF / 255.0,
            alpha: 1.0
        )
        safari.dismissButtonStyle = .done
        safari.modalPresentationStyle = .pageSheet

        let top = presenter.topmostPresentedViewController
        if top is SFSafariViewController {
            top.dismiss(animated: false) {
                presenter.topmostPresentedViewController.present(safari, animated: true)
            }
        } else {
            top.present(safari, animated: true)
        }
    }

    /// Presents a same-origin breakout or `/code/` URL as an in-app sheet on iPhone,
    /// sharing `WKWebsiteDataStore.default()` session cookies with the main shell.
    public static func presentInAppSheet(
        url: URL,
        profile: ServerProfile,
        from presenter: UIViewController,
        onOpenInMain: @escaping @MainActor (URL) -> Void
    ) {
        let sheetState = WebShellState()
        let sheetVC = PocketWebViewController(shellState: sheetState, isPresentedAsSheet: true)
        let nav = InAppBreakoutNavigationController(
            rootViewController: sheetVC,
            targetURL: url,
            onOpenInMain: onOpenInMain
        )
        nav.modalPresentationStyle = .pageSheet
        sheetVC.loadViewIfNeeded()
        sheetVC.load(profile: profile, initialURL: url)
        presenter.topmostPresentedViewController.present(nav, animated: true)
    }

    /// Fallback `UIWindowScene` activation via `requestSceneSessionActivation` when
    /// SwiftUI's `openWindow` closure is not injected.
    public static func requestSceneActivation(
        for request: WindowLaunchRequest,
        requestingScene: UIWindowScene?
    ) {
        guard UIApplication.shared.supportsMultipleScenes else { return }
        let options = UIWindowScene.ActivationRequestOptions()
        options.requestingScene = requestingScene
        UIApplication.shared.requestSceneSessionActivation(
            nil,
            userActivity: request.makeUserActivity(),
            options: options,
            errorHandler: nil
        )
    }
}

@MainActor
private final class InAppBreakoutNavigationController: UINavigationController {
    private let webController: PocketWebViewController
    private let targetURL: URL
    private let onOpenInMain: @MainActor (URL) -> Void

    init(
        rootViewController: PocketWebViewController,
        targetURL: URL,
        onOpenInMain: @escaping @MainActor (URL) -> Void
    ) {
        self.webController = rootViewController
        self.targetURL = targetURL
        self.onOpenInMain = onOpenInMain
        super.init(rootViewController: rootViewController)
        configureChrome()
    }

    @available(*, unavailable)
    required init?(coder aDecoder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    private func configureChrome() {
        let appearance = UINavigationBarAppearance()
        appearance.configureWithOpaqueBackground()
        appearance.backgroundColor = .white
        navigationBar.standardAppearance = appearance
        navigationBar.scrollEdgeAppearance = appearance

        webController.navigationItem.title = displayTitle(for: targetURL)
        webController.navigationItem.leftBarButtonItem = UIBarButtonItem(
            title: "Open in Main",
            style: .plain,
            target: self,
            action: #selector(handleOpenInMain)
        )
        webController.navigationItem.leftBarButtonItem?.accessibilityIdentifier = "sheet.openInMainButton"

        webController.navigationItem.rightBarButtonItem = UIBarButtonItem(
            barButtonSystemItem: .done,
            target: self,
            action: #selector(handleDone)
        )
        webController.navigationItem.rightBarButtonItem?.accessibilityIdentifier = "sheet.doneButton"
    }

    private func displayTitle(for url: URL) -> String {
        if url.path.hasPrefix("/code") {
            return "Editor"
        }
        if let fragment = url.fragment {
            let hash = "#\(fragment)"
            if DeepLinkRouter.isInkBreakoutHash(hash) {
                return "Ink Notebook"
            }
            if DeepLinkRouter.isBreakoutHash(hash) {
                return "Notes"
            }
        }
        return "PocketAgent"
    }

    @objc private func handleDone() {
        webController.teardown()
        dismiss(animated: true)
    }

    @objc private func handleOpenInMain() {
        let urlToOpen = webController.webView.url ?? targetURL
        webController.teardown()
        let callback = onOpenInMain
        dismiss(animated: true) {
            Task { @MainActor in
                callback(urlToOpen)
            }
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed {
            webController.teardown()
        }
    }
}
#endif
