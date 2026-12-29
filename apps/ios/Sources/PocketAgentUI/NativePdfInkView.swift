#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit
import WebKit
#if canImport(PDFKit) && canImport(PencilKit)
import CoreGraphics
import PDFKit
import PencilKit
#endif

/// Handle representing an active native PDF + PencilKit download or presented
/// `NativePdfInkView`, guaranteeing immediate cancellation, dismissal, memory wipe,
/// and transient temporary PDF deletion on App Lock, logout, server switch, or teardown.
@MainActor
public final class NativePdfInkPresentationHandle {
    private var cancelHandler: ((NativePdfInkCancelReason?) -> Void)?

    init(cancelHandler: @escaping (NativePdfInkCancelReason?) -> Void) {
        self.cancelHandler = cancelHandler
    }

    public func cancelAndDismiss(notifyReason: NativePdfInkCancelReason?) {
        guard let handler = cancelHandler else { return }
        cancelHandler = nil
        handler(notifyReason)
    }
}

/// Presents the PA-355 native iPad `PDFView` + per-page `PKCanvasView` 120 Hz annotator
/// with Apple Pencil Pro squeeze/hover/double-tap gestures.
///
/// Security & cleanup invariants:
/// - Guarded strictly with `#if canImport(PDFKit) && canImport(PencilKit)` (iPad only;
///   compatible with free Personal Team `FreeDev` and `PaidRelease`).
/// - Downloads authenticated vault PDFs strictly same-origin (`OriginGuard` + redirect
///   refusal + `MTLSChallengeHandler` + WebView session cookies, `urlCache = nil`).
/// - Stages PDF bytes only in an isolated per-session temporary directory
///   (`PdfInkTempStaging`, `.completeFileProtectionUntilFirstUserAuthentication`) that is
///   deleted immediately on close, cancel, save, App Lock, logout, or teardown.
/// - Strictly denied while App Lock is active (`AppLockPolicy`).
@MainActor
public enum NativePdfInkPresenter {
    public static var isSupportedOnCurrentDevice: Bool {
        #if canImport(PDFKit) && canImport(PencilKit)
        return UIDevice.current.userInterfaceIdiom == .pad
        #else
        return false
        #endif
    }

    public static func pruneStaleFiles() {
        _ = PdfInkTempStaging().pruneStaleDirectories()
    }

    public static func removeAllStagedFiles() {
        _ = PdfInkTempStaging().removeAll()
    }

    @discardableResult
    public static func present(
        request: NativePdfInkRequest,
        originGuard: OriginGuard,
        isLockedProvider: @escaping @MainActor () -> Bool,
        from presenter: UIViewController,
        onComplete: @escaping @MainActor (NativePdfInkResultPayload) -> Void
    ) -> NativePdfInkPresentationHandle? {
        #if canImport(PDFKit) && canImport(PencilKit)
        guard AppLockPolicy.allowsNativePdfInkPresentation(isLocked: isLockedProvider()),
              AppLockPolicy.allowsNativePdfInkDownload(isLocked: isLockedProvider()) else {
            onComplete(.cancelled(requestId: request.requestId, reason: .locked))
            return nil
        }

        guard isSupportedOnCurrentDevice else {
            onComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
            return nil
        }

        guard let targetURL = URL(string: request.pdfUrl),
              originGuard.isSameOriginNavigation(url: targetURL) else {
            onComplete(.cancelled(requestId: request.requestId, reason: .unauthorizedOrigin))
            return nil
        }

        let staging = PdfInkTempStaging()
        _ = staging.pruneStaleDirectories()

        let box = PdfInkSessionBox(
            requestId: request.requestId,
            staging: staging,
            onComplete: onComplete
        )

        let handle = NativePdfInkPresentationHandle { reason in
            box.cancelAndDismiss(notifyReason: reason)
        }

        box.fetchTask = Task { @MainActor [weak presenter] in
            let cookies = await WKWebsiteDataStore.default().httpCookieStore.allCookies()
            guard !Task.isCancelled, !box.isCompletedOrFinishing else { return }
            guard AppLockPolicy.allowsNativePdfInkDownload(isLocked: isLockedProvider()) else {
                box.fire(.cancelled(requestId: request.requestId, reason: .locked))
                return
            }

            let cookieHeader = NativePushCookieFilter.cookieHeader(from: cookies, for: targetURL)
            let downloadResult = await downloadAuthenticatedPdf(
                url: targetURL,
                originGuard: originGuard,
                cookieHeader: cookieHeader
            )

            guard !Task.isCancelled, !box.isCompletedOrFinishing else { return }
            guard AppLockPolicy.allowsNativePdfInkPresentation(isLocked: isLockedProvider()) else {
                box.fire(.cancelled(requestId: request.requestId, reason: .locked))
                return
            }

            let pdfData: Data
            switch downloadResult {
            case .success(let data):
                pdfData = data
            case .failure(let reason):
                box.fire(.cancelled(requestId: request.requestId, reason: reason))
                return
            }

            let staged: (directoryURL: URL, fileURL: URL)
            do {
                let baseTitle = (request.title?.isEmpty == false ? request.title : nil) ?? "document"
                let rawName = "\(baseTitle).pdf"
                staged = try staging.stage(pdfData: pdfData, filename: rawName)
            } catch PdfInkStagingError.tooLarge {
                box.fire(.cancelled(requestId: request.requestId, reason: .tooLarge))
                return
            } catch PdfInkStagingError.invalidPdfHeader {
                box.fire(.cancelled(requestId: request.requestId, reason: .invalidPdf))
                return
            } catch {
                box.fire(.cancelled(requestId: request.requestId, reason: .failed))
                return
            }
            box.stagedDirectoryURL = staged.directoryURL

            guard let pdfDocument = PDFDocument(url: staged.fileURL),
                  pdfDocument.pageCount > 0 else {
                box.fire(.cancelled(requestId: request.requestId, reason: .invalidPdf))
                return
            }

            guard let presenter,
                  presenter.presentedViewController == nil,
                  AppLockPolicy.allowsNativePdfInkPresentation(isLocked: isLockedProvider()) else {
                let reason: NativePdfInkCancelReason = isLockedProvider() ? .locked : .busy
                box.fire(.cancelled(requestId: request.requestId, reason: reason))
                return
            }

            let docController = NativePdfInkDocumentController(
                request: request,
                document: pdfDocument,
                originGuard: originGuard,
                cookieHeader: cookieHeader,
                isLockedProvider: isLockedProvider
            )
            box.activeController = docController

            let view = NativePdfInkView(
                controller: docController,
                onComplete: { payload in
                    box.finishAndDismiss(payload)
                },
                onCancel: { reason in
                    box.finishAndDismiss(.cancelled(requestId: request.requestId, reason: reason))
                }
            )

            let host = NativePdfInkHostingController(
                rootView: view,
                onLockDismiss: {
                    box.prepareForLockDismissal()
                },
                onUnexpectedDismiss: {
                    box.fireIfNotFinishing(.cancelled(requestId: request.requestId, reason: .dismissed))
                }
            )
            host.modalPresentationStyle = .fullScreen
            host.modalTransitionStyle = .coverVertical
            host.isModalInPresentation = true
            host.overrideUserInterfaceStyle = .light
            host.view.backgroundColor = .white
            box.presentedHost = host

            presenter.present(host, animated: true)
        }

        return handle
        #else
        onComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
        return nil
        #endif
    }

    #if canImport(PDFKit) && canImport(PencilKit)
    private enum PdfDownloadOutcome {
        case success(Data)
        case failure(NativePdfInkCancelReason)
    }

    private static func downloadAuthenticatedPdf(
        url: URL,
        originGuard: OriginGuard,
        cookieHeader: String?
    ) async -> PdfDownloadOutcome {
        guard originGuard.isSameOriginNavigation(url: url) else {
            return .failure(.unauthorizedOrigin)
        }
        var urlRequest = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 45)
        urlRequest.httpMethod = "GET"
        urlRequest.httpShouldHandleCookies = false
        if let cookieHeader, !cookieHeader.isEmpty {
            urlRequest.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.urlCache = nil
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData

        let fetcher = BoundedSameOriginPdfFetcher(
            originGuard: originGuard,
            maxBytes: PdfInkLimits.maxPdfBytes
        )
        return await fetcher.fetch(request: urlRequest, configuration: cfg)
    }

    private final class BoundedSameOriginPdfFetcher: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        private let originGuard: OriginGuard
        private let maxBytes: Int
        private let lock = NSLock()
        private var buffer = Data()
        private var failureReason: NativePdfInkCancelReason?
        private var continuation: CheckedContinuation<PdfDownloadOutcome, Never>?
        private var session: URLSession?
        private var isCancelled = false

        init(originGuard: OriginGuard, maxBytes: Int) {
            self.originGuard = originGuard
            self.maxBytes = maxBytes
            super.init()
        }

        func fetch(request: URLRequest, configuration: URLSessionConfiguration) async -> PdfDownloadOutcome {
            let urlSession = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
            lock.withLock {
                self.session = urlSession
            }

            let task = urlSession.dataTask(with: request)
            return await withTaskCancellationHandler {
                await withCheckedContinuation { cont in
                    let shouldStart = lock.withLock { () -> Bool in
                        if self.isCancelled {
                            self.session = nil
                            return false
                        }
                        self.continuation = cont
                        return true
                    }
                    if shouldStart {
                        task.resume()
                    } else {
                        urlSession.invalidateAndCancel()
                        cont.resume(returning: .failure(.dismissed))
                    }
                }
            } onCancel: {
                lock.withLock {
                    self.isCancelled = true
                }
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
                    failureReason = .unauthorizedOrigin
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
            var exceeded = false
            lock.withLock {
                if buffer.count + data.count > maxBytes {
                    exceeded = true
                    failureReason = .tooLarge
                    buffer.removeAll(keepingCapacity: false)
                } else {
                    buffer.append(data)
                }
            }
            if exceeded {
                dataTask.cancel()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            let (cont, reason, data, urlSession) = lock.withLock {
                () -> (CheckedContinuation<PdfDownloadOutcome, Never>?, NativePdfInkCancelReason?, Data, URLSession?) in
                let c = continuation
                continuation = nil
                let r = failureReason
                let d = buffer
                buffer.removeAll(keepingCapacity: false)
                let s = self.session
                self.session = nil
                return (c, r, d, s)
            }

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
            } else if !PdfInkTempStaging.hasValidPdfHeader(data) {
                cont.resume(returning: .failure(.invalidPdf))
            } else {
                cont.resume(returning: .success(data))
            }
        }

        private func fail(_ reason: NativePdfInkCancelReason, task: URLSessionDataTask) {
            lock.withLock {
                if failureReason == nil {
                    failureReason = reason
                }
            }
            task.cancel()
        }
    }
    #endif
}

// MARK: - PDFKit + PencilKit Implementation

#if canImport(PDFKit) && canImport(PencilKit)

/// Single-shot lifecycle coordinator mirroring `NativeInkSheetView`'s `CompletionBox`.
///
/// Guarantees:
/// - Marks `gate.beginFinish()` *before* UIKit dismissal so `viewDidDisappear`'s
///   `onUnexpectedDismiss` hook cannot race ahead and discard a real save/action result.
/// - Always dismisses via `host.presentingViewController?.dismiss(...)` so any child sheet
///   presented on top of `host` (e.g., `HighlightAnnotateConfirmSheet`) and `host` itself
///   are dismissed atomically together rather than leaving `host` stuck on screen.
/// - Deletes staged temporary PDF files and wipes in-memory stroke state immediately.
@MainActor
private final class PdfInkSessionBox {
    private let requestId: String
    private let staging: PdfInkTempStaging
    private var onComplete: (@MainActor (NativePdfInkResultPayload) -> Void)?
    private var gate = NativePdfInkCompletionGate()
    var fetchTask: Task<Void, Never>?
    weak var presentedHost: UIViewController?
    weak var activeController: NativePdfInkDocumentController?
    var stagedDirectoryURL: URL?

    init(
        requestId: String,
        staging: PdfInkTempStaging,
        onComplete: @escaping @MainActor (NativePdfInkResultPayload) -> Void
    ) {
        self.requestId = requestId
        self.staging = staging
        self.onComplete = onComplete
    }

    var isCompletedOrFinishing: Bool {
        gate.isFinishing || gate.hasDelivered || onComplete == nil
    }

    func cleanupStagedFile() {
        if let dir = stagedDirectoryURL {
            staging.cleanup(directoryURL: dir)
            stagedDirectoryURL = nil
        }
    }

    func prepareForLockDismissal() {
        gate.beginFinish()
        fetchTask?.cancel()
        fetchTask = nil
        activeController?.handleAppLockEngaged()
        activeController?.wipeAllInMemoryState()
        cleanupStagedFile()
    }

    func fire(_ payload: NativePdfInkResultPayload) {
        activeController?.wipeAllInMemoryState()
        cleanupStagedFile()
        guard gate.claimDelivery(), let handler = onComplete else { return }
        onComplete = nil
        handler(payload)
    }

    func fireIfNotFinishing(_ payload: NativePdfInkResultPayload) {
        guard gate.claimUnexpectedDismiss() else { return }
        activeController?.wipeAllInMemoryState()
        cleanupStagedFile()
        guard let handler = onComplete else { return }
        onComplete = nil
        handler(payload)
    }

    func finishAndDismiss(_ payload: NativePdfInkResultPayload, animated: Bool = true) {
        guard !gate.isFinishing else { return }
        gate.beginFinish()
        fetchTask?.cancel()
        fetchTask = nil
        // Immediately wipe raw stroke arrays, in-flight fetches, and staged temp PDF without
        // toggling SwiftUI's child `.sheet` binding before `presenting.dismiss` initiates.
        activeController?.wipeSensitiveDataBeforeDismiss()
        cleanupStagedFile()

        let host = presentedHost
        presentedHost = nil

        if let presenting = host?.presentingViewController, !(host?.isBeingDismissed ?? true) {
            presenting.dismiss(animated: animated) {
                Task { @MainActor in
                    self.fire(payload)
                }
            }
        } else if let host, host.presentingViewController != nil, !host.isBeingDismissed {
            host.dismiss(animated: animated) {
                Task { @MainActor in
                    self.fire(payload)
                }
            }
        } else {
            fire(payload)
        }
    }

    func cancelAndDismiss(notifyReason: NativePdfInkCancelReason?) {
        gate.beginFinish()
        fetchTask?.cancel()
        fetchTask = nil
        let host = presentedHost
        presentedHost = nil
        if let presenting = host?.presentingViewController, !(host?.isBeingDismissed ?? true) {
            presenting.dismiss(animated: false)
        } else if let host, host.presentingViewController != nil {
            host.dismiss(animated: false)
        }
        activeController?.handleAppLockEngaged()
        activeController?.wipeAllInMemoryState()
        cleanupStagedFile()

        if let notifyReason {
            fire(.cancelled(requestId: requestId, reason: notifyReason))
        } else {
            _ = gate.claimDelivery()
            onComplete = nil
        }
    }
}

@MainActor
private final class NativePdfInkHostingController<Content: View>: UIHostingController<Content>, LockDismissibleModal {
    private let onLockDismiss: @MainActor () -> Void
    private let onUnexpectedDismiss: @MainActor () -> Void
    private var didCleanForLock = false

    init(
        rootView: Content,
        onLockDismiss: @escaping @MainActor () -> Void,
        onUnexpectedDismiss: @escaping @MainActor () -> Void
    ) {
        self.onLockDismiss = onLockDismiss
        self.onUnexpectedDismiss = onUnexpectedDismiss
        super.init(rootView: rootView)
    }

    @available(*, unavailable)
    required init?(coder aDecoder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    func prepareForLockDismissal() {
        guard !didCleanForLock else { return }
        didCleanForLock = true
        onLockDismiss()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || isMovingFromParent {
            onUnexpectedDismiss()
        }
    }
}

/// Manages per-page transparent `PKCanvasView` overlays, lazy same-origin seed fetches
/// for multi-page ink notebooks, Apple Pencil Pro gestures (`UIPencilInteraction`),
/// in-memory cropped region rendering, and normalized vector stroke export.
@MainActor
public final class NativePdfInkDocumentController: ObservableObject {
    private static let lightTraits = UITraitCollection(userInterfaceStyle: .light)
    private static let sRGBSpace = CGColorSpace(name: CGColorSpace.sRGB)

    public let request: NativePdfInkRequest
    public let document: PDFDocument
    public let pageCount: Int

    @Published public private(set) var currentPage: Int
    @Published public private(set) var dirtyPageCount: Int = 0
    @Published public private(set) var totalStrokeCount: Int = 0
    @Published public private(set) var canUndo: Bool = false
    @Published public private(set) var canRedo: Bool = false
    @Published public var drawingPolicy: NativeInkDrawingPolicy
    @Published public private(set) var isPaletteVisible: Bool = false
    @Published public private(set) var paletteAnchor: PdfPoint?
    @Published public private(set) var isToolPickerVisible: Bool = true
    @Published public private(set) var activeTool: PencilProActiveTool = .pen
    @Published public private(set) var statusBanner: String?
    @Published public private(set) var pendingHighlightDraft: HighlightAnnotationDraft?

    public struct HighlightAnnotationDraft: Equatable, Identifiable, Sendable {
        public let id = UUID()
        public let page: Int
        public let selectedText: String
        public let regionNorm: NativeInkRect?
        public var color: String = "yellow"
        public var remark: String = ""
    }

    let originGuard: OriginGuard
    let cookieHeader: String?
    let isLockedProvider: @MainActor () -> Bool

    weak var pdfView: PDFView?
    var toolPicker: PKToolPicker?
    var currentPKTool: PKTool
    var previousInkingPKTool: PKTool

    private var gestureMachine: PencilProGestureStateMachine
    private var seedTracker: PdfPageSeedTracker
    private var initialSeedsByPage: [Int: [NativePdfInkStroke]] = [:]
    private var drawingsByPage: [Int: PKDrawing] = [:]
    private var dirtyPages: Set<Int> = []
    private var overlayCanvasesByPage: [Int: PKCanvasView] = [:]
    private var inFlightRemoteTasks: [Int: Task<Void, Never>] = [:]
    private var latestStrokeBoundsByPage: [Int: NativeInkRect] = [:]
    private var suppressDrawingDidChangePages: Set<Int> = []

    public init(
        request: NativePdfInkRequest,
        document: PDFDocument,
        originGuard: OriginGuard,
        cookieHeader: String?,
        isLockedProvider: @escaping @MainActor () -> Bool
    ) {
        self.request = request
        self.document = document
        self.pageCount = max(1, document.pageCount)
        self.currentPage = min(max(1, request.initialPage), max(1, document.pageCount))
        self.drawingPolicy = request.drawingPolicy
        self.originGuard = originGuard
        self.cookieHeader = cookieHeader
        self.isLockedProvider = isLockedProvider

        let defaultColor = UIColor(
            red: 0x0B / 255.0,
            green: 0x0B / 255.0,
            blue: 0x0D / 255.0,
            alpha: 1.0
        )
        let penTool = PKInkingTool(.pen, color: defaultColor, width: 3.0)
        self.currentPKTool = penTool
        self.previousInkingPKTool = penTool
        self.gestureMachine = PencilProGestureStateMachine(activeTool: .pen, isToolPickerVisible: true)

        let hasRemoteNotebook =
            (request.vaultId?.isEmpty == false) && (request.notebookPath?.isEmpty == false)
        var inlinePages = Set<Int>()
        for seed in request.pages {
            initialSeedsByPage[seed.page] = seed.strokes
            inlinePages.insert(seed.page)
        }
        self.seedTracker = PdfPageSeedTracker(
            hasRemoteNotebook: hasRemoteNotebook,
            inlineSeededPages: inlinePages
        )
        recomputeMetrics()
    }

    // MARK: - Page & Overlay Lifecycle

    func pageNumber(for page: PDFPage) -> Int {
        let idx = document.index(for: page)
        return idx == NSNotFound ? 1 : (idx + 1)
    }

    func pageGeometry(for page: PDFPage, canvasSize: CGSize? = nil) -> PdfPageGeometry {
        let crop = page.bounds(for: .cropBox)
        let cropRect = NativeInkRect(
            x: Double(crop.origin.x),
            y: Double(crop.origin.y),
            width: max(1, Double(crop.size.width)),
            height: max(1, Double(crop.size.height))
        )
        let baseGeom = PdfPageGeometry(
            cropBox: cropRect,
            rotationDegrees: page.rotation,
            zoomScale: 1.0
        )
        let zoom: Double
        if let canvasSize, canvasSize.width > 1, baseGeom.displayedSizePt.width > 1 {
            zoom = Double(canvasSize.width) / baseGeom.displayedSizePt.width
        } else {
            zoom = 1.0
        }
        return PdfPageGeometry(
            cropBox: cropRect,
            rotationDegrees: page.rotation,
            zoomScale: zoom
        )
    }

    func overlayCanvas(for page: PDFPage) -> PKCanvasView {
        let pageNum = pageNumber(for: page)
        if let existing = overlayCanvasesByPage[pageNum] {
            return existing
        }

        let geometry = pageGeometry(for: page)
        let disp = geometry.displayedSizePt
        let canvas = PKCanvasView(frame: CGRect(x: 0, y: 0, width: disp.width, height: disp.height))
        canvas.backgroundColor = .clear
        canvas.isOpaque = false
        canvas.overrideUserInterfaceStyle = .light
        canvas.isScrollEnabled = false
        canvas.alwaysBounceVertical = false
        canvas.alwaysBounceHorizontal = false
        canvas.bouncesZoom = false
        canvas.minimumZoomScale = 1.0
        canvas.maximumZoomScale = 1.0
        canvas.drawingPolicy = uiDrawingPolicy(drawingPolicy)
        canvas.tool = currentPKTool
        canvas.isUserInteractionEnabled = seedTracker.allowsDrawing(on: pageNum)
        canvas.accessibilityIdentifier = "nativePdfInk.pageCanvas.\(pageNum)"
        canvas.accessibilityLabel = "Page \(pageNum) PencilKit overlay"

        if let storedDrawing = drawingsByPage[pageNum] {
            setDrawingSilently(storedDrawing, on: canvas, pageNum: pageNum)
        } else if let seeds = initialSeedsByPage[pageNum], !seeds.isEmpty {
            let built = buildPKDrawing(from: seeds, geometry: geometry)
            drawingsByPage[pageNum] = built
            setDrawingSilently(built, on: canvas, pageNum: pageNum)
        }

        overlayCanvasesByPage[pageNum] = canvas
        if let picker = toolPicker {
            picker.addObserver(canvas)
        }
        maybeFetchRemotePageSeeds(pageNumber: pageNum)
        return canvas
    }

    func willDisplayOverlay(_ overlay: PKCanvasView, for page: PDFPage) {
        let pageNum = pageNumber(for: page)
        overlayCanvasesByPage[pageNum] = overlay
        overlay.drawingPolicy = uiDrawingPolicy(drawingPolicy)
        overlay.tool = currentPKTool
        overlay.isUserInteractionEnabled = seedTracker.allowsDrawing(on: pageNum)
        if pageNum == currentPage {
            activateToolPicker(on: overlay)
        }
        maybeFetchRemotePageSeeds(pageNumber: pageNum)
    }

    func willEndDisplayingOverlay(_ overlay: PKCanvasView, for page: PDFPage) {
        let pageNum = pageNumber(for: page)
        drawingsByPage[pageNum] = overlay.drawing
        toolPicker?.removeObserver(overlay)
        if overlayCanvasesByPage[pageNum] === overlay {
            overlayCanvasesByPage.removeValue(forKey: pageNum)
        }
    }

    func handlePageChanged() {
        guard let pdfView, let activePage = pdfView.currentPage else { return }
        let nextPage = pageNumber(for: activePage)
        if currentPage != nextPage {
            currentPage = nextPage
        }
        refreshStatusBannerForCurrentPage()
        if let canvas = overlayCanvasesByPage[nextPage] {
            activateToolPicker(on: canvas)
            refreshUndoRedoState(for: canvas)
        }
    }

    func goToPage(_ targetPage: Int) {
        let clamped = min(max(1, targetPage), pageCount)
        guard let pdfView, let page = document.page(at: clamped - 1) else { return }
        pdfView.go(to: page)
        currentPage = clamped
        refreshStatusBannerForCurrentPage()
        if let canvas = overlayCanvasesByPage[clamped] {
            activateToolPicker(on: canvas)
            refreshUndoRedoState(for: canvas)
        }
    }

    private func refreshStatusBannerForCurrentPage() {
        switch seedTracker.state(for: currentPage) {
        case .loading:
            statusBanner = "Loading existing ink for page \(currentPage)…"
        case .invalid:
            statusBanner = "Page \(currentPage) ink file is invalid on server and cannot be edited."
        case .failed:
            statusBanner = "Could not load existing ink for page \(currentPage); new strokes will merge without deleting existing ink."
        case .seeded:
            if let banner = statusBanner,
               banner.hasPrefix("Loading existing ink for page ")
                || banner.hasPrefix("Page ")
                || banner.hasPrefix("Could not load existing ink for page ") {
                statusBanner = nil
            }
        }
    }

    func updateDrawingPolicy(_ next: NativeInkDrawingPolicy) {
        drawingPolicy = next
        let uiPolicy = uiDrawingPolicy(next)
        for canvas in overlayCanvasesByPage.values {
            canvas.drawingPolicy = uiPolicy
        }
    }

    func handleDrawingDidChange(on canvas: PKCanvasView) {
        guard let pageNum = overlayCanvasesByPage.first(where: { $0.value === canvas })?.key else {
            return
        }
        guard !suppressDrawingDidChangePages.contains(pageNum) else { return }
        guard seedTracker.allowsDrawing(on: pageNum) else { return }

        let drawing = canvas.drawing
        drawingsByPage[pageNum] = drawing
        dirtyPages.insert(pageNum)

        if let lastStroke = drawing.strokes.last,
           let page = document.page(at: pageNum - 1) {
            let geom = pageGeometry(for: page, canvasSize: canvas.bounds.size)
            let renderBounds = lastStroke.renderBounds
            if !renderBounds.isEmpty && !renderBounds.isNull {
                let topLeft = PdfInkCoordinateTransform.overlayPointToNormalized(
                    PdfPoint(x: Double(renderBounds.minX), y: Double(renderBounds.minY)),
                    geometry: geom,
                    clampToUnit: true
                )
                let bottomRight = PdfInkCoordinateTransform.overlayPointToNormalized(
                    PdfPoint(x: Double(renderBounds.maxX), y: Double(renderBounds.maxY)),
                    geometry: geom,
                    clampToUnit: true
                )
                latestStrokeBoundsByPage[pageNum] = NativeInkRect(
                    x: min(topLeft.x, bottomRight.x),
                    y: min(topLeft.y, bottomRight.y),
                    width: max(0.005, abs(bottomRight.x - topLeft.x)),
                    height: max(0.005, abs(bottomRight.y - topLeft.y))
                )
            }
        }
        refreshUndoRedoState(for: canvas)
        recomputeMetrics()
    }

    func handleToolPickerSelectionDidChange(_ picker: PKToolPicker) {
        var selected = picker.selectedTool
        if let eraser = selected as? PKEraserTool, eraser.eraserType != .vector {
            // PocketAgent's cross-platform vector schema does not store PencilKit bitmap
            // clipping masks; restrict erasing to the whole-stroke vector eraser so erased
            // strokes stay erased after save and round-trip sync.
            let vectorEraser = PKEraserTool(.vector)
            selected = vectorEraser
            picker.selectedTool = vectorEraser
        }
        currentPKTool = selected
        if let inking = selected as? PKInkingTool {
            previousInkingPKTool = inking
            let next: PencilProActiveTool = inking.inkType == .marker ? .highlighter : .pen
            gestureMachine.selectTool(next)
        } else if selected is PKEraserTool {
            gestureMachine.selectTool(.eraser)
        }
        activeTool = gestureMachine.activeTool
        for canvas in overlayCanvasesByPage.values {
            canvas.tool = selected
        }
    }

    // MARK: - Undo / Redo / Tool Picker

    func undo() {
        guard !isLockedProvider(), let canvas = overlayCanvasesByPage[currentPage] else { return }
        canvas.undoManager?.undo()
        handleDrawingDidChange(on: canvas)
    }

    func redo() {
        guard !isLockedProvider(), let canvas = overlayCanvasesByPage[currentPage] else { return }
        canvas.undoManager?.redo()
        handleDrawingDidChange(on: canvas)
    }

    func toggleToolPicker() {
        guard !isLockedProvider() else { return }
        let next = !isToolPickerVisible
        gestureMachine.setToolPickerVisible(next)
        isToolPickerVisible = next
        if let canvas = overlayCanvasesByPage[currentPage] {
            toolPicker?.setVisible(next, forFirstResponder: canvas)
            if next && !canvas.isFirstResponder {
                _ = canvas.becomeFirstResponder()
            }
        }
    }

    func toggleActionPalette(at anchor: PdfPoint? = nil) {
        guard AppLockPolicy.allowsPencilProSqueezeAction(isLocked: isLockedProvider()) else {
            handleAppLockEngaged()
            return
        }
        let effect = gestureMachine.handleSqueeze(
            phase: .ended,
            hoverLocation: anchor,
            isLocked: isLockedProvider()
        )
        applyGestureEffect(effect)
    }

    func dismissActionPalette() {
        gestureMachine.dismissPalette()
        isPaletteVisible = false
        paletteAnchor = nil
    }

    // MARK: - Apple Pencil Pro Gestures (UIPencilInteraction + Hover)

    func handleHoverUpdate(location: CGPoint?, isHovering: Bool) {
        guard !isLockedProvider() else {
            gestureMachine.handleLockEngaged()
            return
        }
        if isHovering, let location {
            gestureMachine.updateHover(
                PencilProHoverPose(
                    location: PdfPoint(x: Double(location.x), y: Double(location.y)),
                    isHovering: true
                )
            )
        } else {
            gestureMachine.updateHover(nil)
        }
    }

    func handlePencilSqueeze(phase: PencilProGesturePhase, hoverLocation: CGPoint?) {
        let pt = hoverLocation.map { PdfPoint(x: Double($0.x), y: Double($0.y)) }
        let effect = gestureMachine.handleSqueeze(
            phase: phase,
            hoverLocation: pt,
            isLocked: isLockedProvider()
        )
        applyGestureEffect(effect)
    }

    func handlePencilDoubleTap(preferredAction: PencilProPreferredTapAction) {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let effect = gestureMachine.handleDoubleTap(
            preferredAction: preferredAction,
            nowEpochMs: nowMs,
            isLocked: isLockedProvider()
        )
        applyGestureEffect(effect)
    }

    func handleAppLockEngaged() {
        gestureMachine.handleLockEngaged()
        isPaletteVisible = false
        paletteAnchor = nil
        pendingHighlightDraft = nil
    }

    private func applyGestureEffect(_ effect: PencilProGestureEffect) {
        switch effect {
        case .ignored:
            break
        case .deniedWhileLocked:
            isPaletteVisible = false
            paletteAnchor = nil
            pendingHighlightDraft = nil
        case .showPalette(let anchor):
            paletteAnchor = anchor
            isPaletteVisible = true
            HapticsManager.shared.trigger(.selection, isLocked: isLockedProvider())
        case .hidePalette:
            isPaletteVisible = false
            paletteAnchor = nil
        case .switchTool(let tool):
            activeTool = tool
            applyActiveToolToCanvases(tool)
            HapticsManager.shared.trigger(.light, isLocked: isLockedProvider())
        case .toggleToolPicker:
            isToolPickerVisible = gestureMachine.isToolPickerVisible
            if let canvas = overlayCanvasesByPage[currentPage] {
                toolPicker?.setVisible(isToolPickerVisible, forFirstResponder: canvas)
            }
            HapticsManager.shared.trigger(.selection, isLocked: isLockedProvider())
        }
    }

    private func applyActiveToolToCanvases(_ tool: PencilProActiveTool) {
        let nextPKTool: PKTool
        switch tool {
        case .eraser:
            nextPKTool = PKEraserTool(.vector)
        case .highlighter:
            let yellow = UIColor(red: 0xFD / 255.0, green: 0xE0 / 255.0, blue: 0x47 / 255.0, alpha: 0.45)
            let marker = PKInkingTool(.marker, color: yellow, width: 18.0)
            previousInkingPKTool = marker
            nextPKTool = marker
        case .pen:
            if let prev = previousInkingPKTool as? PKInkingTool, prev.inkType != .marker {
                nextPKTool = prev
            } else {
                let inkColor = UIColor(red: 0x0B / 255.0, green: 0x0B / 255.0, blue: 0x0D / 255.0, alpha: 1.0)
                let pen = PKInkingTool(.pen, color: inkColor, width: 3.0)
                previousInkingPKTool = pen
                nextPKTool = pen
            }
        }
        currentPKTool = nextPKTool
        toolPicker?.selectedTool = nextPKTool
        for canvas in overlayCanvasesByPage.values {
            canvas.tool = nextPKTool
        }
    }

    // MARK: - Squeeze Palette Actions

    func prepareHighlightAnnotateDraft() {
        guard AppLockPolicy.allowsPencilProSqueezeAction(isLocked: isLockedProvider()) else {
            handleAppLockEngaged()
            return
        }
        dismissActionPalette()
        let (excerpt, region) = extractSelectionOrLatestRegion(on: currentPage)
        pendingHighlightDraft = HighlightAnnotationDraft(
            page: currentPage,
            selectedText: excerpt ?? "",
            regionNorm: region
        )
    }

    func buildHighlightActionResult(draft: HighlightAnnotationDraft) -> NativePdfInkResultPayload {
        let nowIso = NativeInkNormalizer.formatISO8601(Date())
        let trimmedText = String(draft.selectedText.trimmingCharacters(in: .whitespacesAndNewlines).prefix(PdfInkLimits.maxExcerptChars))
        let trimmedRemark = String(draft.remark.trimmingCharacters(in: .whitespacesAndNewlines).prefix(PdfInkLimits.maxRemarkChars))
        let action = NativePdfInkActionPayload(
            kind: .highlightAnnotate,
            page: draft.page,
            regionNorm: draft.regionNorm,
            selectedText: trimmedText.isEmpty ? nil : trimmedText,
            remark: trimmedRemark.isEmpty ? nil : trimmedRemark,
            color: draft.color,
            createdAt: nowIso
        )
        return exportResult(action: action)
    }

    func buildAskAiRegionResult() -> NativePdfInkResultPayload {
        dismissActionPalette()
        let nowIso = NativeInkNormalizer.formatISO8601(Date())
        let pageNum = currentPage
        let (excerpt, rawRegion) = extractSelectionOrLatestRegion(on: pageNum)
        let regionNorm = rawRegion.map {
            PdfInkCoordinateTransform.expandNormalizedRegion($0, paddingNormalized: 0.035, minEdgeNormalized: 0.14)
        } ?? NativeInkRect(x: 0.05, y: 0.05, width: 0.9, height: 0.9)

        let renderedCrop = renderCroppedRegionPNG(pageNumber: pageNum, regionNorm: regionNorm)
        let action = NativePdfInkActionPayload(
            kind: .askAiRegion,
            page: pageNum,
            regionNorm: regionNorm,
            selectedText: excerpt,
            cropPngBase64: renderedCrop?.data.base64EncodedString(),
            cropWidthPx: renderedCrop?.widthPx,
            cropHeightPx: renderedCrop?.heightPx,
            createdAt: nowIso
        )
        return exportResult(action: action)
    }

    func buildFastTranslateResult() -> NativePdfInkResultPayload? {
        dismissActionPalette()
        let pageNum = currentPage
        let (excerpt, regionNorm) = extractSelectionOrLatestRegion(on: pageNum)
        guard let excerpt, !excerpt.isEmpty else {
            statusBanner = "Circle or select text on the PDF page first to translate."
            return nil
        }
        let nowIso = NativeInkNormalizer.formatISO8601(Date())
        let action = NativePdfInkActionPayload(
            kind: .fastTranslate,
            page: pageNum,
            regionNorm: regionNorm,
            selectedText: excerpt,
            createdAt: nowIso
        )
        return exportResult(action: action)
    }

    // MARK: - Export & Cleanup

    public func exportResult(action: NativePdfInkActionPayload? = nil) -> NativePdfInkResultPayload {
        let startTime = CFAbsoluteTimeGetCurrent()
        let nowIso = NativeInkNormalizer.formatISO8601(Date())

        // Flush live overlay drawings into drawingsByPage before exporting.
        for (pageNum, canvas) in overlayCanvasesByPage {
            drawingsByPage[pageNum] = canvas.drawing
        }

        let pagesToExport = dirtyPages.sorted()
        var exportedPages: [NativePdfInkPageResult] = []
        exportedPages.reserveCapacity(pagesToExport.count)

        for pageNum in pagesToExport {
            guard seedTracker.allowsDrawing(on: pageNum),
                  let pdfPage = document.page(at: pageNum - 1) else { continue }
            let canvasSize = overlayCanvasesByPage[pageNum]?.bounds.size
            let geometry = pageGeometry(for: pdfPage, canvasSize: canvasSize)
            let drawing = drawingsByPage[pageNum] ?? PKDrawing()
            let rawStrokes = extractRawStrokes(from: drawing)
            let initialSeeds = initialSeedsByPage[pageNum] ?? []
            let pageSeedComplete = seedTracker.isSeedComplete(for: pageNum)

            let pageResult = PdfInkVectorCodec.encodePage(
                page: pageNum,
                rawStrokes: rawStrokes,
                geometry: geometry,
                initialSeeds: initialSeeds,
                seedComplete: pageSeedComplete,
                nowIso: nowIso
            )
            exportedPages.append(pageResult)
        }

        let elapsedMs = NativeInkNormalizer.round(
            max(0, (CFAbsoluteTimeGetCurrent() - startTime) * 1000.0),
            places: 2
        )
        return .done(
            requestId: request.requestId,
            currentPage: currentPage,
            pageCount: pageCount,
            pages: exportedPages,
            action: action,
            exportDurationMs: elapsedMs,
            createdAt: nowIso
        )
    }

    /// Wipes raw stroke arrays, in-flight network fetches, and overlay drawings before
    /// dismissing the presenting controller without mutating `@Published pendingHighlightDraft`
    /// (so SwiftUI does not trigger a competing child-sheet dismissal animation).
    public func wipeSensitiveDataBeforeDismiss() {
        for task in inFlightRemoteTasks.values {
            task.cancel()
        }
        inFlightRemoteTasks.removeAll()
        for canvas in overlayCanvasesByPage.values {
            toolPicker?.setVisible(false, forFirstResponder: canvas)
            toolPicker?.removeObserver(canvas)
            canvas.undoManager?.removeAllActions()
            canvas.drawing = PKDrawing()
            canvas.resignFirstResponder()
        }
        overlayCanvasesByPage.removeAll()
        drawingsByPage.removeAll()
        initialSeedsByPage.removeAll()
        dirtyPages.removeAll()
        latestStrokeBoundsByPage.removeAll()
        seedTracker.reset()
        isPaletteVisible = false
        paletteAnchor = nil
    }

    /// Immediately clears every in-memory `PKDrawing`, overlay canvas, undo history,
    /// seeded stroke array, PDF document reference, and in-flight network task.
    public func wipeAllInMemoryState() {
        wipeSensitiveDataBeforeDismiss()
        pdfView?.document = nil
        pendingHighlightDraft = nil
        statusBanner = nil
        dirtyPageCount = 0
        totalStrokeCount = 0
        canUndo = false
        canRedo = false
    }

    // MARK: - Private Helpers

    private func activateToolPicker(on canvas: PKCanvasView) {
        guard let picker = toolPicker else { return }
        picker.addObserver(canvas)
        picker.setVisible(isToolPickerVisible, forFirstResponder: canvas)
        if isToolPickerVisible && canvas.window != nil && !canvas.isFirstResponder {
            _ = canvas.becomeFirstResponder()
        }
    }

    private func setDrawingSilently(_ drawing: PKDrawing, on canvas: PKCanvasView, pageNum: Int) {
        suppressDrawingDidChangePages.insert(pageNum)
        canvas.drawing = drawing
        suppressDrawingDidChangePages.remove(pageNum)
    }

    private func refreshUndoRedoState(for canvas: PKCanvasView) {
        canUndo = canvas.undoManager?.canUndo ?? false
        canRedo = canvas.undoManager?.canRedo ?? false
    }

    private func recomputeMetrics() {
        dirtyPageCount = dirtyPages.count
        var count = 0
        var accounted: Set<Int> = []
        for (pageNum, drawing) in drawingsByPage {
            count += drawing.strokes.count
            accounted.insert(pageNum)
        }
        for (pageNum, seeds) in initialSeedsByPage where !accounted.contains(pageNum) {
            count += seeds.count
        }
        totalStrokeCount = count
    }

    private func uiDrawingPolicy(_ policy: NativeInkDrawingPolicy) -> PKCanvasViewDrawingPolicy {
        switch policy {
        case .anyInput: return .anyInput
        case .pencilOnly: return .pencilOnly
        }
    }

    private func extractSelectionOrLatestRegion(on pageNum: Int) -> (text: String?, regionNorm: NativeInkRect?) {
        guard let pdfPage = document.page(at: pageNum - 1) else {
            return (nil, nil)
        }
        let geometry = pageGeometry(for: pdfPage)

        // 1. Prefer an active text selection on this PDF page if present.
        if let selection = pdfView?.currentSelection,
           selection.pages.contains(pdfPage),
           let rawText = selection.string?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawText.isEmpty {
            let pdfBounds = selection.bounds(for: pdfPage)
            let normRect = PdfInkCoordinateTransform.pdfRectToNormalizedRect(
                NativeInkRect(
                    x: Double(pdfBounds.origin.x),
                    y: Double(pdfBounds.origin.y),
                    width: Double(pdfBounds.size.width),
                    height: Double(pdfBounds.size.height)
                ),
                geometry: geometry
            )
            return (String(rawText.prefix(PdfInkLimits.maxExcerptChars)), normRect)
        }

        // 2. Otherwise inspect the most recently drawn stroke region (e.g. circled equation/paragraph).
        if let regionNorm = latestStrokeBoundsByPage[pageNum] {
            let expanded = PdfInkCoordinateTransform.expandNormalizedRegion(regionNorm, paddingNormalized: 0.015, minEdgeNormalized: 0.04)
            let pdfRect = PdfInkCoordinateTransform.normalizedRectToPdfRect(expanded, geometry: geometry)
            let cgPdfRect = CGRect(x: pdfRect.x, y: pdfRect.y, width: pdfRect.width, height: pdfRect.height)
            let rawText = pdfPage.selection(for: cgPdfRect)?.string?.trimmingCharacters(in: .whitespacesAndNewlines)
            let text: String?
            if let rawText, !rawText.isEmpty {
                text = String(rawText.prefix(PdfInkLimits.maxExcerptChars))
            } else {
                text = nil
            }
            return (text, regionNorm)
        }

        return (nil, nil)
    }

    private func renderCroppedRegionPNG(
        pageNumber: Int,
        regionNorm: NativeInkRect
    ) -> (data: Data, widthPx: Int, heightPx: Int)? {
        guard let pdfPage = document.page(at: pageNumber - 1) else { return nil }
        let overlayCanvas = overlayCanvasesByPage[pageNumber]
        let geometry = pageGeometry(for: pdfPage, canvasSize: overlayCanvas?.bounds.size)
        let dispSize = geometry.displayedSizePt

        let cropPt = CGRect(
            x: regionNorm.x * dispSize.width,
            y: regionNorm.y * dispSize.height,
            width: max(32, regionNorm.width * dispSize.width),
            height: max(32, regionNorm.height * dispSize.height)
        )
        let longestPt = max(cropPt.width, cropPt.height)
        let maxScale = Double(PdfInkLimits.maxCropPixelDimension) / max(1, Double(longestPt))
        let candidateScales = [min(2.0, maxScale), min(1.5, maxScale), min(1.0, maxScale)]
            .filter { $0 > 0.1 }

        let drawing = overlayCanvas?.drawing ?? drawingsByPage[pageNumber] ?? PKDrawing()
        let overlaySize = geometry.overlayCanvasSizePt
        let scaleX = overlaySize.width / max(1, dispSize.width)
        let scaleY = overlaySize.height / max(1, dispSize.height)
        let overlayCropRect = CGRect(
            x: cropPt.origin.x * scaleX,
            y: cropPt.origin.y * scaleY,
            width: cropPt.size.width * scaleX,
            height: cropPt.size.height * scaleY
        )

        for scale in candidateScales {
            let cgScale = CGFloat(scale)
            let format = UIGraphicsImageRendererFormat(for: Self.lightTraits)
            format.scale = cgScale
            format.opaque = true
            format.preferredRange = .standard

            let renderer = UIGraphicsImageRenderer(size: cropPt.size, format: format)
            let image = renderer.image { ctx in
                let cgCtx = ctx.cgContext
                UIColor.white.setFill()
                cgCtx.fill(CGRect(origin: .zero, size: cropPt.size))

                // Render upright PDF page into full displayed page space shifted by -cropPt.origin.
                // `PDFPage.draw(with: .cropBox, to:)` already applies `/Rotate` and translates
                // `cropBox.origin` to `(0, 0)` in bottom-left coordinates.
                cgCtx.saveGState()
                cgCtx.translateBy(x: -cropPt.origin.x, y: -cropPt.origin.y)
                cgCtx.translateBy(x: 0, y: CGFloat(dispSize.height))
                cgCtx.scaleBy(x: 1, y: -1)
                pdfPage.draw(with: .cropBox, to: cgCtx)
                cgCtx.restoreGState()

                // Composite PencilKit ink strokes aligned on top of the PDF crop.
                if !drawing.strokes.isEmpty {
                    Self.lightTraits.performAsCurrent {
                        let inkImg = drawing.image(from: overlayCropRect, scale: cgScale)
                        inkImg.draw(in: CGRect(origin: .zero, size: cropPt.size))
                    }
                }
            }

            if let png = image.pngData(), !png.isEmpty, png.count <= PdfInkLimits.maxCropPngBytes {
                let widthPx = max(1, Int((Double(cropPt.size.width) * scale).rounded()))
                let heightPx = max(1, Int((Double(cropPt.size.height) * scale).rounded()))
                return (png, widthPx, heightPx)
            }
        }
        return nil
    }

    private func maybeFetchRemotePageSeeds(pageNumber: Int) {
        guard seedTracker.needsRemoteFetch(for: pageNumber),
              inFlightRemoteTasks[pageNumber] == nil,
              !isLockedProvider(),
              let vaultId = request.vaultId, !vaultId.isEmpty,
              let notebookPath = request.notebookPath, !notebookPath.isEmpty else {
            return
        }
        seedTracker.markLoading(pageNumber)
        overlayCanvasesByPage[pageNumber]?.isUserInteractionEnabled = false
        if pageNumber == currentPage {
            statusBanner = "Loading existing ink for page \(pageNumber)…"
        }

        let hostPrefix: String
        if let hostId = request.hostId, !hostId.isEmpty,
           let encHost = hostId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) {
            hostPrefix = "/h/\(encHost)"
        } else {
            hostPrefix = ""
        }
        guard let encVault = vaultId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed),
              var comps = URLComponents(string: "\(originGuard.allowedOrigin.serialized)\(hostPrefix)/api/notes/vaults/\(encVault)/notebooks/page") else {
            markRemotePageSeedFailed(pageNumber: pageNumber)
            return
        }
        comps.queryItems = [
            URLQueryItem(name: "path", value: notebookPath),
            URLQueryItem(name: "page", value: String(pageNumber)),
        ]
        guard let url = comps.url, originGuard.isSameOriginNavigation(url: url) else {
            markRemotePageSeedFailed(pageNumber: pageNumber)
            return
        }

        let originGuardRef = originGuard
        let cookieHeaderRef = cookieHeader
        inFlightRemoteTasks[pageNumber] = Task { @MainActor [weak self] in
            defer { self?.inFlightRemoteTasks.removeValue(forKey: pageNumber) }
            guard let self, !self.isLockedProvider() else { return }

            var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
            req.httpMethod = "GET"
            req.httpShouldHandleCookies = false
            if let cookieHeaderRef, !cookieHeaderRef.isEmpty {
                req.setValue(cookieHeaderRef, forHTTPHeaderField: "Cookie")
            }

            let cfg = URLSessionConfiguration.ephemeral
            cfg.urlCache = nil
            cfg.httpShouldSetCookies = false
            cfg.httpCookieAcceptPolicy = .never
            let delegate = SameOriginRedirectDelegate(originGuard: originGuardRef)
            let session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
            defer { session.finishTasksAndInvalidate() }

            guard let (data, response) = try? await session.data(for: req),
                  !Task.isCancelled,
                  !self.isLockedProvider() else {
                if !Task.isCancelled && !self.isLockedProvider() {
                    self.markRemotePageSeedFailed(pageNumber: pageNumber)
                }
                return
            }

            guard !delegate.didBlockCrossOriginRedirect,
                  let http = response as? HTTPURLResponse,
                  let finalURL = http.url,
                  originGuardRef.isSameOriginNavigation(url: finalURL),
                  (200...299).contains(http.statusCode),
                  let page = self.document.page(at: pageNumber - 1) else {
                self.markRemotePageSeedFailed(pageNumber: pageNumber)
                return
            }

            switch Self.decodeRemoteNotebookPage(data: data) {
            case .ok(let decodedSeeds):
                self.seedTracker.markSucceeded(pageNumber)
                self.initialSeedsByPage[pageNumber] = decodedSeeds
                if !decodedSeeds.isEmpty {
                    let geom = self.pageGeometry(for: page, canvasSize: self.overlayCanvasesByPage[pageNumber]?.bounds.size)
                    let built = self.buildPKDrawing(from: decodedSeeds, geometry: geom)
                    self.drawingsByPage[pageNumber] = built
                    if let canvas = self.overlayCanvasesByPage[pageNumber] {
                        self.setDrawingSilently(built, on: canvas, pageNum: pageNumber)
                    }
                }
                if let canvas = self.overlayCanvasesByPage[pageNumber] {
                    canvas.isUserInteractionEnabled = true
                    if pageNumber == self.currentPage {
                        self.activateToolPicker(on: canvas)
                    }
                }
                if self.statusBanner == "Loading existing ink for page \(pageNumber)…" {
                    self.statusBanner = nil
                }
                self.recomputeMetrics()

            case .invalid(let message):
                self.seedTracker.markInvalid(pageNumber)
                self.overlayCanvasesByPage[pageNumber]?.isUserInteractionEnabled = false
                self.statusBanner = message ?? "Page \(pageNumber) ink file is invalid on server and cannot be edited."

            case .failed:
                self.markRemotePageSeedFailed(pageNumber: pageNumber)
            }
        }
    }

    private func markRemotePageSeedFailed(pageNumber: Int) {
        seedTracker.markFailed(pageNumber)
        if let canvas = overlayCanvasesByPage[pageNumber] {
            canvas.isUserInteractionEnabled = true
            if pageNumber == currentPage {
                activateToolPicker(on: canvas)
            }
        }
        statusBanner = "Could not load existing ink for page \(pageNumber); new strokes will merge without deleting existing ink."
    }

    private enum RemoteNotebookPageOutcome {
        case ok([NativePdfInkStroke])
        case invalid(String?)
        case failed
    }

    private struct RemoteNotebookPageResponse: Decodable {
        struct PageData: Decodable {
            struct Stroke: Decodable {
                let id: String
                let tool: String
                let color: String
                let widthPt: Double
                let opacity: Double
                let createdAt: String
                let updatedAt: String
                let points: [[Double]]
            }
            let widthPt: Double
            let heightPt: Double
            let strokes: [Stroke]
        }
        let exists: Bool
        let state: String
        let error: String?
        let data: PageData?
    }

    private static func decodeRemoteNotebookPage(data: Data) -> RemoteNotebookPageOutcome {
        guard let decoded = try? JSONDecoder().decode(RemoteNotebookPageResponse.self, from: data) else {
            return .failed
        }
        if decoded.state == "invalid" {
            return .invalid(decoded.error)
        }
        guard decoded.state == "ok" else {
            return .failed
        }
        guard decoded.exists,
              let pageData = decoded.data,
              pageData.widthPt > 0,
              pageData.heightPt > 0 else {
            return .ok([])
        }
        let strokes: [NativePdfInkStroke] = pageData.strokes.compactMap { s in
            let pts: [NativePdfInkPoint] = s.points.compactMap { tuple in
                guard tuple.count >= 2, tuple[0].isFinite, tuple[1].isFinite else { return nil }
                let xPt = tuple[0]
                let yPt = tuple[1]
                let nx = min(max(xPt / pageData.widthPt, 0), 1)
                let ny = min(max(yPt / pageData.heightPt, 0), 1)
                let pressure = tuple.count >= 3 && tuple[2].isFinite ? min(max(tuple[2], 0), 2) : 0.5
                let tiltX = tuple.count >= 4 && tuple[3].isFinite ? min(max(tuple[3], -90), 90) : 0
                let tiltY = tuple.count >= 5 && tuple[4].isFinite ? min(max(tuple[4], -90), 90) : 0
                let tOffsetMs = tuple.count >= 6 && tuple[5].isFinite ? max(0, tuple[5]) : 0
                return NativePdfInkPoint(
                    x: NativeInkNormalizer.round(nx, places: 5),
                    y: NativeInkNormalizer.round(ny, places: 5),
                    xPt: NativeInkNormalizer.round(xPt, places: 2),
                    yPt: NativeInkNormalizer.round(yPt, places: 2),
                    pressure: NativeInkNormalizer.round(pressure, places: 3),
                    tiltX: NativeInkNormalizer.round(tiltX, places: 2),
                    tiltY: NativeInkNormalizer.round(tiltY, places: 2),
                    tOffsetMs: NativeInkNormalizer.round(tOffsetMs, places: 1)
                )
            }
            guard !pts.isEmpty else { return nil }
            let tool = s.tool == "highlighter" ? "highlighter" : "pen"
            return NativePdfInkStroke(
                id: s.id,
                inkType: tool == "highlighter" ? "marker" : "pen",
                mappedTool: tool,
                color: s.color,
                opacity: s.opacity,
                widthPt: s.widthPt,
                createdAt: s.createdAt,
                updatedAt: s.updatedAt,
                points: pts
            )
        }
        return .ok(strokes)
    }

    private func buildPKDrawing(from seeds: [NativePdfInkStroke], geometry: PdfPageGeometry) -> PKDrawing {
        let rawStrokes = PdfInkVectorCodec.decodeToOverlayRawStrokes(seeds, geometry: geometry)
        var pkStrokes: [PKStroke] = []
        pkStrokes.reserveCapacity(rawStrokes.count)

        for raw in rawStrokes {
            let color = UIColor(
                red: CGFloat(raw.red),
                green: CGFloat(raw.green),
                blue: CGFloat(raw.blue),
                alpha: CGFloat(raw.alpha)
            )
            let inkType: PKInk.InkType = raw.inkType == "marker" ? .marker : .pen
            let ink = PKInk(inkType, color: color)
            let controlPoints: [PKStrokePoint] = raw.points.map { pt in
                let w = CGFloat(max(0.5, pt.widthPt))
                return PKStrokePoint(
                    location: CGPoint(x: pt.xPt, y: pt.yPt),
                    timeOffset: pt.timeOffsetSec,
                    size: CGSize(width: w, height: w),
                    opacity: CGFloat(pt.opacity),
                    force: CGFloat(pt.force),
                    azimuth: CGFloat(pt.azimuthRad),
                    altitude: CGFloat(pt.altitudeRad)
                )
            }
            guard !controlPoints.isEmpty else { continue }
            let path = PKStrokePath(controlPoints: controlPoints, creationDate: raw.creationDate)
            pkStrokes.append(PKStroke(ink: ink, path: path))
        }
        return PKDrawing(strokes: pkStrokes)
    }

    private func extractRawStrokes(from drawing: PKDrawing) -> [NativeInkRawStroke] {
        var result: [NativeInkRawStroke] = []
        result.reserveCapacity(drawing.strokes.count)
        for stroke in drawing.strokes {
            let (r, g, b, a) = Self.resolveSRGB(stroke.ink.color)
            let inkTypeName = Self.inkTypeIdentifier(stroke.ink.inkType)
            let path = stroke.path
            let transform = stroke.transform

            func appendRawPoint(_ point: PKStrokePoint, into points: inout [NativeInkRawPoint]) {
                let transformed = point.location.applying(transform)
                let width = max(Double(point.size.width), Double(point.size.height))
                points.append(NativeInkRawPoint(
                    xPt: Double(transformed.x),
                    yPt: Double(transformed.y),
                    force: Double(point.force),
                    altitudeRad: Double(point.altitude),
                    azimuthRad: Double(point.azimuth),
                    widthPt: width,
                    opacity: Double(point.opacity),
                    timeOffsetSec: point.timeOffset
                ))
            }

            // Although the tool picker is restricted to the vector (object) eraser, also
            // respect `stroke.mask` / `stroke.maskedPathRanges` as defense-in-depth so
            // any pixel-erased segments are never resurrected on save.
            if stroke.mask != nil {
                let visibleRanges = stroke.maskedPathRanges
                for range in visibleRanges {
                    var points: [NativeInkRawPoint] = []
                    let slice = path.interpolatedPoints(in: range, by: .parametricStep(1.0))
                    for point in slice {
                        appendRawPoint(point, into: &points)
                    }
                    guard !points.isEmpty else { continue }
                    result.append(NativeInkRawStroke(
                        inkType: inkTypeName,
                        red: r,
                        green: g,
                        blue: b,
                        alpha: a,
                        creationDate: path.creationDate,
                        points: points
                    ))
                }
            } else {
                var points: [NativeInkRawPoint] = []
                points.reserveCapacity(path.count)
                for point in path {
                    appendRawPoint(point, into: &points)
                }
                guard !points.isEmpty else { continue }
                result.append(NativeInkRawStroke(
                    inkType: inkTypeName,
                    red: r,
                    green: g,
                    blue: b,
                    alpha: a,
                    creationDate: path.creationDate,
                    points: points
                ))
            }
        }
        return result
    }

    private static func resolveSRGB(_ color: UIColor) -> (Double, Double, Double, Double) {
        let resolved = color.resolvedColor(with: lightTraits)
        if let sRGBSpace,
           let converted = resolved.cgColor.converted(
               to: sRGBSpace,
               intent: .defaultIntent,
               options: nil
           ),
           let components = converted.components {
            if components.count >= 4 {
                return (Double(components[0]), Double(components[1]), Double(components[2]), Double(components[3]))
            }
            if components.count == 2 {
                let gray = Double(components[0])
                return (gray, gray, gray, Double(components[1]))
            }
        }
        var r: CGFloat = 0
        var g: CGFloat = 0
        var b: CGFloat = 0
        var a: CGFloat = 1
        if resolved.getRed(&r, green: &g, blue: &b, alpha: &a) {
            return (Double(r), Double(g), Double(b), Double(a))
        }
        return (0x0B / 255.0, 0x0B / 255.0, 0x0D / 255.0, 1.0)
    }

    private static func inkTypeIdentifier(_ type: PKInk.InkType) -> String {
        switch type {
        case .pen: return "pen"
        case .pencil: return "pencil"
        case .marker: return "marker"
        case .monoline: return "monoline"
        case .fountainPen: return "fountainPen"
        case .watercolor: return "watercolor"
        case .crayon: return "crayon"
        default:
            return type.rawValue.split(separator: ".").last.map(String.init) ?? type.rawValue
        }
    }
}

// MARK: - SwiftUI Reader & Annotator Surface

public struct NativePdfInkView: View {
    @ObservedObject private var controller: NativePdfInkDocumentController
    private let onComplete: (NativePdfInkResultPayload) -> Void
    private let onCancel: (NativePdfInkCancelReason) -> Void

    @State private var isExporting = false
    @State private var didFinish = false
    @State private var highlightRemarkDraft = ""
    @State private var highlightColorDraft = "yellow"

    public init(
        controller: NativePdfInkDocumentController,
        onComplete: @escaping (NativePdfInkResultPayload) -> Void,
        onCancel: @escaping (NativePdfInkCancelReason) -> Void
    ) {
        self.controller = controller
        self.onComplete = onComplete
        self.onCancel = onCancel
    }

    public var body: some View {
        VStack(spacing: 0) {
            topToolbar
            Divider().overlay(PocketTheme.border)

            if let banner = controller.statusBanner {
                HStack(spacing: 8) {
                    Image(systemName: "info.circle.fill")
                        .foregroundStyle(PocketTheme.accent)
                    Text(banner)
                        .font(.caption)
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(PocketTheme.accent.opacity(0.08))
                .accessibilityIdentifier("nativePdfInk.statusBanner")
            }

            GeometryReader { geo in
                ZStack {
                    NativePdfInkCanvasView(controller: controller)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)

                    if controller.isPaletteVisible {
                        Color.black.opacity(0.001)
                            .contentShape(Rectangle())
                            .onTapGesture {
                                controller.dismissActionPalette()
                            }

                        let paletteSize = NativeInkSize(width: 268, height: 224)
                        let viewport = NativeInkSize(
                            width: max(1, Double(geo.size.width)),
                            height: max(1, Double(geo.size.height))
                        )
                        let center = PdfSqueezePaletteLayout.anchorCenter(
                            preferredPoint: controller.paletteAnchor,
                            paletteSize: paletteSize,
                            viewportSize: viewport,
                            topBarHeight: 12
                        )

                        NativePdfSqueezePaletteView(
                            isToolPickerVisible: controller.isToolPickerVisible,
                            onSelectAction: { action in
                                handleSqueezeAction(action)
                            }
                        )
                        .position(x: center.x, y: center.y)
                        .transition(.scale(scale: 0.92).combined(with: .opacity))
                    }
                }
            }
        }
        .background(PocketTheme.background.ignoresSafeArea())
        .preferredColorScheme(.light)
        .sheet(item: Binding(
            get: { controller.pendingHighlightDraft },
            set: { newVal in
                if newVal == nil {
                    controller.prepareHighlightAnnotateCancelled()
                }
            }
        )) { draft in
            HighlightAnnotateConfirmSheet(
                draft: draft,
                color: $highlightColorDraft,
                remark: $highlightRemarkDraft,
                onSave: { finalDraft in
                    guard !didFinish, !isExporting else { return }
                    isExporting = true
                    didFinish = true
                    let payload = controller.buildHighlightActionResult(draft: finalDraft)
                    onComplete(payload)
                },
                onCancel: {
                    controller.prepareHighlightAnnotateCancelled()
                }
            )
        }
    }

    private var topToolbar: some View {
        HStack(spacing: 12) {
            Button("Cancel") {
                guard !didFinish, !isExporting else { return }
                didFinish = true
                onCancel(.user)
            }
            .font(.body)
            .foregroundStyle(PocketTheme.text)
            .disabled(isExporting)
            .accessibilityIdentifier("nativePdfInk.cancelButton")

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(controller.request.title ?? "PDF Annotator")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(1)
                    Text("PDF + PencilKit")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(PocketTheme.accent.opacity(0.1), in: Capsule())
                }
                Text("Page \(controller.currentPage) of \(controller.pageCount) · \(controller.totalStrokeCount) strokes")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
                    .monospacedDigit()
                    .accessibilityIdentifier("nativePdfInk.pageIndicator")
            }

            Spacer(minLength: 8)

            HStack(spacing: 4) {
                toolbarIconButton(
                    systemName: "chevron.left",
                    label: "Previous page",
                    identifier: "nativePdfInk.prevPageButton",
                    disabled: controller.currentPage <= 1 || isExporting,
                    active: false,
                    action: { controller.goToPage(controller.currentPage - 1) }
                )
                toolbarIconButton(
                    systemName: "chevron.right",
                    label: "Next page",
                    identifier: "nativePdfInk.nextPageButton",
                    disabled: controller.currentPage >= controller.pageCount || isExporting,
                    active: false,
                    action: { controller.goToPage(controller.currentPage + 1) }
                )
                toolbarIconButton(
                    systemName: "arrow.uturn.backward",
                    label: "Undo",
                    identifier: "nativePdfInk.undoButton",
                    disabled: !controller.canUndo || isExporting,
                    active: false,
                    action: { controller.undo() }
                )
                toolbarIconButton(
                    systemName: "arrow.uturn.forward",
                    label: "Redo",
                    identifier: "nativePdfInk.redoButton",
                    disabled: !controller.canRedo || isExporting,
                    active: false,
                    action: { controller.redo() }
                )
                toolbarIconButton(
                    systemName: "pencil.tip.crop.circle",
                    label: "Toggle Tool Picker",
                    identifier: "nativePdfInk.toolPickerButton",
                    disabled: isExporting,
                    active: controller.isToolPickerVisible,
                    action: { controller.toggleToolPicker() }
                )
                toolbarIconButton(
                    systemName: "sparkles",
                    label: "Pencil Pro Actions",
                    identifier: "nativePdfInk.actionsPaletteButton",
                    disabled: isExporting,
                    active: controller.isPaletteVisible,
                    action: { controller.toggleActionPalette() }
                )

                Button {
                    let next: NativeInkDrawingPolicy = (controller.drawingPolicy == .pencilOnly) ? .anyInput : .pencilOnly
                    controller.updateDrawingPolicy(next)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "applepencil")
                            .font(.system(size: 13, weight: .medium))
                        Text(controller.drawingPolicy == .pencilOnly ? "Pencil only" : "Any input")
                            .font(.caption.weight(.medium))
                    }
                    .foregroundStyle(controller.drawingPolicy == .pencilOnly ? PocketTheme.accent : PocketTheme.text)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        controller.drawingPolicy == .pencilOnly
                            ? PocketTheme.accent.opacity(0.12)
                            : PocketTheme.elevated,
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)
                .disabled(isExporting)
                .accessibilityIdentifier("nativePdfInk.pencilOnlyToggle")
            }

            Button {
                guard !didFinish, !isExporting else { return }
                isExporting = true
                didFinish = true
                let payload = controller.exportResult(action: nil)
                onComplete(payload)
            } label: {
                if isExporting {
                    ProgressView()
                        .tint(.white)
                        .frame(minWidth: 56, minHeight: 20)
                } else {
                    Text("Save")
                        .font(.subheadline.weight(.semibold))
                        .frame(minWidth: 56)
                }
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(
                isExporting ? PocketTheme.accent.opacity(0.45) : PocketTheme.accent,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
            .buttonStyle(.plain)
            .disabled(isExporting)
            .accessibilityIdentifier("nativePdfInk.saveButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(PocketTheme.elevated)
    }

    private func toolbarIconButton(
        systemName: String,
        label: String,
        identifier: String,
        disabled: Bool,
        active: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(
                    disabled
                        ? PocketTheme.textDim.opacity(0.45)
                        : (active ? PocketTheme.accent : PocketTheme.text)
                )
                .frame(width: 34, height: 32)
                .background(
                    active ? PocketTheme.accent.opacity(0.12) : Color.clear,
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityLabel(label)
        .accessibilityIdentifier(identifier)
    }

    private func handleSqueezeAction(_ action: PencilProSqueezeAction) {
        switch action {
        case .toolPicker:
            controller.dismissActionPalette()
            controller.toggleToolPicker()
        case .highlightAnnotate:
            highlightColorDraft = "yellow"
            highlightRemarkDraft = ""
            controller.prepareHighlightAnnotateDraft()
        case .askAiRegion:
            guard !didFinish, !isExporting else { return }
            isExporting = true
            didFinish = true
            let payload = controller.buildAskAiRegionResult()
            onComplete(payload)
        case .fastTranslate:
            guard !didFinish, !isExporting else { return }
            if let payload = controller.buildFastTranslateResult() {
                isExporting = true
                didFinish = true
                onComplete(payload)
            }
        }
    }
}

private extension NativePdfInkDocumentController {
    func prepareHighlightAnnotateCancelled() {
        pendingHighlightDraft = nil
    }
}

/// Compact PocketAgent Apple Pencil Pro squeeze action palette.
private struct NativePdfSqueezePaletteView: View {
    let isToolPickerVisible: Bool
    let onSelectAction: (PencilProSqueezeAction) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "applepencil")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                Text("PocketAgent Actions")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.top, 8)
            .padding(.bottom, 2)

            ForEach(PencilProSqueezeAction.allCases, id: \.self) { action in
                Button {
                    onSelectAction(action)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: action.systemImage)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .frame(width: 22)
                        Text(
                            action == .toolPicker
                                ? (isToolPickerVisible ? "Hide Tool Picker" : "Show Tool Picker")
                                : action.title
                        )
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PocketTheme.text)
                        Spacer()
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("nativePdfInk.squeezeAction.\(action.rawValue)")
            }
        }
        .padding(.bottom, 8)
        .frame(width: 268)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.14), radius: 18, x: 0, y: 8)
        .accessibilityIdentifier("nativePdfInk.squeezePalette")
    }
}

private struct HighlightAnnotateConfirmSheet: View {
    let draft: NativePdfInkDocumentController.HighlightAnnotationDraft
    @Binding var color: String
    @Binding var remark: String
    let onSave: (NativePdfInkDocumentController.HighlightAnnotationDraft) -> Void
    let onCancel: () -> Void

    private let colors = ["yellow", "green", "blue", "pink", "purple"]

    var body: some View {
        NavigationStack {
            Form {
                Section("Page \(draft.page)") {
                    if !draft.selectedText.isEmpty {
                        Text(draft.selectedText)
                            .font(.callout)
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(5)
                    } else {
                        Text("Region highlight on page \(draft.page)")
                            .font(.callout)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }

                Section("Highlight Color") {
                    Picker("Color", selection: $color) {
                        ForEach(colors, id: \.self) { c in
                            Text(c.capitalized).tag(c)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                Section("Annotation Remark (Optional)") {
                    TextEditor(text: $remark)
                        .frame(minHeight: 90)
                        .accessibilityIdentifier("nativePdfInk.highlightRemarkEditor")
                }
            }
            .navigationTitle("Highlight → Annotate")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save Annotation") {
                        var updated = draft
                        updated.color = color
                        updated.remark = remark
                        onSave(updated)
                    }
                    .accessibilityIdentifier("nativePdfInk.highlightConfirmButton")
                }
            }
        }
        .preferredColorScheme(.light)
        .presentationDetents([.medium])
    }
}

// MARK: - UIViewRepresentable: PDFView + Per-Page PKCanvasView + UIPencilInteraction

private struct NativePdfInkCanvasView: UIViewRepresentable {
    let controller: NativePdfInkDocumentController

    func makeCoordinator() -> Coordinator {
        Coordinator(controller: controller)
    }

    func makeUIView(context: Context) -> PDFView {
        let pdfView = PDFView(frame: .zero)
        pdfView.backgroundColor = UIColor(white: 0.95, alpha: 1.0)
        pdfView.displayMode = .singlePageContinuous
        pdfView.displayDirection = .vertical
        pdfView.autoScales = true
        pdfView.displaysPageBreaks = true
        pdfView.isInMarkupMode = true
        pdfView.pageOverlayViewProvider = context.coordinator
        pdfView.accessibilityIdentifier = "nativePdfInk.pdfView"

        // Restrict the tool picker to the whole-stroke vector eraser (on iPadOS 18+ via
        // `PKToolPicker(toolItems:)`, and enforced on iPadOS 17.x inside
        // `handleToolPickerSelectionDidChange`) so erased strokes map cleanly to
        // deterministic cross-platform vector tombstones.
        let picker: PKToolPicker
        if #available(iOS 18.0, *) {
            let defaultPenColor = UIColor(red: 0x0B / 255.0, green: 0x0B / 255.0, blue: 0x0D / 255.0, alpha: 1.0)
            let defaultMarkerColor = UIColor(red: 0xFD / 255.0, green: 0xE0 / 255.0, blue: 0x47 / 255.0, alpha: 0.45)
            picker = PKToolPicker(toolItems: [
                PKToolPickerInkingItem(type: .pen, color: defaultPenColor, width: 3.0),
                PKToolPickerInkingItem(type: .marker, color: defaultMarkerColor, width: 18.0),
                PKToolPickerInkingItem(type: .pencil),
                PKToolPickerEraserItem(type: .vector),
                PKToolPickerLassoItem(),
                PKToolPickerRulerItem(),
            ])
        } else {
            picker = PKToolPicker()
        }
        picker.selectedTool = controller.currentPKTool
        picker.addObserver(context.coordinator)
        context.coordinator.toolPicker = picker
        controller.toolPicker = picker
        controller.pdfView = pdfView

        // Apple Pencil Pro squeeze & double-tap interaction (`UIPencilInteraction`, iPadOS 17.5+ squeeze).
        let pencilInteraction = UIPencilInteraction()
        pencilInteraction.delegate = context.coordinator
        pdfView.addInteraction(pencilInteraction)
        context.coordinator.pencilInteraction = pencilInteraction

        // Passive Apple Pencil hover tracker (preserves PKCanvasView native hover preview).
        let hoverRecognizer = UIHoverGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handleHover(_:))
        )
        hoverRecognizer.cancelsTouchesInView = false
        pdfView.addGestureRecognizer(hoverRecognizer)

        NotificationCenter.default.addObserver(
            context.coordinator,
            selector: #selector(Coordinator.handlePdfPageChanged(_:)),
            name: .PDFViewPageChanged,
            object: pdfView
        )

        pdfView.document = controller.document
        if let initialPage = controller.document.page(at: max(0, controller.currentPage - 1)) {
            pdfView.go(to: initialPage)
        }

        return pdfView
    }

    func updateUIView(_ uiView: PDFView, context: Context) {
        // Never reassign `uiView.document` or overlay drawings during SwiftUI re-renders
        // to preserve 120 Hz Metal ink responsiveness.
    }

    static func dismantleUIView(_ uiView: PDFView, coordinator: Coordinator) {
        NotificationCenter.default.removeObserver(coordinator)
        if let interaction = coordinator.pencilInteraction {
            uiView.removeInteraction(interaction)
            coordinator.pencilInteraction = nil
        }
        if let picker = coordinator.toolPicker {
            picker.removeObserver(coordinator)
            coordinator.toolPicker = nil
        }
        uiView.pageOverlayViewProvider = nil
        uiView.document = nil
        coordinator.controller.pdfView = nil
        coordinator.controller.toolPicker = nil
    }

    @MainActor
    final class Coordinator: NSObject, PDFPageOverlayViewProvider, PKCanvasViewDelegate, PKToolPickerObserver, UIPencilInteractionDelegate {
        let controller: NativePdfInkDocumentController
        var toolPicker: PKToolPicker?
        var pencilInteraction: UIPencilInteraction?

        init(controller: NativePdfInkDocumentController) {
            self.controller = controller
            super.init()
        }

        // MARK: PDFPageOverlayViewProvider

        nonisolated func pdfView(_ view: PDFView, overlayViewFor page: PDFPage) -> UIView? {
            // PDFKit invokes PDFPageOverlayViewProvider callbacks synchronously on the main thread.
            nonisolated(unsafe) let page = page
            return MainActor.assumeIsolated {
                let canvas = controller.overlayCanvas(for: page)
                canvas.delegate = self
                return canvas
            }
        }

        nonisolated func pdfView(_ pdfView: PDFView, willDisplayOverlayView overlayView: UIView, for page: PDFPage) {
            nonisolated(unsafe) let page = page
            MainActor.assumeIsolated {
                if let canvas = overlayView as? PKCanvasView {
                    canvas.delegate = self
                    controller.willDisplayOverlay(canvas, for: page)
                }
            }
        }

        nonisolated func pdfView(_ pdfView: PDFView, willEndDisplayingOverlayView overlayView: UIView, for page: PDFPage) {
            nonisolated(unsafe) let page = page
            MainActor.assumeIsolated {
                if let canvas = overlayView as? PKCanvasView {
                    controller.willEndDisplayingOverlay(canvas, for: page)
                }
            }
        }

        // MARK: PKCanvasViewDelegate & PKToolPickerObserver

        func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
            controller.handleDrawingDidChange(on: canvasView)
        }

        func toolPickerSelectedToolDidChange(_ toolPicker: PKToolPicker) {
            controller.handleToolPickerSelectionDidChange(toolPicker)
        }

        @available(iOS 18.0, *)
        func toolPickerSelectedToolItemDidChange(_ toolPicker: PKToolPicker) {
            controller.handleToolPickerSelectionDidChange(toolPicker)
        }

        // MARK: Hover & Page Change

        @objc func handleHover(_ recognizer: UIHoverGestureRecognizer) {
            switch recognizer.state {
            case .began, .changed:
                let loc = recognizer.location(in: recognizer.view)
                controller.handleHoverUpdate(location: loc, isHovering: true)
            case .ended, .cancelled, .failed:
                controller.handleHoverUpdate(location: nil, isHovering: false)
            default:
                break
            }
        }

        @objc func handlePdfPageChanged(_ notification: Notification) {
            controller.handlePageChanged()
        }

        // MARK: UIPencilInteractionDelegate (Apple Pencil Pro Squeeze + Double-Tap)

        @available(iOS 17.5, *)
        func pencilInteraction(
            _ interaction: UIPencilInteraction,
            didReceiveSqueeze squeeze: UIPencilInteraction.Squeeze
        ) {
            let phase: PencilProGesturePhase
            switch squeeze.phase {
            case .began: phase = .began
            case .changed: phase = .changed
            case .ended: phase = .ended
            case .cancelled: phase = .cancelled
            @unknown default: phase = .cancelled
            }
            let hoverLocation = squeeze.hoverPose?.location
            controller.handlePencilSqueeze(phase: phase, hoverLocation: hoverLocation)
        }

        @available(iOS 17.5, *)
        func pencilInteraction(
            _ interaction: UIPencilInteraction,
            didReceiveTap tap: UIPencilInteraction.Tap
        ) {
            controller.handlePencilDoubleTap(
                preferredAction: Self.mapPreferredTapAction(UIPencilInteraction.preferredTapAction)
            )
        }

        func pencilInteractionDidTap(_ interaction: UIPencilInteraction) {
            controller.handlePencilDoubleTap(
                preferredAction: Self.mapPreferredTapAction(UIPencilInteraction.preferredTapAction)
            )
        }

        private static func mapPreferredTapAction(_ action: UIPencilPreferredAction) -> PencilProPreferredTapAction {
            switch action {
            case .ignore: return .ignore
            case .switchEraser: return .switchEraser
            case .switchPrevious: return .switchPrevious
            case .showColorPalette: return .showColorPalette
            case .showInkAttributes: return .showInkAttributes
            @unknown default: return .switchEraser
            }
        }
    }
}
#endif
#endif
