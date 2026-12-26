#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit
#if canImport(AVFoundation)
@preconcurrency import AVFoundation
#endif

/// Camera QR code scanner for zero-secret PocketAgent server pairing (PA-357).
///
/// Uses `AVFoundation`'s `AVCaptureMetadataOutput` (reusing `NSCameraUsageDescription`,
/// zero paid entitlements) to scan `pocketagent://pair?url=<origin>&name=<label>`
/// QR codes rendered in Desktop `Settings → Approve a device`.
///
/// Validates every scanned QR payload strictly through `QRPairingParser` before
/// handing it back to `ServerOnboardingView` (which runs `GET /health` and requires
/// explicit user confirmation — never auto-connecting or accepting secrets in QR).
public struct QRPairingScannerView: View {
    public let onScanned: (QRPairingPayload) -> Void
    public let onCancel: () -> Void

    @State private var cameraState: CameraReadiness = .checking
    @State private var scanError: String?
    @State private var manualPairURI: String = ""
    @State private var isScannerPaused = false

    private enum CameraReadiness: Equatable {
        case checking
        case ready
        case permissionDenied
        case unavailable
    }

    public init(
        onScanned: @escaping (QRPairingPayload) -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.onScanned = onScanned
        self.onCancel = onCancel
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                switch cameraState {
                case .checking:
                    VStack(spacing: 12) {
                        ProgressView()
                        Text("Preparing camera…")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(PocketTheme.elevated)

                case .ready:
                    cameraScannerBody

                case .permissionDenied:
                    fallbackContainer(
                        icon: "camera.fill",
                        title: "Camera access needed",
                        message: "Allow camera access in iOS Settings to scan the desktop pairing QR code, or paste the pocketagent://pair link below."
                    )

                case .unavailable:
                    fallbackContainer(
                        icon: "qrcode.viewfinder",
                        title: "Camera unavailable",
                        message: "This device has no active camera (for example on Simulator). You can paste a pocketagent://pair URI from Desktop Settings below to test QR pairing."
                    )
                }
            }
            .navigationTitle("Scan Desktop QR")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                        .accessibilityIdentifier("qrScanner.cancelButton")
                }
            }
        }
        .preferredColorScheme(.light)
        .accessibilityIdentifier("qrScanner.view")
        .task {
            await checkCameraAvailability()
        }
    }

    private var cameraScannerBody: some View {
        ZStack {
            #if canImport(AVFoundation)
            QRMetadataCameraRepresentable(
                isPaused: isScannerPaused,
                onRawCode: { raw in
                    handleCandidatePayload(raw)
                }
            )
            .ignoresSafeArea(edges: .bottom)
            #endif

            VStack(spacing: 16) {
                Spacer()

                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(Color.white.opacity(0.92), lineWidth: 2.5)
                    .frame(width: 240, height: 240)
                    .shadow(color: .black.opacity(0.45), radius: 10)
                    .accessibilityHidden(true)

                VStack(spacing: 6) {
                    Text("Point camera at the QR code in PocketAgent Desktop Settings")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                    Text("QR contains only the server URL — zero tokens or cookies.")
                        .font(.caption)
                        .foregroundStyle(Color.white.opacity(0.82))
                        .multilineTextAlignment(.center)
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
                .background(.black.opacity(0.68), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .padding(.horizontal, 20)

                if let scanError {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.yellow)
                        Text(scanError)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.white)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(PocketTheme.danger.opacity(0.92), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .padding(.horizontal, 20)
                    .accessibilityIdentifier("qrScanner.errorBanner")
                }

                Spacer()
            }
        }
    }

    private func fallbackContainer(icon: String, title: String, message: String) -> some View {
        ScrollView {
            VStack(spacing: 18) {
                Image(systemName: icon)
                    .font(.system(size: 40, weight: .semibold))
                    .foregroundStyle(PocketTheme.accent)
                    .padding(.top, 20)

                Text(title)
                    .font(.headline)
                    .foregroundStyle(PocketTheme.text)

                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(PocketTheme.textDim)
                    .multilineTextAlignment(.center)

                VStack(alignment: .leading, spacing: 8) {
                    Text("Pairing URI")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                    TextField("pocketagent://pair?url=https%3A%2F%2F...", text: $manualPairURI)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(PocketTheme.borderStrong, lineWidth: 1)
                        )
                        .accessibilityIdentifier("qrScanner.manualInput")

                    if let scanError {
                        Text(scanError)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.danger)
                            .accessibilityIdentifier("qrScanner.errorBanner")
                    }

                    Button {
                        handleCandidatePayload(manualPairURI)
                    } label: {
                        Text("Validate Pairing Link")
                            .font(.body.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 10)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(PocketTheme.accent)
                    .disabled(manualPairURI.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("qrScanner.manualSubmit")
                }
                .padding(16)
                .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(PocketTheme.border, lineWidth: 1)
                )

                if cameraState == .permissionDenied,
                   let settingsURL = URL(string: UIApplication.openSettingsURLString) {
                    Button("Open iOS Settings") {
                        UIApplication.shared.open(settingsURL)
                    }
                    .buttonStyle(.bordered)
                }
            }
            .frame(maxWidth: 440)
            .padding(20)
            .frame(maxWidth: .infinity)
        }
        .background(PocketTheme.elevated.ignoresSafeArea())
    }

    private func handleCandidatePayload(_ raw: String) {
        switch QRPairingParser.parse(raw) {
        case .success(let payload):
            scanError = nil
            isScannerPaused = true
            HapticsManager.shared.trigger(.success, isLocked: false)
            onScanned(payload)
        case .failure(let error):
            HapticsManager.shared.trigger(.error, isLocked: false)
            scanError = error.localizedDescription
        }
    }

    private func checkCameraAvailability() async {
        #if canImport(AVFoundation)
        #if targetEnvironment(simulator)
        cameraState = .unavailable
        #else
        guard AVCaptureDevice.default(for: .video) != nil else {
            cameraState = .unavailable
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            cameraState = .ready
        case .notDetermined:
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            cameraState = granted ? .ready : .permissionDenied
        case .denied, .restricted:
            cameraState = .permissionDenied
        @unknown default:
            cameraState = .unavailable
        }
        #endif
        #else
        cameraState = .unavailable
        #endif
    }
}

#if canImport(AVFoundation)
private struct QRMetadataCameraRepresentable: UIViewControllerRepresentable {
    let isPaused: Bool
    let onRawCode: @MainActor (String) -> Void

    func makeUIViewController(context: Context) -> QRMetadataCameraViewController {
        QRMetadataCameraViewController(onRawCode: onRawCode)
    }

    func updateUIViewController(_ uiViewController: QRMetadataCameraViewController, context: Context) {
        uiViewController.setPaused(isPaused)
    }
}

@MainActor
private final class QRMetadataCameraViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let onRawCode: @MainActor (String) -> Void
    private let captureSession = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "com.shifamily.pocketagent.qr-scanner")
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var isConfigured = false
    private var isPaused = false
    private var lastRejectedRaw: String?
    private var lastRejectedAt: Date = .distantPast

    init(onRawCode: @escaping @MainActor (String) -> Void) {
        self.onRawCode = onRawCode
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let layer = AVCaptureVideoPreviewLayer(session: captureSession)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        previewLayer = layer

        configureSessionIfNeeded()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        startRunningIfNeeded()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopRunning()
    }

    func setPaused(_ paused: Bool) {
        isPaused = paused
        if paused {
            stopRunning()
        } else {
            startRunningIfNeeded()
        }
    }

    private func configureSessionIfNeeded() {
        guard !isConfigured else { return }
        isConfigured = true
        let session = captureSession
        let delegate: AVCaptureMetadataOutputObjectsDelegate = self
        sessionQueue.async {
            session.beginConfiguration()
            defer { session.commitConfiguration() }

            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device),
                  session.canAddInput(input) else {
                return
            }
            session.addInput(input)

            let output = AVCaptureMetadataOutput()
            guard session.canAddOutput(output) else { return }
            session.addOutput(output)
            output.setMetadataObjectsDelegate(delegate, queue: .main)
            if output.availableMetadataObjectTypes.contains(.qr) {
                output.metadataObjectTypes = [.qr]
            }
        }
    }

    private func startRunningIfNeeded() {
        guard !isPaused else { return }
        let session = captureSession
        sessionQueue.async {
            if !session.isRunning {
                session.startRunning()
            }
        }
    }

    private func stopRunning() {
        let session = captureSession
        sessionQueue.async {
            if session.isRunning {
                session.stopRunning()
            }
        }
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let readable = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              readable.type == .qr,
              let rawValue = readable.stringValue else {
            return
        }
        Task { @MainActor [weak self] in
            guard let self, !self.isPaused else { return }
            let now = Date()
            if self.lastRejectedRaw == rawValue && now.timeIntervalSince(self.lastRejectedAt) < 1.5 {
                return
            }
            self.lastRejectedRaw = rawValue
            self.lastRejectedAt = now
            self.onRawCode(rawValue)
        }
    }
}
#endif
#endif
