#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
@preconcurrency import QuickLook
@preconcurrency import QuickLookUI

/// Handle representing an active macOS Quick Look download or `QLPreviewPanel` preview,
/// allowing immediate cancellation, dismissal, and per-preview temp directory cleanup.
@MainActor
public final class MacQuickLookPresentationHandle {
    private var cancelHandler: ((QuickLookCancelReason?) -> Void)?

    init(cancelHandler: @escaping (QuickLookCancelReason?) -> Void) {
        self.cancelHandler = cancelHandler
    }

    public func cancelAndDismiss(notifyReason: QuickLookCancelReason?) {
        guard let handler = cancelHandler else { return }
        cancelHandler = nil
        handler(notifyReason)
    }
}

/// Native macOS `QLPreviewPanel` presenter for same-origin authenticated session and
/// planner artifacts (`PA-421`, mirrors iOS `PA-351` `QuickLookPresenter`).
///
/// Security & cleanup invariants:
/// - Validates `url` strictly against `OriginGuard` same-origin; refuses cross-origin redirects.
/// - Reuses strictly matching session cookies from `SessionCookieProvider` (Keychain first,
///   fallback `WKWebsiteDataStore.default().httpCookieStore`) on an ephemeral `URLSession`.
/// - Enforces `QuickLookLimits.maxDownloadBytes` (20 MiB) while streaming bytes into memory.
/// - Stages previews into isolated per-preview temp directories via `QuickLookTempStaging`
///   (`0700` dir / `0600` file, `isExcludedFromBackup = true`) and deletes them immediately
///   on dismiss, replacement, cancel, App Lock, logout, server switch/delete, or termination.
/// - Never logs artifact bytes, filenames, URLs, or cookies.
@MainActor
public final class MacQuickLookPresenter {
    public static let shared = MacQuickLookPresenter()

    private struct ActiveSession {
        let id: UUID
        let request: QuickLookRequest
        var fetchTask: Task<Void, Never>?
        var stagedDirectoryURL: URL?
        var isPresented: Bool
        var onComplete: (@MainActor (QuickLookResultPayload) -> Void)?
    }

    private let staging = QuickLookTempStaging()
    private let dataSource = MacQuickLookDataSource()
    private var activeSession: ActiveSession?
    private weak var observedPanel: QLPreviewPanel?
    nonisolated(unsafe) private var closeObserver: NSObjectProtocol?

    private init() {}

    deinit {
        if let closeObserver {
            NotificationCenter.default.removeObserver(closeObserver)
        }
    }

    public func pruneStalePreviews() {
        _ = staging.pruneStaleDirectories()
    }

    @discardableResult
    public func present(
        request: QuickLookRequest,
        originGuard: OriginGuard,
        cookieProvider: SessionCookieProvider,
        isLockedProvider: @escaping @MainActor () -> Bool,
        onPresented: (@MainActor () -> Void)? = nil,
        onComplete: @escaping @MainActor (QuickLookResultPayload) -> Void
    ) -> MacQuickLookPresentationHandle? {
        guard !isLockedProvider() else {
            onComplete(.cancelled(requestId: request.requestId, reason: .locked))
            return nil
        }
        guard let targetURL = URL(string: request.url),
              originGuard.isSameOriginNavigation(url: targetURL) else {
            onComplete(.cancelled(requestId: request.requestId, reason: .unauthorizedOrigin))
            return nil
        }
        guard QuickLookMimeAllowlist.normalize(request.mimeType) != nil else {
            onComplete(.cancelled(requestId: request.requestId, reason: .failed))
            return nil
        }

        _ = staging.pruneStaleDirectories()

        // Replace any in-flight or open preview cleanly, deleting its temp directory first.
        finishActiveSession(reason: .dismissed, hidePanel: false)

        let sessionID = UUID()
        var session = ActiveSession(
            id: sessionID,
            request: request,
            fetchTask: nil,
            stagedDirectoryURL: nil,
            isPresented: false,
            onComplete: onComplete
        )

        let fetchTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let cookieHeader = await cookieProvider.cookieHeader(for: targetURL)
            guard !Task.isCancelled, self.activeSession?.id == sessionID else { return }
            guard !isLockedProvider() else {
                self.finishSession(id: sessionID, reason: .locked, hidePanel: true)
                return
            }

            let downloadResult = await Self.downloadAuthenticatedArtifact(
                url: targetURL,
                originGuard: originGuard,
                cookieHeader: cookieHeader
            )
            guard !Task.isCancelled, self.activeSession?.id == sessionID else { return }
            guard !isLockedProvider() else {
                self.finishSession(id: sessionID, reason: .locked, hidePanel: true)
                return
            }

            let downloadedData: Data
            switch downloadResult {
            case .success(let data):
                downloadedData = data
            case .failure(let reason):
                self.finishSession(id: sessionID, reason: reason, hidePanel: false)
                return
            }

            let staged: (directoryURL: URL, fileURL: URL)
            do {
                staged = try self.staging.stage(
                    data: downloadedData,
                    filename: request.filename,
                    mimeType: request.mimeType
                )
            } catch QuickLookStagingError.tooLarge {
                self.finishSession(id: sessionID, reason: .tooLarge, hidePanel: false)
                return
            } catch {
                self.finishSession(id: sessionID, reason: .failed, hidePanel: false)
                return
            }

            guard !Task.isCancelled,
                  self.activeSession?.id == sessionID,
                  !isLockedProvider() else {
                self.staging.cleanup(directoryURL: staged.directoryURL)
                if self.activeSession?.id == sessionID {
                    self.finishSession(id: sessionID, reason: isLockedProvider() ? .locked : .dismissed, hidePanel: true)
                }
                return
            }

            self.activeSession?.stagedDirectoryURL = staged.directoryURL
            self.activeSession?.isPresented = true
            self.activeSession?.fetchTask = nil

            let previewItem = MacQuickLookPreviewItem(fileURL: staged.fileURL, title: request.filename)
            self.dataSource.setItem(previewItem)
            self.showPanel()
            onPresented?()
        }

        session.fetchTask = fetchTask
        activeSession = session

        return MacQuickLookPresentationHandle { [weak self] reason in
            self?.finishSession(id: sessionID, reason: reason, hidePanel: true)
        }
    }

    /// Presents already-fetched or inline base64 image bytes strictly in memory -> isolated
    /// `0700`/`0600` `QuickLookTempStaging` directory -> `QLPreviewPanel` (PA-439).
    /// Temp files are deleted immediately on panel close, replacement, App Lock, logout,
    /// server switch, or termination via `finishActiveSession` / `cancelAndDismissAll`.
    @discardableResult
    public func presentInlineData(
        data: Data,
        filename: String,
        mimeType: String,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) -> Bool {
        guard !isLockedProvider(),
              !data.isEmpty,
              let normalizedMime = QuickLookMimeAllowlist.normalize(mimeType),
              QuickLookRequestValidator.isWithinDownloadCap(data.count) else {
            return false
        }

        _ = staging.pruneStaleDirectories()
        finishActiveSession(reason: .dismissed, hidePanel: false)

        let safeFilename = (try? QuickLookRequestValidator.sanitizeFilename(filename, mimeType: normalizedMime))
            ?? "image.\(QuickLookMimeAllowlist.preferredExtension(for: normalizedMime))"
        let staged: (directoryURL: URL, fileURL: URL)
        do {
            staged = try staging.stage(
                data: data,
                filename: safeFilename,
                mimeType: normalizedMime
            )
        } catch {
            return false
        }

        guard !isLockedProvider() else {
            staging.cleanup(directoryURL: staged.directoryURL)
            return false
        }

        let sessionID = UUID()
        let syntheticRequest = QuickLookRequest(
            requestId: "inline-\(sessionID.uuidString)",
            url: "",
            filename: safeFilename,
            mimeType: normalizedMime,
            allowMarkup: false
        )
        activeSession = ActiveSession(
            id: sessionID,
            request: syntheticRequest,
            fetchTask: nil,
            stagedDirectoryURL: staged.directoryURL,
            isPresented: true,
            onComplete: nil
        )

        let previewItem = MacQuickLookPreviewItem(fileURL: staged.fileURL, title: safeFilename)
        dataSource.setItem(previewItem)
        showPanel()
        return true
    }

    /// Immediately cancels any in-flight fetch, hides `QLPreviewPanel` (if instantiated),
    /// and deletes every staged preview directory under `QuickLookTempStaging`.
    public func cancelAndDismissAll(reason: QuickLookCancelReason?) {
        finishActiveSession(reason: reason, hidePanel: true)
        _ = staging.removeAll()
    }

    // MARK: - QLPreviewPanelController Hooks

    func acceptsPreviewPanelControl() -> Bool {
        activeSession?.isPresented == true
    }

    func beginPreviewPanelControl(_ panel: QLPreviewPanel) {
        installCloseObserverIfNeeded(on: panel)
        panel.dataSource = dataSource
        panel.currentPreviewItemIndex = 0
        panel.reloadData()
    }

    func endPreviewPanelControl(_ panel: QLPreviewPanel) {
        if (panel.dataSource as AnyObject?) === dataSource {
            dataSource.setItem(nil)
            panel.reloadData()
            panel.dataSource = nil
        }
        if activeSession?.isPresented == true {
            finishActiveSession(reason: .unmodified, hidePanel: false)
        }
    }

    // MARK: - Panel Lifecycle

    private func showPanel() {
        let panel: QLPreviewPanel = QLPreviewPanel.shared()
        installCloseObserverIfNeeded(on: panel)
        panel.dataSource = dataSource
        panel.currentPreviewItemIndex = 0
        panel.reloadData()
        panel.makeKeyAndOrderFront(nil)
        panel.updateController()
    }

    private func installCloseObserverIfNeeded(on panel: QLPreviewPanel) {
        guard observedPanel !== panel else { return }
        if let closeObserver {
            NotificationCenter.default.removeObserver(closeObserver)
            self.closeObserver = nil
        }
        observedPanel = panel
        closeObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.willCloseNotification,
            object: panel,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.activeSession?.isPresented == true {
                    self.finishActiveSession(reason: .unmodified, hidePanel: false)
                } else {
                    self.dataSource.setItem(nil)
                }
            }
        }
    }

    private func finishSession(id: UUID, reason: QuickLookCancelReason?, hidePanel: Bool) {
        guard activeSession?.id == id else { return }
        finishActiveSession(reason: reason, hidePanel: hidePanel)
    }

    private func finishActiveSession(reason: QuickLookCancelReason?, hidePanel: Bool) {
        guard let session = activeSession else {
            dataSource.setItem(nil)
            if hidePanel {
                clearAndHidePanelIfExists()
            }
            return
        }
        activeSession = nil
        session.fetchTask?.cancel()
        dataSource.setItem(nil)
        if hidePanel {
            clearAndHidePanelIfExists()
        } else if QLPreviewPanel.sharedPreviewPanelExists() {
            let panel: QLPreviewPanel = QLPreviewPanel.shared()
            if (panel.dataSource as AnyObject?) === dataSource {
                panel.reloadData()
                panel.dataSource = nil
            }
        }
        if let dir = session.stagedDirectoryURL {
            staging.cleanup(directoryURL: dir)
        }
        if let reason, let handler = session.onComplete {
            handler(.cancelled(requestId: session.request.requestId, reason: reason))
        }
    }

    private func clearAndHidePanelIfExists() {
        guard QLPreviewPanel.sharedPreviewPanelExists() else { return }
        let panel: QLPreviewPanel = QLPreviewPanel.shared()
        if (panel.dataSource as AnyObject?) === dataSource {
            panel.reloadData()
            panel.dataSource = nil
        }
        if panel.isVisible {
            panel.orderOut(nil)
        }
    }

    // MARK: - Bounded Same-Origin Download

    private enum DownloadOutcome: Sendable {
        case success(Data)
        case failure(QuickLookCancelReason)
    }

    private static func downloadAuthenticatedArtifact(
        url: URL,
        originGuard: OriginGuard,
        cookieHeader: String?
    ) async -> DownloadOutcome {
        guard originGuard.isSameOriginNavigation(url: url) else {
            return .failure(.unauthorizedOrigin)
        }
        var urlRequest = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        urlRequest.httpMethod = "GET"
        urlRequest.httpShouldHandleCookies = false
        if let cookieHeader, !cookieHeader.isEmpty {
            urlRequest.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData

        let fetcher = BoundedSameOriginFetcher(
            originGuard: originGuard,
            maxBytes: QuickLookLimits.maxDownloadBytes
        )
        return await fetcher.fetch(request: urlRequest, configuration: cfg)
    }

    private final class BoundedSameOriginFetcher: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        private let originGuard: OriginGuard
        private let maxBytes: Int
        private let lock = NSLock()
        private var buffer = Data()
        private var failureReason: QuickLookCancelReason?
        private var continuation: CheckedContinuation<DownloadOutcome, Never>?
        private var session: URLSession?

        init(originGuard: OriginGuard, maxBytes: Int) {
            self.originGuard = originGuard
            self.maxBytes = maxBytes
            super.init()
        }

        func fetch(request: URLRequest, configuration: URLSessionConfiguration) async -> DownloadOutcome {
            let urlSession = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
            lock.withLock {
                self.session = urlSession
            }

            let task = urlSession.dataTask(with: request)
            return await withTaskCancellationHandler {
                await withCheckedContinuation { cont in
                    lock.withLock {
                        self.continuation = cont
                    }
                    task.resume()
                }
            } onCancel: {
                task.cancel()
            }
        }

        func urlSession(
            _ session: URLSession,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            MTLSChallengeHandler.handleURLSessionChallenge(
                challenge,
                originGuard: originGuard,
                completionHandler: completionHandler
            )
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            didReceive challenge: URLAuthenticationChallenge,
            completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
        ) {
            MTLSChallengeHandler.handleURLSessionChallenge(
                challenge,
                originGuard: originGuard,
                completionHandler: completionHandler
            )
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            guard let targetURL = request.url,
                  originGuard.isSameOriginNavigation(url: targetURL) else {
                lock.withLock {
                    if failureReason == nil {
                        failureReason = .unauthorizedOrigin
                    }
                }
                completionHandler(nil)
                task.cancel()
                return
            }
            completionHandler(request)
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            guard let http = response as? HTTPURLResponse else {
                fail(.fetchFailed, task: dataTask)
                completionHandler(.cancel)
                return
            }
            if (300...399).contains(http.statusCode),
               let location = http.value(forHTTPHeaderField: "Location"),
               let reqURL = dataTask.originalRequest?.url,
               let redirectURL = URL(string: location, relativeTo: reqURL)?.absoluteURL,
               !originGuard.isSameOriginNavigation(url: redirectURL) {
                fail(.unauthorizedOrigin, task: dataTask)
                completionHandler(.cancel)
                return
            }
            guard (200...299).contains(http.statusCode) else {
                fail(.fetchFailed, task: dataTask)
                completionHandler(.cancel)
                return
            }
            if http.expectedContentLength > Int64(maxBytes) {
                fail(.tooLarge, task: dataTask)
                completionHandler(.cancel)
                return
            }
            if http.expectedContentLength > 0 && http.expectedContentLength <= Int64(maxBytes) {
                lock.withLock {
                    buffer.reserveCapacity(Int(http.expectedContentLength))
                }
            }
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            let exceeded: Bool = lock.withLock {
                if buffer.count + data.count > maxBytes {
                    failureReason = .tooLarge
                    buffer.removeAll(keepingCapacity: false)
                    return true
                }
                buffer.append(data)
                return false
            }
            if exceeded {
                dataTask.cancel()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            let snapshot: (CheckedContinuation<DownloadOutcome, Never>?, QuickLookCancelReason?, Data, URLSession?) = lock.withLock {
                let cont = continuation
                continuation = nil
                let reason = failureReason
                let data = buffer
                buffer.removeAll(keepingCapacity: false)
                let urlSession = self.session
                self.session = nil
                return (cont, reason, data, urlSession)
            }

            snapshot.3?.finishTasksAndInvalidate()
            guard let cont = snapshot.0 else { return }

            if let reason = snapshot.1 {
                cont.resume(returning: .failure(reason))
                return
            }
            if let error {
                let ns = error as NSError
                if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled {
                    cont.resume(returning: .failure(.dismissed))
                } else {
                    cont.resume(returning: .failure(.fetchFailed))
                }
                return
            }
            if snapshot.2.isEmpty {
                cont.resume(returning: .failure(.fetchFailed))
            } else {
                cont.resume(returning: .success(snapshot.2))
            }
        }

        private func fail(_ reason: QuickLookCancelReason, task: URLSessionDataTask) {
            lock.withLock {
                if failureReason == nil {
                    failureReason = reason
                }
            }
            task.cancel()
        }
    }
}

private final class MacQuickLookPreviewItem: NSObject, QLPreviewItem, @unchecked Sendable {
    let previewItemURL: URL?
    let previewItemTitle: String?

    init(fileURL: URL, title: String) {
        self.previewItemURL = fileURL
        self.previewItemTitle = title
        super.init()
    }
}

private final class MacQuickLookDataSource: NSObject, QLPreviewPanelDataSource, @unchecked Sendable {
    private let lock = NSLock()
    private var item: MacQuickLookPreviewItem?

    func setItem(_ newItem: MacQuickLookPreviewItem?) {
        lock.withLock {
            item = newItem
        }
    }

    func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int {
        lock.withLock {
            item == nil ? 0 : 1
        }
    }

    func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> (any QLPreviewItem)! {
        lock.withLock {
            guard index == 0, let item else { return nil }
            return item
        }
    }
}
#endif
