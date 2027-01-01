import Foundation
import ImageIO
import os
import PocketAgentCore
import Security
import SwiftUI
import UniformTypeIdentifiers
import WebKit

// MARK: - Sandboxed Off-Screen WKWebView Mermaid & KaTeX Renderer (PA-441 Part 3)
//
// Architectural choice (recorded in `docs/architecture/ios-app.md`):
// A single shared, strictly sandboxed off-screen `WKWebView` driving the bundled
// offline `mermaid.min.js` and `katex.min.js` + `katex-inlined.min.css` renderers
// (staged from `apps/web/node_modules` by `apps/ios/scripts/stage-macos-renderers.sh`),
// producing cached 2x Retina `NSImage` snapshots rendered natively in SwiftUI.
//
// Security invariants (untrusted agent output):
// 1. `WKWebsiteDataStore.nonPersistent()` — zero access to `WKWebsiteDataStore.default()`
//    session cookies, zero disk cache or persistent storage.
// 2. `WKContentRuleList` blocking every `http://`, `https://`, `ws://`, `wss://`,
//    `ftp://`, and `file://` URL (fail-closed: refuses to render if compilation fails).
// 3. Strict per-session nonce CSP `<meta>`:
//    `default-src 'none'; script-src 'nonce-<hex>'; style-src 'unsafe-inline'; img-src data:;
//    font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; media-src 'none';
//    form-action 'none'; base-uri 'none';`
// 4. `WKNavigationDelegate` permits ONLY the single initial `about:blank` shell load and
//    cancels every subsequent navigation; `WKUIDelegate` denies all popups/panels.
// 5. Zero `WKScriptMessageHandler`s — strictly one-way Swift -> JS `callAsyncJavaScript`
//    with untrusted source passed as arguments (never HTML/script interpolated).
// 6. Hard 5-second timeout per job; tears down the WebView on timeout or process crash.
// 7. Strictly memory-only LRU snapshot cache (max 60 entries / 32 MiB); `wipeAll()`
//    cancels pending jobs, tears down the WebView + off-screen window + non-persistent
//    store, and purges all cached snapshots at all 10 lifecycle wipe sites.

struct RichRendererMainActorBox<T>: @unchecked Sendable {
    let value: T
}

private struct RichRendererRuleListResult: @unchecked Sendable {
    let ruleList: WKContentRuleList?
    let errorDomain: String?
    let errorCode: Int?
    let errorDescription: String?
}

private struct RichRendererJSMetrics: Sendable {
    let ok: Bool
    let width: Double
    let height: Double
    /// Distance from the bottom of the snapshot to the text baseline (inline math only).
    let descent: Double
}

private final class RichRendererOneShotContinuation<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<T, Never>?

    init(_ continuation: CheckedContinuation<T, Never>) {
        self.continuation = continuation
    }

    var isCompleted: Bool {
        lock.withLock { continuation == nil }
    }

    func resume(returning value: T) {
        let cont: CheckedContinuation<T, Never>? = lock.withLock {
            let current = continuation
            continuation = nil
            return current
        }
        cont?.resume(returning: value)
    }
}

@MainActor
public final class MacSandboxedRichRenderer {
    public static let shared = MacSandboxedRichRenderer()

    struct RenderedSnapshot {
        let image: ChatPlatformImage
        let logicalSize: CGSize
        let pngData: Data?
        let estimatedBytes: Int
        let descent: CGFloat
    }

    private struct BundledAssets {
        let mermaidJS: String?
        let katexJS: String?
        let katexCSS: String?
    }

    private static let logger = Logger(
        subsystem: "com.shifamily.pocketagent.macos",
        category: "SandboxedRichRenderer"
    )
    private static let maxCacheEntries = 60
    private static let maxCacheBytes = 32 * 1024 * 1024
    private static let richRenderersSubdirectory = "RichRenderers"

    private var cache: [String: RenderedSnapshot] = [:]
    private var lruOrder: [String] = []
    private var totalCachedBytes: Int = 0
    private var wipeGeneration: UInt64 = 0

    // Serial queue preventing concurrent mutations of Mermaid's shared DOM scratch space.
    private var tailTask: Task<Void, Never>?
    private var inFlightTasks: [String: Task<RenderedSnapshot?, Never>] = [:]

    private var cachedAssets: BundledAssets?
    private var contentRuleList: WKContentRuleList?

    private let webHost = ChatPlatformRichWebHost()
    private var navDelegate: SandboxedNavigationDelegate?
    private var loadedShellHasMermaid = false
    private var loadedShellHasKaTeX = false

    private init() {}

    /// Immediately cancels every pending/in-flight render, destroys the sandboxed
    /// `WKWebView` and its non-persistent data store, and purges all cached bitmaps
    /// from RAM (App Lock, logout, server switch, origin edit, delete, window close, quit).
    public func wipeAll() {
        wipeGeneration &+= 1
        tailTask?.cancel()
        tailTask = nil
        let active = Array(inFlightTasks.values)
        inFlightTasks.removeAll()
        for task in active {
            task.cancel()
        }
        teardownWebView()
        cache.removeAll(keepingCapacity: false)
        lruOrder.removeAll(keepingCapacity: false)
        totalCachedBytes = 0
    }

    public var hasBundledMermaidAsset: Bool {
        loadBundledAssets().mermaidJS != nil
    }

    public var hasBundledKaTeXAssets: Bool {
        let assets = loadBundledAssets()
        return assets.katexJS != nil && assets.katexCSS != nil
    }

    func cachedSnapshot(
        kind: NativeRichRenderKind,
        source: String,
        isDark: Bool,
        isIncreaseContrast: Bool,
        maxWidth: CGFloat
    ) -> RenderedSnapshot? {
        guard let cleanSource = NativeRichRendererSecurityPolicy.validateSource(source, kind: kind) else {
            return nil
        }
        let key = NativeRichRendererSecurityPolicy.cacheKey(
            kind: kind,
            source: cleanSource,
            isDark: isDark,
            isIncreaseContrast: isIncreaseContrast,
            maxWidthBucket: widthBucket(for: maxWidth)
        )
        return touchCached(forKey: key)
    }

    func renderMermaid(
        source: String,
        isDark: Bool,
        isIncreaseContrast: Bool,
        maxWidth: CGFloat,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) async -> RenderedSnapshot? {
        await enqueueRender(
            kind: .mermaid,
            source: source,
            isDark: isDark,
            isIncreaseContrast: isIncreaseContrast,
            maxWidth: maxWidth,
            isLockedProvider: isLockedProvider
        )
    }

    func renderMath(
        tex: String,
        displayMode: Bool,
        isDark: Bool,
        isIncreaseContrast: Bool,
        maxWidth: CGFloat,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) async -> RenderedSnapshot? {
        await enqueueRender(
            kind: displayMode ? .mathBlock : .mathInline,
            source: tex,
            isDark: isDark,
            isIncreaseContrast: isIncreaseContrast,
            maxWidth: maxWidth,
            isLockedProvider: isLockedProvider
        )
    }

    // MARK: - Serialized Queue & Memory Cache

    private func enqueueRender(
        kind: NativeRichRenderKind,
        source: String,
        isDark: Bool,
        isIncreaseContrast: Bool,
        maxWidth: CGFloat,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) async -> RenderedSnapshot? {
        guard !isLockedProvider(),
              let cleanSource = NativeRichRendererSecurityPolicy.validateSource(source, kind: kind) else {
            return nil
        }

        let assets = loadBundledAssets()
        switch kind {
        case .mermaid:
            guard assets.mermaidJS != nil else { return nil }
        case .mathBlock, .mathInline:
            guard assets.katexJS != nil, assets.katexCSS != nil else { return nil }
        }

        let bucket = widthBucket(for: maxWidth)
        let key = NativeRichRendererSecurityPolicy.cacheKey(
            kind: kind,
            source: cleanSource,
            isDark: isDark,
            isIncreaseContrast: isIncreaseContrast,
            maxWidthBucket: bucket
        )

        if let hit = touchCached(forKey: key) {
            return hit
        }
        if let existingTask = inFlightTasks[key] {
            return await existingTask.value
        }

        let capturedGen = wipeGeneration
        let previousTail = tailTask
        let jobTask = Task<RenderedSnapshot?, Never> { @MainActor [weak self] in
            if let previousTail {
                _ = await previousTail.value
            }
            guard let self,
                  !Task.isCancelled,
                  self.wipeGeneration == capturedGen,
                  !isLockedProvider() else {
                return nil
            }
            defer {
                if self.wipeGeneration == capturedGen {
                    self.inFlightTasks.removeValue(forKey: key)
                }
            }
            let snapshot = await self.performSandboxedRender(
                kind: kind,
                source: cleanSource,
                isDark: isDark,
                isIncreaseContrast: isIncreaseContrast,
                maxWidth: CGFloat(bucket),
                capturedGen: capturedGen,
                isLockedProvider: isLockedProvider
            )
            guard !Task.isCancelled,
                  self.wipeGeneration == capturedGen,
                  !isLockedProvider(),
                  let snapshot else {
                return nil
            }
            self.storeCache(snapshot, forKey: key)
            return snapshot
        }

        inFlightTasks[key] = jobTask
        tailTask = Task<Void, Never> { @MainActor in
            _ = await jobTask.value
        }
        return await jobTask.value
    }

    private func touchCached(forKey key: String) -> RenderedSnapshot? {
        guard let item = cache[key] else { return nil }
        if let idx = lruOrder.firstIndex(of: key) {
            lruOrder.remove(at: idx)
        }
        lruOrder.append(key)
        return item
    }

    private func storeCache(_ snapshot: RenderedSnapshot, forKey key: String) {
        if let prev = cache[key] {
            totalCachedBytes = max(0, totalCachedBytes - prev.estimatedBytes)
        }
        cache[key] = snapshot
        totalCachedBytes += snapshot.estimatedBytes
        if let idx = lruOrder.firstIndex(of: key) {
            lruOrder.remove(at: idx)
        }
        lruOrder.append(key)

        while cache.count > Self.maxCacheEntries || totalCachedBytes > Self.maxCacheBytes {
            guard let oldest = lruOrder.first else { break }
            lruOrder.removeFirst()
            if let evicted = cache.removeValue(forKey: oldest) {
                totalCachedBytes = max(0, totalCachedBytes - evicted.estimatedBytes)
            }
            if oldest == key { break }
        }
    }

    private func widthBucket(for width: CGFloat) -> Int {
        let clamped = max(240, min(1200, Int((width / 40.0).rounded() * 40.0)))
        return clamped
    }

    // MARK: - Sandboxed Off-Screen WKWebView Execution

    private func performSandboxedRender(
        kind: NativeRichRenderKind,
        source: String,
        isDark: Bool,
        isIncreaseContrast: Bool,
        maxWidth: CGFloat,
        capturedGen: UInt64,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) async -> RenderedSnapshot? {
        guard await ensureSandboxedWebViewReady(capturedGen: capturedGen, isLockedProvider: isLockedProvider),
              let webView = webHost.webView,
              wipeGeneration == capturedGen,
              !isLockedProvider() else {
            return nil
        }

        let viewportW = max(240, min(CGFloat(NativeRichContentLimits.maxRenderedDimensionPoints), maxWidth))
        let viewportH: CGFloat = (kind == .mathInline) ? 200 : 1200
        webHost.resize(width: viewportW, height: viewportH)

        let renderOutcome = await evaluateWithTimeout(
            webView: webView,
            kind: kind,
            source: source,
            isDark: isDark,
            isIncreaseContrast: isIncreaseContrast,
            maxWidth: Double(viewportW),
            capturedGen: capturedGen
        )

        guard wipeGeneration == capturedGen,
              !isLockedProvider(),
              let metrics = renderOutcome,
              metrics.ok,
              metrics.width > 1,
              metrics.height > 1 else {
            return nil
        }

        let clampedW = max(1.0, min(NativeRichContentLimits.maxRenderedDimensionPoints, ceil(metrics.width)))
        let clampedH = max(1.0, min(NativeRichContentLimits.maxRenderedDimensionPoints, ceil(metrics.height)))

        if clampedH > Double(viewportH) || clampedW > Double(viewportW) {
            let resizedW = max(Double(viewportW), clampedW + 16)
            let resizedH = max(Double(viewportH), clampedH + 16)
            webHost.resize(width: CGFloat(resizedW), height: CGFloat(resizedH))
        }

        // Allow one layout/paint turn before taking the Retina snapshot.
        try? await Task.sleep(nanoseconds: 25_000_000)
        guard !Task.isCancelled, wipeGeneration == capturedGen, !isLockedProvider() else {
            return nil
        }

        let rawImage = await webHost.takeSnapshot(clampedW: clampedW, clampedH: clampedH)

        guard !Task.isCancelled,
              wipeGeneration == capturedGen,
              !isLockedProvider(),
              let rawImage else {
            return nil
        }

        let logicalSize = CGSize(width: clampedW, height: clampedH)

        var pngData: Data?
        if (kind == .mermaid || kind == .mathBlock),
           let cgImage = ChatPlatformImageOps.cgImage(from: rawImage) {
            pngData = encodePNG(from: cgImage)
        }
        let estBytes = max(4096, Int(clampedW * clampedH * 4 * 4) + (pngData?.count ?? 0))
        return RenderedSnapshot(
            image: rawImage,
            logicalSize: logicalSize,
            pngData: pngData,
            estimatedBytes: estBytes,
            descent: max(0, min(clampedH, metrics.descent))
        )
    }

    private func evaluateWithTimeout(
        webView: WKWebView,
        kind: NativeRichRenderKind,
        source: String,
        isDark: Bool,
        isIncreaseContrast: Bool,
        maxWidth: Double,
        capturedGen: UInt64
    ) async -> RichRendererJSMetrics? {
        let args: [String: Any] = [
            "kind": kind.rawValue,
            "source": source,
            "isDark": isDark,
            "isIncreaseContrast": isIncreaseContrast,
            "maxWidth": maxWidth,
        ]

        let timeoutNs = UInt64(NativeRichContentLimits.renderTimeoutSeconds * 1_000_000_000)

        return await withCheckedContinuation { cont in
            let oneShot = RichRendererOneShotContinuation(cont)

            let timeoutTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: timeoutNs)
                guard !Task.isCancelled else { return }
                if !oneShot.isCompleted {
                    // Tear down wedged WebView on timeout so pathological input cannot stall future renders.
                    if self?.wipeGeneration == capturedGen {
                        self?.teardownWebView()
                    }
                    oneShot.resume(returning: nil)
                }
            }

            webView.callAsyncJavaScript(
                Self.renderInvocationJSBody,
                arguments: args,
                in: nil,
                in: .page
            ) { result in
                timeoutTask.cancel()
                switch result {
                case .success(let raw):
                    if let dict = raw as? [String: Any] {
                        let ok = (dict["ok"] as? Bool) ?? false
                        let width = (dict["width"] as? Double) ?? (dict["width"] as? NSNumber)?.doubleValue ?? 0
                        let height = (dict["height"] as? Double) ?? (dict["height"] as? NSNumber)?.doubleValue ?? 0
                        let descent = (dict["descent"] as? NSNumber)?.doubleValue ?? 0
                        oneShot.resume(returning: RichRendererJSMetrics(ok: ok, width: width, height: height, descent: descent))
                    } else {
                        oneShot.resume(returning: nil)
                    }
                case .failure:
                    oneShot.resume(returning: nil)
                }
            }
        }
    }

    private func ensureSandboxedWebViewReady(
        capturedGen: UInt64,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) async -> Bool {
        if webHost.webView != nil, navDelegate?.hasLoadedInitialShell == true {
            return true
        }

        // Fail closed: require network-blocking WKContentRuleList before instantiating WebView.
        guard let ruleList = await compileContentRuleListIfNeeded(),
              wipeGeneration == capturedGen,
              !isLockedProvider() else {
            return false
        }

        let assets = loadBundledAssets()
        guard assets.mermaidJS != nil || (assets.katexJS != nil && assets.katexCSS != nil) else {
            return false
        }

        teardownWebView()

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.preferences.isFraudulentWebsiteWarningEnabled = false
        // Zero WKScriptMessageHandlers registered; strictly one-way callAsyncJavaScript.
        let controller = WKUserContentController()
        controller.add(ruleList)
        config.userContentController = controller

        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 680, height: 800), configuration: config)
        let delegate = SandboxedNavigationDelegate(onProcessTerminated: { [weak self] in
            self?.teardownWebView()
        })
        view.navigationDelegate = delegate
        view.uiDelegate = delegate

        webHost.attach(webView: view)
        self.navDelegate = delegate
        self.loadedShellHasMermaid = (assets.mermaidJS != nil)
        self.loadedShellHasKaTeX = (assets.katexJS != nil && assets.katexCSS != nil)

        let nonce = Self.generateRandomHexNonce(byteCount: 16)
        let html = Self.buildSandboxedShellHTML(nonce: nonce, assets: assets)

        let loaded: Bool = await withCheckedContinuation { cont in
            delegate.onInitialLoadComplete = { success in
                cont.resume(returning: success)
            }
            view.loadHTMLString(html, baseURL: nil)
        }

        guard loaded, wipeGeneration == capturedGen, !isLockedProvider() else {
            teardownWebView()
            return false
        }
        return true
    }

    private func teardownWebView() {
        let pendingLoad = navDelegate?.onInitialLoadComplete
        navDelegate?.onInitialLoadComplete = nil
        navDelegate?.onProcessTerminated = nil
        pendingLoad?(false)
        webHost.teardown()
        navDelegate = nil
        loadedShellHasMermaid = false
        loadedShellHasKaTeX = false
    }

    private func compileContentRuleListIfNeeded() async -> WKContentRuleList? {
        if let existing = contentRuleList {
            return existing
        }

        guard let store = WKContentRuleListStore.default() else {
            Self.logger.error("WKContentRuleListStore.default() unavailable; failing closed to source.")
            return nil
        }
        let result: RichRendererRuleListResult = await withCheckedContinuation { cont in
            store.compileContentRuleList(
                forIdentifier: NativeRichRendererSecurityPolicy.contentRuleListIdentifier,
                encodedContentRuleList: NativeRichRendererSecurityPolicy.contentBlockingRuleListJSON
            ) { ruleList, error in
                let nsError = error as NSError?
                cont.resume(returning: RichRendererRuleListResult(
                    ruleList: ruleList,
                    errorDomain: nsError?.domain,
                    errorCode: nsError?.code,
                    errorDescription: nsError?.localizedDescription
                ))
            }
        }
        if let compiled = result.ruleList {
            contentRuleList = compiled
            return compiled
        }
        let domain = result.errorDomain ?? "WKErrorDomain"
        let code = result.errorCode ?? -1
        let reason = result.errorDescription ?? "unknown compilation failure"
        Self.logger.error(
            "Failed to compile sandboxed rich-renderer content rule list (domain: \(domain, privacy: .public), code: \(code, privacy: .public), reason: \(reason, privacy: .public)); failing closed to source."
        )
        return nil
    }

    // MARK: - Bundled Offline Assets Loader

    private func loadBundledAssets() -> BundledAssets {
        if let cachedAssets { return cachedAssets }
        let mermaidJS = Self.loadBundleText(name: "mermaid.min", ext: "js")
        let katexJS = Self.loadBundleText(name: "katex.min", ext: "js")
        let katexCSS = Self.loadBundleText(name: "katex-inlined.min", ext: "css")
        let assets = BundledAssets(mermaidJS: mermaidJS, katexJS: katexJS, katexCSS: katexCSS)
        cachedAssets = assets
        return assets
    }

    private static func loadBundleText(name: String, ext: String) -> String? {
        var candidates: [URL] = []
        #if SWIFT_PACKAGE
        if let url = Bundle.module.url(
            forResource: name,
            withExtension: ext,
            subdirectory: richRenderersSubdirectory
        ) {
            candidates.append(url)
        }
        if let url = Bundle.module.url(forResource: name, withExtension: ext) {
            candidates.append(url)
        }
        #endif
        if let url = Bundle.main.url(
            forResource: name,
            withExtension: ext,
            subdirectory: richRenderersSubdirectory
        ) {
            candidates.append(url)
        }
        if let url = Bundle.main.url(forResource: name, withExtension: ext) {
            candidates.append(url)
        }
        for url in candidates {
            if let text = try? String(contentsOf: url, encoding: .utf8), !text.isEmpty {
                return text
            }
        }
        return nil
    }

    private static func generateRandomHexNonce(byteCount: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: max(16, byteCount))
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if status != errSecSuccess {
            for idx in bytes.indices {
                bytes[idx] = UInt8.random(in: 0...255)
            }
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private static func escapeClosingScriptTag(_ script: String) -> String {
        script.replacingOccurrences(of: "</script", with: "<\\/script", options: .caseInsensitive)
    }

    private static func escapeClosingStyleTag(_ css: String) -> String {
        css.replacingOccurrences(of: "</style", with: "<\\/style", options: .caseInsensitive)
    }

    private static func buildSandboxedShellHTML(nonce: String, assets: BundledAssets) -> String {
        let csp = NativeRichRendererSecurityPolicy.buildCSPHeader(nonce: nonce)
        let katexStyle = assets.katexCSS.map { "<style>\(escapeClosingStyleTag($0))</style>" } ?? ""
        let mermaidScript = assets.mermaidJS.map {
            "<script nonce=\"\(nonce)\">\(escapeClosingScriptTag($0))</script>"
        } ?? ""
        let katexScript = assets.katexJS.map {
            "<script nonce=\"\(nonce)\">\(escapeClosingScriptTag($0))</script>"
        } ?? ""

        return """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">
        <meta http-equiv="Content-Security-Policy" content="\(csp)">
        \(katexStyle)
        <style>
        html, body {
          margin: 0;
          padding: 0;
          background: transparent;
          overflow: hidden;
          font-family: -apple-system, BlinkMacSystemFont, sans-serif;
          -webkit-font-smoothing: antialiased;
        }
        #pa-root {
          display: inline-block;
          box-sizing: border-box;
          background: transparent;
        }
        #pa-root.pa-dark { color: #f5f5f7; }
        #pa-root.pa-light { color: #1d1d1f; }
        #pa-root.pa-block-math {
          padding: 8px 12px;
          font-size: 16px;
        }
        #pa-root.pa-inline-math {
          padding: 1px 2px;
          font-size: 14px;
          line-height: 1.25;
        }
        #pa-root.pa-mermaid {
          padding: 10px;
        }
        #pa-root svg {
          display: block;
          max-width: 100%;
          height: auto;
        }
        </style>
        </head>
        <body>
        <div id="pa-root"></div>
        \(mermaidScript)
        \(katexScript)
        <script nonce="\(nonce)">
        window.__paRenderSeq = 0;
        window.__paSanitizeSvg = function(container) {
          var forbidden = container.querySelectorAll('script, foreignObject, iframe, object, embed, link, meta, audio, video, form, input');
          for (var i = 0; i < forbidden.length; i++) {
            forbidden[i].remove();
          }
          var all = container.querySelectorAll('*');
          for (var j = 0; j < all.length; j++) {
            var el = all[j];
            var attrs = Array.prototype.slice.call(el.attributes || []);
            for (var k = 0; k < attrs.length; k++) {
              var name = attrs[k].name.toLowerCase();
              var val = String(attrs[k].value || '').trim().toLowerCase();
              if (name.indexOf('on') === 0) {
                el.removeAttribute(attrs[k].name);
              } else if (name === 'href' || name === 'xlink:href' || name === 'src') {
                if (val.indexOf('#') !== 0) {
                  el.removeAttribute(attrs[k].name);
                }
              }
            }
          }
        };
        </script>
        </body>
        </html>
        """
    }

    /// Invoked via `callAsyncJavaScript` with `arguments: [kind, source, isDark, isIncreaseContrast, maxWidth]`.
    private static let renderInvocationJSBody = """
    const root = document.getElementById('pa-root');
    if (!root) return { ok: false, width: 0, height: 0, error: 'Missing root container.' };
    root.innerHTML = '';
    root.className = isDark ? 'pa-dark' : 'pa-light';
    root.style.maxWidth = Math.max(240, Math.min(2400, Number(maxWidth) || 640)) + 'px';

    try {
      if (kind === 'mermaid') {
        if (typeof mermaid === 'undefined' || !mermaid || typeof mermaid.render !== 'function') {
          return { ok: false, width: 0, height: 0, error: 'Mermaid renderer not bundled.' };
        }
        root.classList.add('pa-mermaid');
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          htmlLabels: false,
          theme: isDark ? 'dark' : 'default',
          flowchart: { htmlLabels: false },
          class: { htmlLabels: false }
        });
        await mermaid.parse(String(source));
        window.__paRenderSeq = (window.__paRenderSeq || 0) + 1;
        const diagramId = 'pa_mmd_' + window.__paRenderSeq;
        const rendered = await mermaid.render(diagramId, String(source));
        const svgText = rendered && typeof rendered.svg === 'string' ? rendered.svg : '';
        if (!svgText) {
          return { ok: false, width: 0, height: 0, error: 'Empty Mermaid SVG.' };
        }
        root.innerHTML = svgText;
        if (typeof window.__paSanitizeSvg === 'function') {
          window.__paSanitizeSvg(root);
        }
        const stray = document.getElementById('d' + diagramId);
        if (stray) stray.remove();
        const rect = root.getBoundingClientRect();
        return { ok: rect.width > 1 && rect.height > 1, width: rect.width, height: rect.height };
      }

      if (kind === 'mathBlock' || kind === 'mathInline') {
        if (typeof katex === 'undefined' || !katex || typeof katex.render !== 'function') {
          return { ok: false, width: 0, height: 0, error: 'KaTeX renderer not bundled.' };
        }
        const isBlock = (kind === 'mathBlock');
        root.classList.add(isBlock ? 'pa-block-math' : 'pa-inline-math');
        const target = document.createElement(isBlock ? 'div' : 'span');
        root.appendChild(target);
        katex.render(String(source), target, {
          displayMode: isBlock,
          throwOnError: true,
          strict: false,
          trust: false,
          maxSize: 500,
          maxExpand: 1000,
          output: 'html'
        });
        // The inlined KaTeX fonts load on first use; measuring with fallback metrics clips the snapshot.
        void root.offsetWidth;
        if (document.fonts && document.fonts.ready) await document.fonts.ready;
        const rect = root.getBoundingClientRect();
        let descent = 0;
        if (!isBlock) {
          // A zero-size inline-block sits on the baseline, so SwiftUI can align the image to the prose.
          const probe = document.createElement('span');
          probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
          target.appendChild(probe);
          descent = rect.bottom - probe.getBoundingClientRect().bottom;
          probe.remove();
        }
        return { ok: rect.width > 1 && rect.height > 1, width: rect.width, height: rect.height, descent: descent };
      }

      return { ok: false, width: 0, height: 0, error: 'Unknown kind.' };
    } catch (err) {
      root.innerHTML = '';
      return { ok: false, width: 0, height: 0, error: String(err && err.message ? err.message : err) };
    }
    """

    private func encodePNG(from cgImage: CGImage) -> Data? {
        let mutableData = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(
            mutableData,
            UTType.png.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        CGImageDestinationAddImage(dest, cgImage, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        let out = mutableData as Data
        return out.isEmpty || out.count > NativeChatImageLimits.maxImageBytes ? nil : out
    }

    // MARK: - Navigation & UI Delegate (Cancels Every Navigation After Initial Shell)

    @MainActor
    private final class SandboxedNavigationDelegate: NSObject, WKNavigationDelegate, WKUIDelegate {
        var hasLoadedInitialShell = false
        var onInitialLoadComplete: ((Bool) -> Void)?
        var onProcessTerminated: (() -> Void)?

        init(onProcessTerminated: @escaping () -> Void) {
            self.onProcessTerminated = onProcessTerminated
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
        ) {
            let allowed = NativeRichRendererSecurityPolicy.isAllowedNavigation(
                url: navigationAction.request.url,
                hasLoadedInitialShell: hasLoadedInitialShell
            )
            decisionHandler(allowed ? .allow : .cancel)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationResponse: WKNavigationResponse,
            decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
        ) {
            decisionHandler(hasLoadedInitialShell ? .cancel : .allow)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            hasLoadedInitialShell = true
            let cb = onInitialLoadComplete
            onInitialLoadComplete = nil
            cb?(true)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
            let cb = onInitialLoadComplete
            onInitialLoadComplete = nil
            cb?(false)
        }

        func webView(
            _ webView: WKWebView,
            didFailProvisionalNavigation navigation: WKNavigation!,
            withError error: any Error
        ) {
            let cb = onInitialLoadComplete
            onInitialLoadComplete = nil
            cb?(false)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            hasLoadedInitialShell = false
            let cb = onInitialLoadComplete
            onInitialLoadComplete = nil
            cb?(false)
            onProcessTerminated?()
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            nil
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptAlertPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor () -> Void
        ) {
            completionHandler()
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptConfirmPanelWithMessage message: String,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor (Bool) -> Void
        ) {
            completionHandler(false)
        }

        func webView(
            _ webView: WKWebView,
            runJavaScriptTextInputPanelWithPrompt prompt: String,
            defaultText: String?,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor (String?) -> Void
        ) {
            completionHandler(nil)
        }
    }
}

// MARK: - Mermaid Diagram Card View (Light & Dark, Copy Source, Fallback to Source)

struct MacMermaidDiagramCardView: View {
    let blockID: String
    let source: String
    let isComplete: Bool
    let isStreaming: Bool
    let isLocked: Bool
    let onCopySource: (String, String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @State private var rendered: MacSandboxedRichRenderer.RenderedSnapshot?
    @State private var isRendering = false
    @State private var didFail = false
    @State private var showingSource = false
    @State private var isHovered = false

    private var isDark: Bool { colorScheme == .dark }
    private var isIncreaseContrast: Bool { colorSchemeContrast == .increased }

    private var shouldAttemptRender: Bool {
        NativeChatMermaidDetector.shouldRenderMermaid(
            source: source,
            isStreaming: isStreaming,
            isFenceClosed: isComplete,
            isLocked: isLocked
        ) && MacSandboxedRichRenderer.shared.hasBundledMermaidAsset
    }

    private var quietFill: Color {
        if isDark {
            return Color.primary.opacity(isIncreaseContrast ? 0.11 : 0.065)
        }
        return Color.primary.opacity(isIncreaseContrast ? 0.07 : 0.04)
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text("mermaid")
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)

                if isRendering && rendered == nil {
                    ProgressView()
                        .controlSize(.mini)
                }

                Spacer(minLength: 8)

                if rendered != nil {
                    Button {
                        showingSource.toggle()
                    } label: {
                        Text(showingSource ? "Diagram" : "Source")
                            .chatPlatformTouchTarget()
                    }
                    .buttonStyle(.borderless)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("macNativeChat.mermaidToggle.\(blockID)")
                }

                Button {
                    guard !isLocked else { return }
                    onCopySource(source, "Copied diagram source")
                } label: {
                    Label("Copy source", systemImage: "doc.on.doc")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .chatPlatformTouchTarget()
                }
                .buttonStyle(.borderless)
                .disabled(isLocked)
                .opacity(
                    !ChatPlatformCapabilities.hoverHidesCopyButton || isHovered || showingSource || rendered == nil
                        ? 1
                        : 0.72
                )
                .accessibilityLabel("Copy source")
                .accessibilityIdentifier("macNativeChat.mermaidCopy.\(blockID)")
            }
            .padding(.horizontal, 12)
            .padding(.top, 7)
            .padding(.bottom, 4)

            if let rendered, !showingSource {
                Button {
                    guard !isLocked, let png = rendered.pngData else { return }
                    ChatPlatformQuickLook.presentInlineData(
                        data: png,
                        filename: "diagram.png",
                        mimeType: "image/png",
                        isLockedProvider: { isLocked }
                    )
                } label: {
                    Image(chatPlatformImage: rendered.image)
                        .resizable()
                        .interpolation(.high)
                        .aspectRatio(contentMode: .fit)
                        .frame(
                            maxWidth: .infinity,
                            maxHeight: min(560, max(120, rendered.logicalSize.height)),
                            alignment: .center
                        )
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                }
                .buttonStyle(.plain)
                .disabled(isLocked || rendered.pngData == nil)
                .help("Click to inspect diagram in Quick Look")
                .accessibilityLabel("Mermaid diagram")
                .accessibilityIdentifier("macNativeChat.mermaidImage.\(blockID)")
            } else {
                ScrollView(.horizontal, showsIndicators: true) {
                    Text(verbatim: source)
                        .font(.callout.monospaced())
                        .foregroundStyle(.primary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: true, vertical: false)
                        .padding(.horizontal, 12)
                        .padding(.top, 4)
                        .padding(.bottom, 10)
                }
            }
        }
        .background(quietFill, in: shape)
        .overlay(
            shape.stroke(
                ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.85 : 0.40),
                lineWidth: isIncreaseContrast ? 1.0 : 0.75
            )
        )
        .onHover { hovering in
            isHovered = hovering
        }
        .chatPlatformTouchContextMenu {
            if !isLocked {
                Button("Copy source") {
                    onCopySource(source, "Copied diagram source")
                }
                if rendered != nil {
                    Button(showingSource ? "Show Diagram" : "Show Source") {
                        showingSource.toggle()
                    }
                }
                if let png = rendered?.pngData {
                    Button("Open in Quick Look") {
                        ChatPlatformQuickLook.presentInlineData(
                            data: png,
                            filename: "diagram.png",
                            mimeType: "image/png",
                            isLockedProvider: { isLocked }
                        )
                    }
                }
            }
        }
        .task(id: "\(NativeRichRendererSecurityPolicy.cacheKey(kind: .mermaid, source: source, isDark: isDark, isIncreaseContrast: isIncreaseContrast, maxWidthBucket: 640)):\(shouldAttemptRender)") {
            guard shouldAttemptRender else {
                rendered = nil
                isRendering = false
                didFail = false
                return
            }
            if let hit = MacSandboxedRichRenderer.shared.cachedSnapshot(
                kind: .mermaid,
                source: source,
                isDark: isDark,
                isIncreaseContrast: isIncreaseContrast,
                maxWidth: 640
            ) {
                rendered = hit
                isRendering = false
                didFail = false
                return
            }
            isRendering = true
            didFail = false
            let result = await MacSandboxedRichRenderer.shared.renderMermaid(
                source: source,
                isDark: isDark,
                isIncreaseContrast: isIncreaseContrast,
                maxWidth: 640,
                isLockedProvider: { isLocked }
            )
            guard !Task.isCancelled else { return }
            isRendering = false
            rendered = result
            didFail = (result == nil)
        }
    }
}

// MARK: - Block LaTeX Math Card View (Light & Dark, Copy Source, Fallback to Source)

struct MacMathBlockCardView: View {
    let blockID: String
    let tex: String
    let isStreaming: Bool
    let isLocked: Bool
    let onCopySource: (String, String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @State private var rendered: MacSandboxedRichRenderer.RenderedSnapshot?
    @State private var isHovered = false

    private var isDark: Bool { colorScheme == .dark }
    private var isIncreaseContrast: Bool { colorSchemeContrast == .increased }

    private var shouldAttemptRender: Bool {
        NativeChatMermaidDetector.shouldRenderMath(
            tex: tex,
            isStreaming: isStreaming,
            isLocked: isLocked
        ) && MacSandboxedRichRenderer.shared.hasBundledKaTeXAssets
    }

    private var quietFill: Color {
        if isDark {
            return Color.primary.opacity(isIncreaseContrast ? 0.09 : 0.05)
        }
        return Color.primary.opacity(isIncreaseContrast ? 0.06 : 0.03)
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            if let rendered {
                ScrollView(.horizontal, showsIndicators: false) {
                    Button {
                        guard !isLocked, let png = rendered.pngData else { return }
                        ChatPlatformQuickLook.presentInlineData(
                            data: png,
                            filename: "equation.png",
                            mimeType: "image/png",
                            isLockedProvider: { isLocked }
                        )
                    } label: {
                        Image(chatPlatformImage: rendered.image)
                            .resizable()
                            .interpolation(.high)
                            .aspectRatio(contentMode: .fit)
                            .frame(
                                width: rendered.logicalSize.width,
                                height: rendered.logicalSize.height
                            )
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            // `maxWidth: .infinity` does not expand inside a horizontal ScrollView.
                            .containerRelativeFrame(.horizontal) { length, _ in
                                max(length, rendered.logicalSize.width + 24)
                            }
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked || rendered.pngData == nil)
                    .help("Tap to inspect equation in Quick Look")
                }
                .accessibilityLabel("Math expression: \(tex)")
                .accessibilityIdentifier("macNativeChat.mathBlockImage.\(blockID)")
            } else {
                ScrollView(.horizontal, showsIndicators: true) {
                    Text(verbatim: tex)
                        .font(.callout.monospaced())
                        .foregroundStyle(.primary)
                        .textSelection(.enabled)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(quietFill, in: shape)
        .overlay(
            shape.stroke(
                ChatPlatformColors.separator.opacity(isIncreaseContrast ? 0.80 : 0.35),
                lineWidth: isIncreaseContrast ? 1.0 : 0.75
            )
        )
        .overlay(alignment: .topTrailing) {
            Button {
                guard !isLocked else { return }
                onCopySource(tex, "Copied LaTeX source")
            } label: {
                Label("Copy source", systemImage: "doc.on.doc")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .chatPlatformTouchTarget()
            }
            .buttonStyle(.borderless)
            .disabled(isLocked)
            .opacity(!ChatPlatformCapabilities.hoverHidesCopyButton || isHovered || rendered == nil ? 1 : 0.0)
            .accessibilityLabel("Copy source")
            .accessibilityIdentifier("macNativeChat.mathBlockCopy.\(blockID)")
            .padding(4)
        }
        .contextMenu {
            Button("Copy source") {
                onCopySource(tex, "Copied LaTeX source")
            }
        }
        .onHover { hovering in
            isHovered = hovering
        }
        .task(id: "\(NativeRichRendererSecurityPolicy.cacheKey(kind: .mathBlock, source: tex, isDark: isDark, isIncreaseContrast: isIncreaseContrast, maxWidthBucket: 640)):\(shouldAttemptRender)") {
            guard shouldAttemptRender else {
                rendered = nil
                return
            }
            if let hit = MacSandboxedRichRenderer.shared.cachedSnapshot(
                kind: .mathBlock,
                source: tex,
                isDark: isDark,
                isIncreaseContrast: isIncreaseContrast,
                maxWidth: 640
            ) {
                rendered = hit
                return
            }
            let result = await MacSandboxedRichRenderer.shared.renderMath(
                tex: tex,
                displayMode: true,
                isDark: isDark,
                isIncreaseContrast: isIncreaseContrast,
                maxWidth: 640,
                isLockedProvider: { isLocked }
            )
            guard !Task.isCancelled else { return }
            rendered = result
        }
    }
}

// MARK: - Inline LaTeX Math Prose View (Flows Inside SwiftUI Text)

struct MacInlineMathProseView: View {
    let tokens: [NativeInlineMathToken]
    let font: Font
    let codeFont: Font
    let color: Color
    let italic: Bool
    let strikethrough: Bool
    let isStreaming: Bool
    let isLocked: Bool
    let renderInlineMarkdown: (String) -> Text
    let onCopySource: (String, String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @State private var renderedByKey: [String: MacSandboxedRichRenderer.RenderedSnapshot] = [:]

    private var isDark: Bool { colorScheme == .dark }
    private var isIncreaseContrast: Bool { colorSchemeContrast == .increased }

    private var mathItems: [(key: String, tex: String, displayMode: Bool)] {
        var result: [(String, String, Bool)] = []
        var seen: Set<String> = []
        for token in tokens {
            if case .math(let tex, let displayMode, _) = token {
                let key = "\(displayMode ? "b" : "i"):\(tex)"
                if seen.insert(key).inserted {
                    result.append((key, tex, displayMode))
                }
            }
        }
        return result
    }

    private var shouldAttemptRender: Bool {
        !isStreaming && !isLocked && MacSandboxedRichRenderer.shared.hasBundledKaTeXAssets
    }

    var body: some View {
        composedText
            .lineSpacing(4.5)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            .contextMenu {
                if let firstMath = mathItems.first {
                    Button("Copy source") {
                        onCopySource(firstMath.tex, "Copied LaTeX source")
                    }
                }
            }
            .task(id: "\(mathItems.map(\.key).joined(separator: "|")):\(isDark):\(isIncreaseContrast):\(shouldAttemptRender)") {
                guard shouldAttemptRender else {
                    renderedByKey.removeAll()
                    return
                }
                var updated: [String: MacSandboxedRichRenderer.RenderedSnapshot] = [:]
                for item in mathItems {
                    guard NativeChatMermaidDetector.shouldRenderMath(
                        tex: item.tex,
                        isStreaming: isStreaming,
                        isLocked: isLocked
                    ) else {
                        continue
                    }
                    let kind: NativeRichRenderKind = item.displayMode ? .mathBlock : .mathInline
                    if let hit = MacSandboxedRichRenderer.shared.cachedSnapshot(
                        kind: kind,
                        source: item.tex,
                        isDark: isDark,
                        isIncreaseContrast: isIncreaseContrast,
                        maxWidth: 640
                    ) {
                        updated[item.key] = hit
                    } else if let rendered = await MacSandboxedRichRenderer.shared.renderMath(
                        tex: item.tex,
                        displayMode: item.displayMode,
                        isDark: isDark,
                        isIncreaseContrast: isIncreaseContrast,
                        maxWidth: 640,
                        isLockedProvider: { isLocked }
                    ) {
                        guard !Task.isCancelled else { return }
                        updated[item.key] = rendered
                    }
                }
                guard !Task.isCancelled else { return }
                renderedByKey = updated
            }
    }

    private var composedText: Text {
        tokens.reduce(Text("")) { partial, token in
            switch token {
            case .text(let segment):
                return partial + renderInlineMarkdown(segment)
            case .math(let tex, let displayMode, let raw):
                let key = "\(displayMode ? "b" : "i"):\(tex)"
                if let snap = renderedByKey[key] {
                    // Drop the image by its measured descent so its baseline matches the prose.
                    return partial + Text(Image(chatPlatformImage: snap.image)).baselineOffset(-snap.descent)
                }
                var fallback = Text(verbatim: raw).font(codeFont).foregroundStyle(color)
                if italic { fallback = fallback.italic() }
                if strikethrough { fallback = fallback.strikethrough(true, color: color) }
                return partial + fallback
            }
        }
    }
}
