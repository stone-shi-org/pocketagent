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

    public init() {}
}

/// Hosts the persistent, edge-to-edge `WKWebView` pointing at the active PocketAgent server.
///
/// Design invariants:
/// - Loads the configured server as a **top-level document** so `X-Frame-Options: DENY`
///   and `APP_CSP` remain intact.
/// - Uses `WKWebsiteDataStore.default()` so `HttpOnly` session cookies (`pocketagent_sid`
///   and `pocketagent_hub_sid`) and PA-223 sliding expiry survive force-quit and relaunch.
/// - Disables `allowsBackForwardNavigationGestures` to avoid conflicting with Notes
///   sidebar swipe and Ink canvas gestures.
/// - Auto-grants camera and microphone capture strictly for the configured main-frame
///   origin via `OriginGuard`.
@MainActor
public final class PocketWebViewController: UIViewController {
    public let webView: WKWebView
    public let shellState: WebShellState

    private var activeProfileID: UUID?
    private var activeURLString: String?
    private var originGuard: OriginGuard?
    private var onDidFinishLoad: ((UUID, Date) -> Void)?

    private var progressObservation: NSKeyValueObservation?
    private var loadingObservation: NSKeyValueObservation?
    private var urlObservation: NSKeyValueObservation?
    private var lastProcessTermination: Date?
    private var consecutiveTerminations = 0

    public init(shellState: WebShellState, onDidFinishLoad: ((UUID, Date) -> Void)? = nil) {
        self.shellState = shellState
        self.onDidFinishLoad = onDidFinishLoad

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.applicationNameForUserAgent = "PocketAgent-iOS/\(AppMetadata.shortVersion)"

        self.webView = WKWebView(frame: .zero, configuration: config)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    public override func viewDidLoad() {
        super.viewDidLoad()

        view.backgroundColor = .white

        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.isOpaque = true
        webView.backgroundColor = .white
        webView.scrollView.backgroundColor = .white
        webView.scrollView.bounces = false
        // Let the web app (`viewport-fit=cover` + `env(safe-area-inset-*)`) manage
        // safe areas directly without double-insetting content.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        #if DEBUG
        if #available(iOS 16.4, *) {
            webView.isInspectable = true
        }
        #endif

        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])

        installObservations()
    }

    public func configure(onDidFinishLoad: ((UUID, Date) -> Void)?) {
        self.onDidFinishLoad = onDidFinishLoad
    }

    public func loadIfNeeded(profile: ServerProfile) {
        guard activeProfileID != profile.id || activeURLString != profile.urlString else {
            return
        }
        load(profile: profile)
    }

    public func load(profile: ServerProfile) {
        activeProfileID = profile.id
        activeURLString = profile.urlString
        originGuard = OriginGuard(allowedURLString: profile.urlString)
        shellState.loadError = nil
        shellState.hasLoadedOnce = false
        consecutiveTerminations = 0

        guard let url = profile.url else {
            shellState.loadError = HealthProbeFailure(
                kind: .invalidURL,
                title: "Invalid server URL",
                message: "The saved URL \"\(profile.urlString)\" could not be opened."
            )
            return
        }

        shellState.currentURL = url
        var request = URLRequest(url: url)
        request.cachePolicy = .useProtocolCachePolicy
        webView.load(request)
    }

    public func reload() {
        shellState.loadError = nil
        // When provisional navigation to a newly switched server failed,
        // `webView.url` may still hold the previously committed server's URL.
        if shellState.hasLoadedOnce, webView.url != nil {
            webView.reload()
        } else if let activeURLString, let url = URL(string: activeURLString) {
            shellState.currentURL = url
            webView.load(URLRequest(url: url))
        }
    }

    /// Nudges WebKit to synchronize its persistent HTTP cookie store to disk
    /// before the app enters the background so force-quit immediately after
    /// sign-in retains `pocketagent_sid` / `pocketagent_hub_sid`.
    public func flushPersistentCookies() {
        webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { _ in }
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
            }
        }
    }

    private func handleNavigationError(_ error: Error) {
        let nsError = error as NSError
        // Ignore user/redirect cancellations and intentional external-link policy cancels.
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
        shellState.isLoading = false
        shellState.loadError = HealthProbeFailure.from(error: error, targetURL: targetURL)
    }

    private func openExternally(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" || scheme == "mailto" || scheme == "tel" else {
            return
        }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }
}

extension PocketWebViewController: WKNavigationDelegate {
    public func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        shellState.isLoading = true
        shellState.loadError = nil
    }

    public func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        shellState.loadError = nil
        shellState.hasLoadedOnce = true
        if let url = webView.url {
            shellState.currentURL = url
        }
        consecutiveTerminations = 0
    }

    public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        shellState.isLoading = false
        shellState.loadError = nil
        shellState.hasLoadedOnce = true
        if let url = webView.url {
            shellState.currentURL = url
        }
        if let activeProfileID {
            onDidFinishLoad?(activeProfileID, Date())
        }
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
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }

        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "mailto" || scheme == "tel" {
            openExternally(url)
            decisionHandler(.cancel)
            return
        }

        if scheme == "http" || scheme == "https" {
            let isSameOrigin = originGuard?.isSameOriginNavigation(url: url) ?? false
            // Handle target="_blank" / window.open cleanly.
            if navigationAction.targetFrame == nil {
                if isSameOrigin {
                    webView.load(navigationAction.request)
                } else {
                    openExternally(url)
                }
                decisionHandler(.cancel)
                return
            }

            // Open user-clicked external links in Safari so the user is never
            // stranded off-origin in a chromeless shell. Non-link navigations
            // (such as reverse-proxy SSO redirects) remain inside WKWebView.
            if navigationAction.targetFrame?.isMainFrame == true,
               navigationAction.navigationType == .linkActivated,
               !isSameOrigin {
                openExternally(url)
                decisionHandler(.cancel)
                return
            }
        }

        decisionHandler(.allow)
    }
}

extension PocketWebViewController: WKUIDelegate {
    public func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
    ) {
        guard let originGuard else {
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
        guard let url = navigationAction.request.url else { return nil }
        if originGuard?.isSameOriginNavigation(url: url) == true {
            webView.load(navigationAction.request)
        } else {
            openExternally(url)
        }
        return nil
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (Bool) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    public func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (String?) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        present(alert, animated: true)
    }
}
#endif
