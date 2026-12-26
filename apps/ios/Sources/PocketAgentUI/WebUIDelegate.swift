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

/// Protocol for UIKit modal view controllers (such as breakout web sheets)
/// that must immediately tear down their embedded `WKWebView` / pending dialogs
/// before being dismissed when App Lock activates.
@MainActor
protocol LockDismissibleModal: AnyObject {
    func prepareForLockDismissal()
}

/// Handles `WKUIDelegate` (origin-scoped media permissions, `window.open` / `target="_blank"`
/// breakout routing, and JS dialogs) plus `SFSafariViewController` and iPhone sheet presentation.
@MainActor
public final class PocketWebUIDelegate: NSObject, WKUIDelegate {
    private weak var owner: PocketWebViewController?
    private var pendingJSDialogCancel: (() -> Void)?

    public init(owner: PocketWebViewController) {
        self.owner = owner
        super.init()
    }

    /// Resolves any currently displayed JS alert/confirm/prompt completion handler
    /// before programmatic dismissal (e.g. App Lock or teardown) so WebKit does
    /// not throw `NSInternalInconsistencyException` for an uncalled handler.
    public func cancelPendingJSDialog() {
        let cancel = pendingJSDialogCancel
        pendingJSDialogCancel = nil
        cancel?()
    }

    public func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
    ) {
        guard let owner,
              AppLockPolicy.allows(.mediaCapture, isLocked: owner.isCurrentlyLocked),
              let originGuard = owner.currentOriginGuard else {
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
        guard let owner,
              AppLockPolicy.allows(.windowCreation, isLocked: owner.isCurrentlyLocked),
              let url = navigationAction.request.url else { return nil }
        owner.routeNewWindowURL(url)
        return nil
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor () -> Void
    ) {
        guard let owner,
              AppLockPolicy.allows(.modalPresentation, isLocked: owner.isCurrentlyLocked) else {
            completionHandler()
            return
        }
        let presenter = owner.topmostPresentedViewController
        var resolved = false
        let finish: @MainActor () -> Void = { [weak self] in
            guard !resolved else { return }
            resolved = true
            self?.pendingJSDialogCancel = nil
            completionHandler()
        }
        cancelPendingJSDialog()
        pendingJSDialogCancel = finish

        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in finish() })
        presenter.present(alert, animated: true)
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (Bool) -> Void
    ) {
        guard let owner,
              AppLockPolicy.allows(.modalPresentation, isLocked: owner.isCurrentlyLocked) else {
            completionHandler(false)
            return
        }
        let presenter = owner.topmostPresentedViewController
        var resolved = false
        let finish: @MainActor (Bool) -> Void = { [weak self] confirmed in
            guard !resolved else { return }
            resolved = true
            self?.pendingJSDialogCancel = nil
            completionHandler(confirmed)
        }
        cancelPendingJSDialog()
        pendingJSDialogCancel = { finish(false) }

        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in finish(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in finish(true) })
        presenter.present(alert, animated: true)
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (String?) -> Void
    ) {
        guard let owner,
              AppLockPolicy.allows(.modalPresentation, isLocked: owner.isCurrentlyLocked) else {
            completionHandler(nil)
            return
        }
        let presenter = owner.topmostPresentedViewController
        var resolved = false
        let finish: @MainActor (String?) -> Void = { [weak self] value in
            guard !resolved else { return }
            resolved = true
            self?.pendingJSDialogCancel = nil
            completionHandler(value)
        }
        cancelPendingJSDialog()
        pendingJSDialogCancel = { finish(nil) }

        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in finish(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
            finish(alert.textFields?.first?.text)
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
        if UIDevice.current.userInterfaceIdiom == .pad {
            let bounds = top.view.bounds
            if bounds.width >= 1000 {
                let preferred = ExternalDisplayLayout.inAppSheetPreferredSize(
                    sceneWidth: Double(bounds.width),
                    sceneHeight: Double(bounds.height)
                )
                safari.preferredContentSize = CGSize(width: preferred.width, height: preferred.height)
            }
        }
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
        isLockedProvider: @escaping @MainActor () -> Bool = { false },
        onOpenInMain: @escaping @MainActor (URL) -> Void
    ) {
        guard AppLockPolicy.allows(.modalPresentation, isLocked: isLockedProvider()) else { return }
        let sheetState = WebShellState()
        let sheetVC = PocketWebViewController(
            shellState: sheetState,
            isPresentedAsSheet: true,
            isLockedProvider: isLockedProvider
        )
        let nav = InAppBreakoutNavigationController(
            rootViewController: sheetVC,
            targetURL: url,
            onOpenInMain: onOpenInMain
        )
        nav.modalPresentationStyle = .pageSheet
        if UIDevice.current.userInterfaceIdiom == .pad {
            let bounds = presenter.topmostPresentedViewController.view.bounds
            if bounds.width >= 1000 {
                let preferred = ExternalDisplayLayout.inAppSheetPreferredSize(
                    sceneWidth: Double(bounds.width),
                    sceneHeight: Double(bounds.height)
                )
                nav.preferredContentSize = CGSize(width: preferred.width, height: preferred.height)
            }
        }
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
private final class InAppBreakoutNavigationController: UINavigationController, LockDismissibleModal {
    private let webController: PocketWebViewController
    private let targetURL: URL
    private let onOpenInMain: @MainActor (URL) -> Void

    func prepareForLockDismissal() {
        webController.setLocked(true)
        webController.teardown()
    }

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
