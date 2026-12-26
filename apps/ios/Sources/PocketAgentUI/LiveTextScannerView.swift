#if canImport(UIKit)
#if canImport(AVFoundation)
import AVFoundation
#endif
import Foundation
import ObjectiveC
import PocketAgentCore
import SwiftUI
import UIKit
#if canImport(VisionKit)
import VisionKit
#endif

/// Presents Apple's native VisionKit Live Text camera OCR viewfinder (`DataScannerViewController`)
/// so users can tap highlighted text blocks / terminal stack traces / URLs / QR codes (or tap
/// **Capture All**) and deliver clean text strictly in memory via `pocketagent:native-live-text-result`.
///
/// Zero paid entitlements (reuses `NSCameraUsageDescription`), never writes camera frames or
/// extracted text to disk, and compiles cleanly when `VisionKit` is unavailable.
@MainActor
public enum LiveTextScannerPresenter {
    /// Whether this device's hardware/OS supports VisionKit `DataScannerViewController`,
    /// independent of whether the user has answered the camera permission prompt yet.
    public static var isDeviceSupported: Bool {
        #if canImport(VisionKit)
        return DataScannerViewController.isSupported
        #else
        return false
        #endif
    }

    /// Projects the current `AVCaptureDevice` video authorization status into a
    /// Foundation-only enum without requiring `@MainActor` isolation.
    public nonisolated static func currentCameraAuthorizationStatus() -> LiveTextCameraAuthorizationStatus {
        #if canImport(AVFoundation)
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .notDetermined:
            return .notDetermined
        case .authorized:
            return .authorized
        case .denied:
            return .denied
        case .restricted:
            return .restricted
        @unknown default:
            return .denied
        }
        #else
        return .denied
        #endif
    }

    /// Advertises `capabilities.liveTextScanner` whenever `DataScannerViewController.isSupported`
    /// is true and camera access is `.notDetermined` (fresh install) or `.authorized`.
    /// Hidden when unsupported, `.denied`, or `.restricted`.
    public static var isSupportedOnCurrentDevice: Bool {
        LiveTextScannerPolicy.shouldAdvertiseCapability(
            isSupported: isDeviceSupported,
            authorizationStatus: currentCameraAuthorizationStatus()
        )
    }

    /// Whether VisionKit `DataScannerViewController` is currently ready to start scanning
    /// (device supported AND camera available after authorization).
    public static var isAvailableNow: Bool {
        #if canImport(VisionKit)
        return DataScannerViewController.isSupported && DataScannerViewController.isAvailable
        #else
        return false
        #endif
    }

    /// Requests video camera access from a `nonisolated` context so the completion handler
    /// passed to `AVCaptureDevice.requestAccess(for: .video)` never inherits `@MainActor`
    /// isolation in Swift 6 when AVFoundation invokes it on a background queue.
    public nonisolated static func requestCameraAccess() async -> Bool {
        #if canImport(AVFoundation)
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            return true
        case .denied, .restricted:
            return false
        case .notDetermined:
            return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                AVCaptureDevice.requestAccess(for: .video) { granted in
                    continuation.resume(returning: granted)
                }
            }
        @unknown default:
            return false
        }
        #else
        return false
        #endif
    }

    @discardableResult
    public static func present(
        request: LiveTextScanRequest,
        from presenter: UIViewController,
        onComplete: @escaping @MainActor (LiveTextScanResultPayload) -> Void
    ) -> UIViewController? {
        #if canImport(VisionKit)
        guard isAvailableNow else {
            onComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
            return nil
        }

        let container = LiveTextScannerContainerViewController(
            request: request,
            onComplete: onComplete
        )
        container.modalPresentationStyle = .fullScreen
        presenter.present(container, animated: true)
        return container
        #else
        onComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
        return nil
        #endif
    }
}

#if canImport(VisionKit)

/// SwiftUI `UIViewControllerRepresentable` wrapper around `LiveTextScannerContainerViewController`.
public struct LiveTextScannerView: UIViewControllerRepresentable {
    public let request: LiveTextScanRequest
    public let onComplete: @MainActor (LiveTextScanResultPayload) -> Void

    public init(
        request: LiveTextScanRequest,
        onComplete: @escaping @MainActor (LiveTextScanResultPayload) -> Void
    ) {
        self.request = request
        self.onComplete = onComplete
    }

    public func makeUIViewController(context: Context) -> LiveTextScannerContainerViewController {
        LiveTextScannerContainerViewController(request: request, onComplete: onComplete)
    }

    public func updateUIViewController(
        _ uiViewController: LiveTextScannerContainerViewController,
        context: Context
    ) {}
}

/// Full-screen container hosting `DataScannerViewController` with translucent native glass
/// **Cancel** and **Capture All** controls plus live tap-to-capture highlighting.
@MainActor
public final class LiveTextScannerContainerViewController: UIViewController, LockDismissibleModal {
    private let request: LiveTextScanRequest
    private var onComplete: (@MainActor (LiveTextScanResultPayload) -> Void)?
    private var scanner: DataScannerViewController?
    private var didFinish = false

    private struct VisibleRecognizedEntry {
        let id: UUID
        let kind: LiveTextRecognizedKind
        let text: String
        let sortY: CGFloat
        let sortX: CGFloat
    }

    private var visibleEntries: [UUID: VisibleRecognizedEntry] = [:]

    private let topBarBlur = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterialDark))
    private let bottomBarBlur = UIVisualEffectView(effect: UIBlurEffect(style: .systemUltraThinMaterialDark))
    private let titleLabel = UILabel()
    private let hintLabel = UILabel()
    private let cancelButton = UIButton(type: .system)
    private let captureAllButton = UIButton(type: .system)

    public init(
        request: LiveTextScanRequest,
        onComplete: @escaping @MainActor (LiveTextScanResultPayload) -> Void
    ) {
        self.request = request
        self.onComplete = onComplete
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    public override var preferredStatusBarStyle: UIStatusBarStyle {
        .lightContent
    }

    public func prepareForLockDismissal() {
        stopScanningSafely()
        visibleEntries.removeAll()
        fireOnce(.cancelled(requestId: request.requestId, reason: .locked))
    }

    public override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let recognizedTypes = Self.recognizedDataTypes(for: request.mode)
        let dataScanner = DataScannerViewController(
            recognizedDataTypes: recognizedTypes,
            qualityLevel: .balanced,
            recognizesMultipleItems: true,
            isHighFrameRateTrackingEnabled: true,
            isPinchToZoomEnabled: true,
            isGuidanceEnabled: true,
            isHighlightingEnabled: true
        )
        dataScanner.delegate = self
        addChild(dataScanner)
        dataScanner.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(dataScanner.view)
        NSLayoutConstraint.activate([
            dataScanner.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            dataScanner.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            dataScanner.view.topAnchor.constraint(equalTo: view.topAnchor),
            dataScanner.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        dataScanner.didMove(toParent: self)
        self.scanner = dataScanner

        installChromeOverlay()
        updateCaptureAllButtonState()
    }

    public override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !didFinish, let scanner else { return }
        guard DataScannerViewController.isSupported && DataScannerViewController.isAvailable else {
            dismissAndComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
            return
        }
        do {
            try scanner.startScanning()
        } catch {
            dismissAndComplete(.cancelled(requestId: request.requestId, reason: .failed))
        }
    }

    public override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopScanningSafely()
    }

    public override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed && !didFinish {
            visibleEntries.removeAll()
            fireOnce(.cancelled(requestId: request.requestId, reason: .dismissed))
        }
    }

    private func installChromeOverlay() {
        topBarBlur.translatesAutoresizingMaskIntoConstraints = false
        topBarBlur.layer.cornerRadius = 18
        topBarBlur.clipsToBounds = true
        view.addSubview(topBarBlur)

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.font = .preferredFont(forTextStyle: .subheadline).withWeight(.semibold)
        titleLabel.textColor = .white
        titleLabel.textAlignment = .center
        titleLabel.text = Self.headerTitle(for: request.mode)
        topBarBlur.contentView.addSubview(titleLabel)

        hintLabel.translatesAutoresizingMaskIntoConstraints = false
        hintLabel.font = .preferredFont(forTextStyle: .caption1)
        hintLabel.textColor = UIColor.white.withAlphaComponent(0.78)
        hintLabel.textAlignment = .center
        hintLabel.numberOfLines = 2
        hintLabel.text = "Tap any highlighted block or choose Capture All"
        topBarBlur.contentView.addSubview(hintLabel)

        bottomBarBlur.translatesAutoresizingMaskIntoConstraints = false
        bottomBarBlur.layer.cornerRadius = 22
        bottomBarBlur.clipsToBounds = true
        view.addSubview(bottomBarBlur)

        var cancelConfig = UIButton.Configuration.plain()
        cancelConfig.title = "Cancel"
        cancelConfig.baseForegroundColor = .white
        cancelConfig.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16)
        cancelButton.configuration = cancelConfig
        cancelButton.translatesAutoresizingMaskIntoConstraints = false
        cancelButton.accessibilityIdentifier = "liveTextScanner.cancelButton"
        cancelButton.isPointerInteractionEnabled = true
        cancelButton.addTarget(self, action: #selector(handleCancel), for: .touchUpInside)

        var captureConfig = UIButton.Configuration.filled()
        captureConfig.title = "Capture All"
        captureConfig.baseBackgroundColor = UIColor(red: 10.0 / 255.0, green: 102.0 / 255.0, blue: 1.0, alpha: 1.0)
        captureConfig.baseForegroundColor = .white
        captureConfig.cornerStyle = .capsule
        captureConfig.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 18, bottom: 10, trailing: 18)
        captureAllButton.configuration = captureConfig
        captureAllButton.translatesAutoresizingMaskIntoConstraints = false
        captureAllButton.accessibilityIdentifier = "liveTextScanner.captureAllButton"
        captureAllButton.isPointerInteractionEnabled = true
        captureAllButton.addTarget(self, action: #selector(handleCaptureAll), for: .touchUpInside)

        let buttonStack = UIStackView(arrangedSubviews: [cancelButton, captureAllButton])
        buttonStack.axis = .horizontal
        buttonStack.spacing = 12
        buttonStack.alignment = .center
        buttonStack.distribution = .equalSpacing
        buttonStack.translatesAutoresizingMaskIntoConstraints = false
        bottomBarBlur.contentView.addSubview(buttonStack)

        NSLayoutConstraint.activate([
            topBarBlur.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            topBarBlur.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            topBarBlur.leadingAnchor.constraint(greaterThanOrEqualTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            topBarBlur.trailingAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),

            titleLabel.topAnchor.constraint(equalTo: topBarBlur.contentView.topAnchor, constant: 10),
            titleLabel.leadingAnchor.constraint(equalTo: topBarBlur.contentView.leadingAnchor, constant: 16),
            titleLabel.trailingAnchor.constraint(equalTo: topBarBlur.contentView.trailingAnchor, constant: -16),

            hintLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 3),
            hintLabel.leadingAnchor.constraint(equalTo: topBarBlur.contentView.leadingAnchor, constant: 16),
            hintLabel.trailingAnchor.constraint(equalTo: topBarBlur.contentView.trailingAnchor, constant: -16),
            hintLabel.bottomAnchor.constraint(equalTo: topBarBlur.contentView.bottomAnchor, constant: -10),

            bottomBarBlur.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -18),
            bottomBarBlur.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            bottomBarBlur.leadingAnchor.constraint(greaterThanOrEqualTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            bottomBarBlur.trailingAnchor.constraint(lessThanOrEqualTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),

            buttonStack.topAnchor.constraint(equalTo: bottomBarBlur.contentView.topAnchor, constant: 8),
            buttonStack.bottomAnchor.constraint(equalTo: bottomBarBlur.contentView.bottomAnchor, constant: -8),
            buttonStack.leadingAnchor.constraint(equalTo: bottomBarBlur.contentView.leadingAnchor, constant: 12),
            buttonStack.trailingAnchor.constraint(equalTo: bottomBarBlur.contentView.trailingAnchor, constant: -12),
        ])
    }

    private func updateCaptureAllButtonState() {
        let count = visibleEntries.count
        captureAllButton.isEnabled = count > 0
        captureAllButton.alpha = count > 0 ? 1.0 : 0.55
        if count > 0 {
            captureAllButton.configuration?.title = "Capture All (\(count))"
        } else {
            captureAllButton.configuration?.title = "Capture All"
        }
    }

    @objc private func handleCancel() {
        HapticsManager.shared.trigger(.light, isLocked: false)
        dismissAndComplete(.cancelled(requestId: request.requestId, reason: .user))
    }

    @objc private func handleCaptureAll() {
        guard !didFinish else { return }
        let ordered = visibleEntries.values.sorted { lhs, rhs in
            if abs(lhs.sortY - rhs.sortY) > 12 {
                return lhs.sortY < rhs.sortY
            }
            return lhs.sortX < rhs.sortX
        }
        let blocks = ordered.map(\.text)
        guard let cleaned = LiveTextRequestValidator.cleanExtractedText(blocks) else {
            dismissAndComplete(.cancelled(requestId: request.requestId, reason: .empty))
            return
        }
        let primaryKind: LiveTextRecognizedKind = ordered.allSatisfy({ $0.kind == .barcode })
            ? .barcode
            : .text
        HapticsManager.shared.trigger(.success, isLocked: false)
        let createdAt = Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(Date())
        dismissAndComplete(.done(
            requestId: request.requestId,
            mode: request.mode,
            kind: primaryKind,
            text: cleaned.text,
            itemCount: cleaned.itemCount,
            truncated: cleaned.truncated,
            createdAt: createdAt
        ))
    }

    private func stopScanningSafely() {
        scanner?.stopScanning()
    }

    private func dismissAndComplete(_ payload: LiveTextScanResultPayload) {
        guard !didFinish else { return }
        stopScanningSafely()
        visibleEntries.removeAll()
        if presentingViewController != nil && !isBeingDismissed {
            didFinish = true
            dismiss(animated: true) { [weak self] in
                Task { @MainActor in
                    self?.deliver(payload)
                }
            }
        } else {
            fireOnce(payload)
        }
    }

    private func fireOnce(_ payload: LiveTextScanResultPayload) {
        guard !didFinish else { return }
        didFinish = true
        deliver(payload)
    }

    private func deliver(_ payload: LiveTextScanResultPayload) {
        guard let handler = onComplete else { return }
        onComplete = nil
        handler(payload)
    }

    private static func recognizedDataTypes(for mode: LiveTextScanMode) -> Set<DataScannerViewController.RecognizedDataType> {
        switch mode {
        case .text:
            return [.text()]
        case .barcode:
            return [.barcode()]
        case .all:
            return [.text(), .barcode()]
        }
    }

    private static func headerTitle(for mode: LiveTextScanMode) -> String {
        switch mode {
        case .text:
            return "Live Text Scanner"
        case .barcode:
            return "Barcode & QR Scanner"
        case .all:
            return "Live Text & QR Scanner"
        }
    }

    private static func extractEntry(from item: RecognizedItem) -> VisibleRecognizedEntry? {
        let bounds = item.bounds
        let sortY = min(bounds.topLeft.y, bounds.topRight.y)
        let sortX = min(bounds.topLeft.x, bounds.bottomLeft.x)
        switch item {
        case .text(let textItem):
            let trimmed = textItem.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            return VisibleRecognizedEntry(
                id: item.id,
                kind: .text,
                text: textItem.transcript,
                sortY: sortY,
                sortX: sortX
            )
        case .barcode(let barcodeItem):
            guard let payload = barcodeItem.payloadStringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !payload.isEmpty else {
                return nil
            }
            return VisibleRecognizedEntry(
                id: item.id,
                kind: .barcode,
                text: payload,
                sortY: sortY,
                sortX: sortX
            )
        @unknown default:
            return nil
        }
    }
}

extension LiveTextScannerContainerViewController: DataScannerViewControllerDelegate {
    public func dataScanner(
        _ dataScanner: DataScannerViewController,
        didTapOn item: RecognizedItem
    ) {
        guard !didFinish,
              let entry = Self.extractEntry(from: item),
              let cleaned = LiveTextRequestValidator.cleanExtractedText([entry.text]) else {
            return
        }
        HapticsManager.shared.trigger(.light, isLocked: false)
        let createdAt = Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(Date())
        dismissAndComplete(.done(
            requestId: request.requestId,
            mode: request.mode,
            kind: entry.kind,
            text: cleaned.text,
            itemCount: cleaned.itemCount,
            truncated: cleaned.truncated,
            createdAt: createdAt
        ))
    }

    public func dataScanner(
        _ dataScanner: DataScannerViewController,
        didAdd addedItems: [RecognizedItem],
        allItems: [RecognizedItem]
    ) {
        syncVisibleEntries(allItems)
    }

    public func dataScanner(
        _ dataScanner: DataScannerViewController,
        didUpdate updatedItems: [RecognizedItem],
        allItems: [RecognizedItem]
    ) {
        syncVisibleEntries(allItems)
    }

    public func dataScanner(
        _ dataScanner: DataScannerViewController,
        didRemove removedItems: [RecognizedItem],
        allItems: [RecognizedItem]
    ) {
        syncVisibleEntries(allItems)
    }

    public func dataScanner(
        _ dataScanner: DataScannerViewController,
        becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable
    ) {
        dismissAndComplete(.cancelled(requestId: request.requestId, reason: .unavailable))
    }

    private func syncVisibleEntries(_ allItems: [RecognizedItem]) {
        var next: [UUID: VisibleRecognizedEntry] = [:]
        next.reserveCapacity(allItems.count)
        for item in allItems {
            if let entry = Self.extractEntry(from: item) {
                next[entry.id] = entry
            }
        }
        visibleEntries = next
        updateCaptureAllButtonState()
    }
}

private extension UIFont {
    func withWeight(_ weight: UIFont.Weight) -> UIFont {
        let descriptor = fontDescriptor.addingAttributes([
            .traits: [UIFontDescriptor.TraitKey.weight: weight],
        ])
        return UIFont(descriptor: descriptor, size: pointSize)
    }
}
#endif
#endif
