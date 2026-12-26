#if canImport(UIKit)
import Foundation
import ObjectiveC
import PocketAgentCore
import UIKit
import WebKit
#if canImport(QuickLook)
import QuickLook
#endif

/// Handle representing an active Quick Look download or presented `QLPreviewController`,
/// allowing immediate cancellation, dismissal, and temporary directory cleanup on App Lock,
/// server switch, or view controller teardown.
@MainActor
public final class QuickLookPresentationHandle {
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

/// Presents Apple's native `QLPreviewController` (120 Hz zoom, AirDrop, Print, Share,
/// and Apple Pencil Markup on images & PDFs) for same-origin authenticated artifacts (PA-351).
///
/// Security & cleanup invariants:
/// - Validates `url` against `OriginGuard` same-origin only; refuses cross-origin redirects.
/// - Reuses strictly matching session cookies from `WKWebsiteDataStore.default().httpCookieStore`.
/// - Enforces `QuickLookLimits.maxDownloadBytes` (20 MiB) while streaming bytes into an
///   isolated per-preview temporary directory and wipes the directory immediately on dismiss,
///   cancel, App Lock, or teardown.
/// - Returns annotated markup bytes strictly in memory (`<= QuickLookLimits.maxAnnotatedReturnBytes`),
///   leaving the web UI untouched when cancelled or unmodified.
@MainActor
public enum QuickLookPresenter {
    private static var delegateAssociationKey: UInt8 = 0

    public static var isSupportedOnCurrentDevice: Bool {
        #if canImport(QuickLook)
        return true
        #else
        return false
        #endif
    }

    public static func pruneStalePreviews() {
        _ = QuickLookTempStaging().pruneStaleDirectories()
    }

    @discardableResult
    public static func present(
        request: QuickLookRequest,
        originGuard: OriginGuard,
        isLockedProvider: @escaping @MainActor () -> Bool,
        from presenter: UIViewController,
        onComplete: @escaping @MainActor (QuickLookResultPayload) -> Void
    ) -> QuickLookPresentationHandle? {
        #if canImport(QuickLook)
        guard !isLockedProvider() else {
            onComplete(.cancelled(requestId: request.requestId, reason: .locked))
            return nil
        }

        guard let targetURL = URL(string: request.url),
              originGuard.isSameOriginNavigation(url: targetURL) else {
            onComplete(.cancelled(requestId: request.requestId, reason: .unauthorizedOrigin))
            return nil
        }

        let staging = QuickLookTempStaging()
        _ = staging.pruneStaleDirectories()

        var didFinish = false
        var fetchTask: Task<Void, Never>?
        weak var presentedController: QLPreviewController?
        var stagedDirectoryURL: URL?

        func completeOnce(_ payload: QuickLookResultPayload) {
            guard !didFinish else { return }
            didFinish = true
            if let dir = stagedDirectoryURL {
                staging.cleanup(directoryURL: dir)
                stagedDirectoryURL = nil
            }
            onComplete(payload)
        }

        let handle = QuickLookPresentationHandle { reason in
            fetchTask?.cancel()
            fetchTask = nil
            if let ql = presentedController {
                presentedController = nil
                ql.dismiss(animated: false)
            }
            if let dir = stagedDirectoryURL {
                staging.cleanup(directoryURL: dir)
                stagedDirectoryURL = nil
            }
            if let reason {
                completeOnce(.cancelled(requestId: request.requestId, reason: reason))
            } else {
                didFinish = true
            }
        }

        fetchTask = Task { @MainActor [weak presenter] in
            let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
            guard !Task.isCancelled, !didFinish else { return }
            guard !isLockedProvider() else {
                completeOnce(.cancelled(requestId: request.requestId, reason: .locked))
                return
            }

            let cookieHeader = NativePushCookieFilter.cookieHeader(from: cookies, for: targetURL)
            let downloadResult = await downloadAuthenticatedArtifact(
                url: targetURL,
                originGuard: originGuard,
                cookieHeader: cookieHeader
            )

            guard !Task.isCancelled, !didFinish else { return }
            guard !isLockedProvider() else {
                completeOnce(.cancelled(requestId: request.requestId, reason: .locked))
                return
            }

            let downloadedData: Data
            switch downloadResult {
            case .success(let data):
                downloadedData = data
            case .failure(let reason):
                completeOnce(.cancelled(requestId: request.requestId, reason: reason))
                return
            }

            let staged: (directoryURL: URL, fileURL: URL)
            do {
                staged = try staging.stage(
                    data: downloadedData,
                    filename: request.filename,
                    mimeType: request.mimeType
                )
            } catch QuickLookStagingError.tooLarge {
                completeOnce(.cancelled(requestId: request.requestId, reason: .tooLarge))
                return
            } catch {
                completeOnce(.cancelled(requestId: request.requestId, reason: .failed))
                return
            }
            stagedDirectoryURL = staged.directoryURL

            guard let presenter,
                  presenter.presentedViewController == nil,
                  !isLockedProvider() else {
                completeOnce(.cancelled(requestId: request.requestId, reason: isLockedProvider() ? .locked : .busy))
                return
            }

            let previewItem = QuickLookPreviewItem(fileURL: staged.fileURL, title: request.filename)
            let coordinator = QuickLookCoordinator(
                request: request,
                previewItem: previewItem,
                originalData: downloadedData,
                staging: staging,
                stagedDirectoryURL: staged.directoryURL,
                isLockedProvider: isLockedProvider
            ) { payload in
                presentedController = nil
                stagedDirectoryURL = nil
                completeOnce(payload)
            }

            let qlController = QLPreviewController()
            qlController.dataSource = coordinator
            qlController.delegate = coordinator
            qlController.modalPresentationStyle = .fullScreen
            objc_setAssociatedObject(
                qlController,
                &delegateAssociationKey,
                coordinator,
                .OBJC_ASSOCIATION_RETAIN_NONATOMIC
            )

            presentedController = qlController
            presenter.present(qlController, animated: true)
        }

        return handle
        #else
        onComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
        return nil
        #endif
    }

    #if canImport(QuickLook)
    private enum DownloadOutcome {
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
                lock.lock()
                failureReason = .unauthorizedOrigin
                lock.unlock()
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
                lock.lock()
                buffer.reserveCapacity(Int(http.expectedContentLength))
                lock.unlock()
            }
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            lock.lock()
            let exceeded = buffer.count + data.count > maxBytes
            if !exceeded {
                buffer.append(data)
            } else {
                failureReason = .tooLarge
                buffer.removeAll(keepingCapacity: false)
            }
            lock.unlock()
            if exceeded {
                dataTask.cancel()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            lock.lock()
            let cont = continuation
            continuation = nil
            let reason = failureReason
            let data = buffer
            buffer.removeAll(keepingCapacity: false)
            let urlSession = self.session
            self.session = nil
            lock.unlock()

            urlSession?.finishTasksAndInvalidate()
            guard let cont else { return }

            if let reason {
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
            if data.isEmpty {
                cont.resume(returning: .failure(.fetchFailed))
            } else {
                cont.resume(returning: .success(data))
            }
        }

        private func fail(_ reason: QuickLookCancelReason, task: URLSessionDataTask) {
            lock.lock()
            if failureReason == nil {
                failureReason = reason
            }
            lock.unlock()
            task.cancel()
        }
    }
    #endif
}

#if canImport(QuickLook)
private final class QuickLookPreviewItem: NSObject, QLPreviewItem, @unchecked Sendable {
    let previewItemURL: URL?
    let previewItemTitle: String?

    init(fileURL: URL, title: String) {
        self.previewItemURL = fileURL
        self.previewItemTitle = title
        super.init()
    }
}

@MainActor
private final class QuickLookCoordinator: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
    private let request: QuickLookRequest
    private let previewItem: QuickLookPreviewItem
    private let originalData: Data
    private let staging: QuickLookTempStaging
    private let stagedDirectoryURL: URL
    private let isLockedProvider: @MainActor () -> Bool
    private var onComplete: (@MainActor (QuickLookResultPayload) -> Void)?

    private var annotatedData: Data?
    private var annotatedTooLarge = false
    private var didFinish = false

    init(
        request: QuickLookRequest,
        previewItem: QuickLookPreviewItem,
        originalData: Data,
        staging: QuickLookTempStaging,
        stagedDirectoryURL: URL,
        isLockedProvider: @escaping @MainActor () -> Bool,
        onComplete: @escaping @MainActor (QuickLookResultPayload) -> Void
    ) {
        self.request = request
        self.previewItem = previewItem
        self.originalData = originalData
        self.staging = staging
        self.stagedDirectoryURL = stagedDirectoryURL
        self.isLockedProvider = isLockedProvider
        self.onComplete = onComplete
        super.init()
    }

    nonisolated func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
        1
    }

    nonisolated func previewController(
        _ controller: QLPreviewController,
        previewItemAt index: Int
    ) -> any QLPreviewItem {
        MainActor.assumeIsolated {
            previewItem
        }
    }

    nonisolated func previewController(
        _ controller: QLPreviewController,
        editingModeFor previewItem: any QLPreviewItem
    ) -> QLPreviewItemEditingMode {
        MainActor.assumeIsolated {
            request.effectiveAllowMarkup ? .createCopy : .disabled
        }
    }

    nonisolated func previewController(
        _ controller: QLPreviewController,
        didSaveEditedCopyOf previewItem: any QLPreviewItem,
        at modifiedContentsURL: URL
    ) {
        MainActor.assumeIsolated {
            defer {
                try? FileManager.default.removeItem(at: modifiedContentsURL)
            }
            guard request.effectiveAllowMarkup, !isLockedProvider() else { return }
            captureEditedFile(at: modifiedContentsURL)
        }
    }

    nonisolated func previewController(
        _ controller: QLPreviewController,
        didUpdateContentsOf previewItem: any QLPreviewItem
    ) {
        let itemURL = previewItem.previewItemURL
        MainActor.assumeIsolated {
            guard request.effectiveAllowMarkup,
                  !isLockedProvider(),
                  let url = itemURL else {
                return
            }
            captureEditedFile(at: url)
        }
    }

    nonisolated func previewControllerDidDismiss(_ controller: QLPreviewController) {
        MainActor.assumeIsolated {
            finishOnDismiss()
        }
    }

    private func captureEditedFile(at url: URL) {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = (attrs[.size] as? NSNumber)?.intValue else {
            return
        }
        guard QuickLookRequestValidator.isWithinAnnotatedReturnCap(size) else {
            annotatedData = nil
            annotatedTooLarge = true
            return
        }
        guard let data = try? Data(contentsOf: url),
              QuickLookRequestValidator.isWithinAnnotatedReturnCap(data.count) else {
            annotatedData = nil
            annotatedTooLarge = true
            return
        }
        if data != originalData {
            annotatedData = data
            annotatedTooLarge = false
        }
    }

    private func finishOnDismiss() {
        guard !didFinish else { return }
        didFinish = true
        staging.cleanup(directoryURL: stagedDirectoryURL)

        guard let handler = onComplete else { return }
        onComplete = nil

        if isLockedProvider() {
            annotatedData = nil
            handler(.cancelled(requestId: request.requestId, reason: .locked))
            return
        }

        if annotatedTooLarge {
            annotatedData = nil
            handler(.cancelled(requestId: request.requestId, reason: .tooLarge))
            return
        }

        if request.effectiveAllowMarkup, let data = annotatedData {
            annotatedData = nil
            let createdAt = Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(Date())
            let filename = QuickLookRequestValidator.annotatedFilename(
                from: request.filename,
                mimeType: request.mimeType
            )
            handler(.doneAnnotated(
                requestId: request.requestId,
                filename: filename,
                mimeType: request.mimeType,
                dataBase64: data.base64EncodedString(),
                byteLength: data.count,
                createdAt: createdAt
            ))
            return
        }

        annotatedData = nil
        handler(.cancelled(requestId: request.requestId, reason: .unmodified))
    }
}
#endif
#endif
