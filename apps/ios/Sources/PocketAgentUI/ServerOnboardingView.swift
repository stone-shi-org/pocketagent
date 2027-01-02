#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import WebKit

public enum ServerOnboardingMode: Identifiable, Equatable {
    case initial
    case add(prefillURL: String? = nil, prefillName: String? = nil)
    case pair(QRPairingPayload)
    case edit(ServerProfile)

    public var id: String {
        switch self {
        case .initial:
            return "initial"
        case .add(let url, let name):
            return "add-\(url ?? "")-\(name ?? "")"
        case .pair(let payload):
            return "pair-\(payload.normalizedURLString)-\(payload.name ?? "")"
        case .edit(let profile):
            return "edit-\(profile.id.uuidString)"
        }
    }

    var isInitial: Bool {
        if case .initial = self { return true }
        return false
    }

    var isEditing: Bool {
        if case .edit = self { return true }
        return false
    }
}

private enum ProbeState: Equatable {
    case idle
    case probing
    case succeeded(HealthProbeSuccess)
    case failed(HealthProbeFailure)
}

/// First-run onboarding view and add/edit server form with live `GET /health` probe.
public struct ServerOnboardingView: View {
    public let mode: ServerOnboardingMode
    @ObservedObject public var store: ServerStore
    public var onComplete: ((ServerProfile) -> Void)?
    public var onCancel: (() -> Void)?

    @State private var urlInput: String
    @State private var nameInput: String
    @State private var selectedColorTag: HostColorTag?
    @State private var validationError: String?
    @State private var probeState: ProbeState = .idle
    @State private var probeTask: Task<Void, Never>?
    @State private var suppressNextURLChangeReset = false
    @State private var lastAutoFilledBonjourName: String?
    @State private var showingQRScanner = false
    @State private var pairingMachine = DeviceAuthPairingStateMachine()
    @State private var pairingTask: Task<Void, Never>?
    @State private var countdownTick: Date = Date()
    @State private var pendingPairingTarget: PendingQRPairingTarget?
    @State private var draftProfileID: UUID
    @State private var importedCertificate: MTLSClientIdentityMetadata?
    @State private var didImportCertDuringDraft = false
    @State private var didCommitServer = false
    @State private var showingPKCS12Picker = false
    @State private var pendingPKCS12Data: Data?
    @State private var pendingPKCS12FileName: String = ""
    @State private var showingPassphrasePrompt = false
    @State private var pkcs12Passphrase: String = ""
    @State private var mtlsErrorMessage: String?
    @StateObject private var bonjourBrowser = BonjourBrowser()

    private let probeClient = HealthProbeClient()
    private let deviceAuthClient = DeviceAuthClient()

    public init(
        mode: ServerOnboardingMode,
        store: ServerStore,
        onComplete: ((ServerProfile) -> Void)? = nil,
        onCancel: (() -> Void)? = nil
    ) {
        self.mode = mode
        self.store = store
        self.onComplete = onComplete
        self.onCancel = onCancel

        switch mode {
        case .initial:
            _urlInput = State(initialValue: "")
            _nameInput = State(initialValue: "")
            _selectedColorTag = State(initialValue: nil)
            _draftProfileID = State(initialValue: UUID())
            _importedCertificate = State(initialValue: nil)
        case .add(let prefillURL, let prefillName):
            _urlInput = State(initialValue: prefillURL ?? "")
            _nameInput = State(initialValue: prefillName ?? "")
            _selectedColorTag = State(initialValue: nil)
            _draftProfileID = State(initialValue: UUID())
            _importedCertificate = State(initialValue: nil)
        case .pair(let payload):
            _urlInput = State(initialValue: payload.normalizedURLString)
            _nameInput = State(initialValue: payload.name ?? "")
            _selectedColorTag = State(initialValue: nil)
            _draftProfileID = State(initialValue: UUID())
            _importedCertificate = State(initialValue: nil)
        case .edit(let profile):
            _urlInput = State(initialValue: profile.urlString)
            _nameInput = State(initialValue: profile.name)
            _selectedColorTag = State(initialValue: profile.colorTag)
            _draftProfileID = State(initialValue: profile.id)
            _importedCertificate = State(initialValue: ClientIdentityStore.shared.metadata(forProfileID: profile.id))
        }
    }

    private var liveOrigin: Origin? {
        guard let normalized = liveNormalizedURL else { return nil }
        return Origin(urlString: normalized)
    }

    private var isLiveHTTPS: Bool {
        liveOrigin?.scheme == "https"
    }

    private var liveNormalizedURL: String? {
        try? ServerURLNormalizer.normalize(urlInput)
    }

    private var liveTransportNotice: TransportNotice? {
        guard let normalized = liveNormalizedURL else { return nil }
        return TransportNotice.forURLString(normalized)
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 22) {
                    if mode.isInitial {
                        headerView
                    }

                    if !mode.isEditing {
                        qrPairingHeroSection
                    }

                    qrPairingFlowCard

                    VStack(alignment: .leading, spacing: 16) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("Server URL")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.text)

                            TextField("https://hub.example.com", text: $urlInput)
                                .keyboardType(.URL)
                                .textContentType(.URL)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .submitLabel(.next)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 11)
                                .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .stroke(validationError != nil ? PocketTheme.danger : PocketTheme.borderStrong, lineWidth: 1)
                                )
                                .accessibilityIdentifier("onboarding.urlField")
                                .onChange(of: urlInput) { oldValue, newValue in
                                    guard oldValue != newValue else { return }
                                    validationError = nil
                                    if suppressNextURLChangeReset {
                                        suppressNextURLChangeReset = false
                                        return
                                    }
                                    if probeState != .idle {
                                        probeTask?.cancel()
                                        probeState = .idle
                                    }
                                    // If a draft cert was imported for a different origin, revoke it
                                    // immediately so an identity never binds to the wrong host/port.
                                    if didImportCertDuringDraft,
                                       let existing = importedCertificate,
                                       existing.origin != liveOrigin {
                                        ClientIdentityStore.shared.removeIdentity(forProfileID: draftProfileID)
                                        importedCertificate = nil
                                        didImportCertDuringDraft = false
                                    }
                                }

                            Text("Include https:// or http://. Default ports are 8787 (standalone) and 8788 (Hub).")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                        }

                        VStack(alignment: .leading, spacing: 6) {
                            Text("Display Name (optional)")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.text)

                            TextField("Home Hub", text: $nameInput)
                                .textInputAutocapitalization(.words)
                                .submitLabel(.go)
                                .onSubmit { saveServer() }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 11)
                                .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .stroke(PocketTheme.borderStrong, lineWidth: 1)
                                )
                                .accessibilityIdentifier("onboarding.nameField")
                        }

                        HostColorTagPicker(selection: $selectedColorTag)

                        if let validationError {
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.circle.fill")
                                    .foregroundStyle(PocketTheme.danger)
                                    .font(.footnote)
                                    .padding(.top, 1)
                                Text(validationError)
                                    .font(.footnote)
                                    .foregroundStyle(PocketTheme.danger)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .accessibilityIdentifier("onboarding.validationError")
                        }

                        if let notice = liveTransportNotice {
                            transportNoticeCard(notice)
                        }

                        mtlsCertificateCard

                        probeResultView

                        VStack(spacing: 10) {
                            Button(action: runProbe) {
                                HStack(spacing: 8) {
                                    if case .probing = probeState {
                                        ProgressView()
                                            .controlSize(.small)
                                    } else {
                                        Image(systemName: "antenna.radiowaves.left.and.right")
                                    }
                                    Text(probeState == .probing ? "Checking /health…" : "Test Connection")
                                        .font(.body.weight(.medium))
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 11)
                            }
                            .buttonStyle(.bordered)
                            .tint(PocketTheme.text)
                            .disabled(urlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || probeState == .probing)
                            .accessibilityIdentifier("onboarding.testButton")

                            Button(action: saveServer) {
                                Text(mode.isEditing ? "Save Changes" : "Connect")
                                    .font(.body.weight(.semibold))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 12)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(PocketTheme.accent)
                            .disabled(urlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            .accessibilityIdentifier("onboarding.saveButton")
                        }
                    }
                    .padding(20)
                    .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .stroke(PocketTheme.border, lineWidth: 1)
                    )

                    if !mode.isEditing {
                        nearbyBonjourSection
                    }

                    if mode.isInitial && !store.profiles.isEmpty {
                        savedProfilesPicker
                    }

                    if mode.isInitial {
                        Text("You can save multiple servers and switch any time. Session cookies stay on this device.")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 12)
                    }
                }
                .frame(maxWidth: 480)
                .padding(.horizontal, 20)
                .padding(.top, mode.isInitial ? 36 : 20)
                .padding(.bottom, 32)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(PocketTheme.elevated.ignoresSafeArea())
            .navigationTitle(navigationTitle)
            .navigationBarTitleDisplayMode(mode.isInitial ? .inline : .inline)
            .toolbar {
                if !mode.isInitial, let onCancel {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") {
                            cleanupUnsavedDraftIdentity()
                            onCancel()
                        }
                        .accessibilityIdentifier("onboarding.cancelButton")
                    }
                }
            }
        }
        .onAppear {
            if !mode.isEditing {
                bonjourBrowser.start()
            }
            if case .edit(let existing) = mode {
                importedCertificate = ClientIdentityStore.shared.metadata(forProfileID: existing.id)
            }
            if case .pair(let payload) = mode, pairingMachine.state == .idle {
                beginQRPairing(with: payload)
            }
        }
        .onDisappear {
            bonjourBrowser.stop()
            probeTask?.cancel()
            cancelQRPairingFlow()
            clearPendingPKCS12State()
            cleanupUnsavedDraftIdentity()
        }
        .sheet(isPresented: $showingQRScanner) {
            QRPairingScannerView(
                onScanned: { payload in
                    showingQRScanner = false
                    beginQRPairing(with: payload)
                },
                onCancel: {
                    showingQRScanner = false
                }
            )
        }
        .sheet(isPresented: $showingPKCS12Picker) {
            PKCS12DocumentPicker(
                onPicked: { data, fileName in
                    showingPKCS12Picker = false
                    mtlsErrorMessage = nil
                    pendingPKCS12Data = data
                    pendingPKCS12FileName = fileName
                    pkcs12Passphrase = ""
                    showingPassphrasePrompt = true
                },
                onError: { message in
                    showingPKCS12Picker = false
                    mtlsErrorMessage = message
                },
                onCancel: {
                    showingPKCS12Picker = false
                }
            )
        }
        .sheet(isPresented: $showingPassphrasePrompt, onDismiss: {
            clearPendingPKCS12State()
        }) {
            mtlsPassphraseSheet
        }
        .interactiveDismissDisabled(mode.isInitial)
    }

    private var navigationTitle: String {
        switch mode {
        case .initial:
            return ""
        case .add:
            return "Add Server"
        case .pair:
            return "Pair with Desktop"
        case .edit:
            return "Edit Server"
        }
    }

    private var headerView: some View {
        VStack(spacing: 12) {
            PocketAgentBrandMark(size: 64)
            Text("PocketAgent")
                .font(.largeTitle.weight(.bold))
                .foregroundStyle(PocketTheme.text)
                .accessibilityIdentifier("onboarding.title")
            Text("Connect to your PocketAgent Hub or standalone server.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
        }
    }

    // MARK: - Zero-Secret QR Pairing + PA-224 Device Auth (PA-357)

    private var qrPairingHeroSection: some View {
        Button {
            HapticsManager.shared.trigger(.light, isLocked: false)
            showingQRScanner = true
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "qrcode.viewfinder")
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(PocketTheme.accent)
                    .frame(width: 40, height: 40)
                    .background(PocketTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))

                VStack(alignment: .leading, spacing: 2) {
                    Text("Scan QR from Desktop")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                    Text("Zero secrets in QR · completes with one-time desktop approval code")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                        .multilineTextAlignment(.leading)
                }

                Spacer(minLength: 4)

                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
            }
            .padding(14)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(PocketTheme.accent.opacity(0.32), lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("onboarding.scanQRButton")
    }

    @ViewBuilder
    private var qrPairingFlowCard: some View {
        switch pairingMachine.state {
        case .idle:
            EmptyView()

        case .probing(let payload):
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    ProgressView()
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Verifying scanned server…")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                        Text(payload.normalizedURLString)
                            .font(.caption.monospaced())
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    Spacer()
                }
                Button("Cancel") {
                    cancelQRPairingFlow()
                }
                .font(.caption.weight(.semibold))
            }
            .padding(16)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(PocketTheme.border, lineWidth: 1)
            )
            .accessibilityIdentifier("onboarding.qrProbingCard")

        case .awaitingConfirmation(let payload, let probe):
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.shield.fill")
                        .foregroundStyle(PocketTheme.ok)
                    Text("Confirm Scanned Server")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                    Text("v\(probe.version)")
                        .font(.caption2.monospaced().weight(.semibold))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(PocketTheme.ok.opacity(0.14), in: Capsule())
                        .foregroundStyle(PocketTheme.ok)
                }

                VStack(alignment: .leading, spacing: 4) {
                    if let name = payload.name, !name.isEmpty {
                        Text(name)
                            .font(.body.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                    }
                    Text(payload.normalizedURLString)
                        .font(.caption.monospaced())
                        .foregroundStyle(PocketTheme.textDim)
                    Text("\(probe.kind.displayName) · protocol v\(probe.protocolRange.min)–\(probe.protocolRange.max)")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }

                if let notice = probe.transportNotice {
                    transportNoticeCard(notice)
                }

                Text("Verify this matches your desktop PocketAgent URL. Confirming requests a one-time approval code; the server is saved once approved.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)

                HStack(spacing: 10) {
                    Button {
                        confirmQRServerAndStartDeviceAuth(payload: payload, probe: probe)
                    } label: {
                        Text("Confirm & Get Code")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(PocketTheme.accent)
                    .accessibilityIdentifier("onboarding.qrConfirmButton")

                    Button("Cancel") {
                        cancelQRPairingFlow()
                    }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("onboarding.qrCancelButton")
                }
            }
            .padding(16)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(PocketTheme.ok.opacity(0.4), lineWidth: 1)
            )
            .accessibilityIdentifier("onboarding.qrConfirmCard")

        case .probeFailed(let payload, let failure):
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(PocketTheme.danger)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(failure.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.danger)
                        Text(payload.normalizedURLString)
                            .font(.caption.monospaced())
                            .foregroundStyle(PocketTheme.textDim)
                        Text(failure.message)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.text)
                    }
                }
                if let guidance = failure.guidance, !guidance.isEmpty {
                    Text(guidance)
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
                HStack(spacing: 10) {
                    Button("Retry Probe") {
                        beginQRPairing(with: payload)
                    }
                    .buttonStyle(.bordered)
                    Button("Dismiss") {
                        cancelQRPairingFlow()
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(PocketTheme.textDim)
                }
            }
            .padding(16)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(PocketTheme.danger.opacity(0.35), lineWidth: 1)
            )
            .accessibilityIdentifier("onboarding.qrProbeFailedCard")

        case .startingAuth(let payload):
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    ProgressView()
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Requesting verification code…")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                        Text(payload.normalizedURLString)
                            .font(.caption.monospaced())
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(PocketTheme.border, lineWidth: 1)
            )

        case .waitingForApproval(let payload, let userCode, _, let expiresAtMs, _):
            let remainingSec = max(0, Int((expiresAtMs - Int64(countdownTick.timeIntervalSince1970 * 1000)) / 1000))
            let mins = remainingSec / 60
            let secs = remainingSec % 60
            VStack(spacing: 14) {
                HStack {
                    Label("Approve on Desktop", systemImage: "laptopcomputer.and.iphone")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                    Text(String(format: "%d:%02d", mins, secs))
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                        .foregroundStyle(PocketTheme.accent)
                }

                Text(userCode)
                    .font(.system(size: 32, weight: .bold, design: .monospaced))
                    .tracking(4)
                    .foregroundStyle(PocketTheme.text)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity)
                    .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .textSelection(.enabled)
                    .accessibilityIdentifier("onboarding.deviceAuthCode")

                Text("Enter this code on your signed-in desktop browser under Settings → Approve a device. Waiting for approval on \(payload.origin.host)…")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .multilineTextAlignment(.center)

                HStack(spacing: 10) {
                    ProgressView()
                        .controlSize(.small)
                    Text("Waiting for desktop approval…")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PocketTheme.textDim)
                    Spacer()
                }

                HStack(spacing: 10) {
                    Button("Sign in manually") {
                        commitPendingPairingManually()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityIdentifier("onboarding.deviceAuthManualSignInButton")

                    Button("Cancel") {
                        cancelQRPairingFlow()
                    }
                    .buttonStyle(.plain)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                    .accessibilityIdentifier("onboarding.deviceAuthCancelButton")

                    Spacer()
                }
            }
            .padding(16)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(PocketTheme.accent.opacity(0.4), lineWidth: 1)
            )
            .accessibilityIdentifier("onboarding.deviceAuthWaitingCard")

        case .approved:
            HStack(spacing: 10) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.title3)
                    .foregroundStyle(PocketTheme.ok)
                Text("Device approved! Signing in…")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                Spacer()
            }
            .padding(16)
            .background(PocketTheme.ok.opacity(0.1), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .accessibilityIdentifier("onboarding.deviceAuthApprovedCard")

        case .denied(let payload):
            VStack(alignment: .leading, spacing: 10) {
                Label("Sign-in request was denied on desktop", systemImage: "xmark.shield.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.danger)
                Text("No session was granted for \(payload.normalizedURLString).")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                HStack(spacing: 10) {
                    Button("Request New Code") {
                        retryDeviceAuthFromTerminalState()
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(PocketTheme.accent)
                    Button("Sign in manually") {
                        commitPendingPairingManually()
                    }
                    .buttonStyle(.bordered)
                    Button("Cancel") {
                        cancelQRPairingFlow()
                    }
                    .buttonStyle(.plain)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                }
            }
            .padding(16)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(PocketTheme.danger.opacity(0.35), lineWidth: 1)
            )
            .accessibilityIdentifier("onboarding.deviceAuthDeniedCard")

        case .expired(let payload):
            VStack(alignment: .leading, spacing: 10) {
                Label("Verification code expired", systemImage: "clock.badge.exclamationmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.warn)
                Text("Codes expire after 5 minutes and never auto-approve. Request a new code for \(payload.normalizedURLString).")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                HStack(spacing: 10) {
                    Button("Get New Code") {
                        retryDeviceAuthFromTerminalState()
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(PocketTheme.accent)
                    Button("Sign in manually") {
                        commitPendingPairingManually()
                    }
                    .buttonStyle(.bordered)
                    Button("Cancel") {
                        cancelQRPairingFlow()
                    }
                    .buttonStyle(.plain)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                }
            }
            .padding(16)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(PocketTheme.warn.opacity(0.35), lineWidth: 1)
            )
            .accessibilityIdentifier("onboarding.deviceAuthExpiredCard")

        case .failed(_, let message, let canRetry):
            VStack(alignment: .leading, spacing: 10) {
                Label("Device sign-in could not complete", systemImage: "exclamationmark.triangle.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.danger)
                Text(message)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.text)
                HStack(spacing: 10) {
                    if canRetry {
                        Button("Try Again") {
                            retryDeviceAuthFromTerminalState()
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(PocketTheme.accent)
                    }
                    if pendingPairingTarget != nil {
                        Button("Open Server Anyway") {
                            commitPendingPairingManually()
                        }
                        .buttonStyle(.bordered)
                    }
                    Button("Dismiss") {
                        cancelQRPairingFlow()
                    }
                    .buttonStyle(.plain)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                }
            }
            .padding(16)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(PocketTheme.danger.opacity(0.35), lineWidth: 1)
            )
            .accessibilityIdentifier("onboarding.deviceAuthFailedCard")
        }
    }

    private func beginQRPairing(with payload: QRPairingPayload) {
        pairingTask?.cancel()
        probeTask?.cancel()
        validationError = nil

        if urlInput != payload.normalizedURLString {
            suppressNextURLChangeReset = true
            urlInput = payload.normalizedURLString
        }
        if let label = payload.name, !label.isEmpty {
            nameInput = label
        }

        pairingMachine.receiveScannedPayload(payload)
        probeState = .probing

        pairingTask = Task {
            let result = await probeClient.probe(rawURLString: payload.normalizedURLString)
            guard !Task.isCancelled else { return }
            switch result {
            case .success(let info):
                probeState = .succeeded(info)
                pairingMachine.receiveProbeSuccess(info)
            case .failure(let failure):
                probeState = .failed(failure)
                pairingMachine.receiveProbeFailure(failure)
            }
        }
    }

    private func confirmQRServerAndStartDeviceAuth(
        payload: QRPairingPayload,
        probe: HealthProbeSuccess
    ) {
        validationError = nil
        // Keep the confirmed target strictly in local view state until PA-224
        // approval & cookie injection succeed. Mutating `ServerStore` here would
        // swap out initial onboarding on fresh installs (cancelling this task)
        // and leave half-saved profiles on cancel, denial, or expiry.
        let target = PendingQRPairingTarget(
            payload: payload,
            probe: probe,
            displayName: nameInput
        )
        guard pairingMachine.confirmAndStartAuth(explicitUserConfirmation: true) != nil else {
            return
        }
        pendingPairingTarget = target
        startDeviceAuthPollingLoop(for: target)
    }

    private func retryDeviceAuthFromTerminalState() {
        guard let target = pendingPairingTarget,
              pairingMachine.confirmAndStartAuth(explicitUserConfirmation: true) != nil else {
            return
        }
        startDeviceAuthPollingLoop(for: target)
    }

    private func commitPendingPairingManually() {
        guard let target = pendingPairingTarget else {
            cancelQRPairingFlow()
            return
        }
        validationError = nil
        do {
            let saved = try QRPairingProfileCommitter.commit(target: target, into: store)
            cancelQRPairingFlow()
            onComplete?(saved)
        } catch {
            validationError = error.localizedDescription
        }
    }

    private func startDeviceAuthPollingLoop(for target: PendingQRPairingTarget) {
        pairingTask?.cancel()
        let baseURLString = target.payload.normalizedURLString
        let userAgent = "PocketAgent-iOS/\(AppMetadata.shortVersion) (\(UIDevice.current.model); iOS \(UIDevice.current.systemVersion))"

        pairingTask = Task {
            do {
                let started = try await deviceAuthClient.start(
                    baseURLString: baseURLString,
                    userAgent: userAgent
                )
                guard !Task.isCancelled else { return }
                let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                pairingMachine.receiveStartSuccess(started, nowMs: nowMs)
            } catch {
                guard !Task.isCancelled else { return }
                pairingMachine.receiveStartFailure(error)
                return
            }

            while !Task.isCancelled {
                countdownTick = Date()
                let nowMs = Int64(countdownTick.timeIntervalSince1970 * 1000)
                pairingMachine.checkLocalExpiry(nowMs: nowMs)

                guard case .waitingForApproval(
                    _,
                    _,
                    let deviceSecret,
                    _,
                    let pollIntervalMs
                ) = pairingMachine.state else {
                    break
                }

                let sleepNs = UInt64(max(500, pollIntervalMs)) * 1_000_000
                try? await Task.sleep(nanoseconds: sleepNs)
                guard !Task.isCancelled else { break }

                do {
                    let outcome = try await deviceAuthClient.poll(
                        baseURLString: baseURLString,
                        deviceSecret: deviceSecret,
                        userAgent: userAgent
                    )
                    guard !Task.isCancelled else { break }
                    let pollNowMs = Int64(Date().timeIntervalSince1970 * 1000)
                    countdownTick = Date()
                    pairingMachine.receivePollOutcome(outcome, nowMs: pollNowMs)

                    if case .approved(_, let cookies, _) = pairingMachine.state {
                        // 1. Inject HttpOnly session cookies into WKWebsiteDataStore BEFORE
                        //    saving/selecting the profile so the first web load or reload
                        //    immediately carries the authenticated session cookie.
                        await injectCookiesIntoWebKitStore(cookies)
                        guard !Task.isCancelled else { return }

                        // 2. Commit and select the profile only after approval & cookie injection.
                        let saved: ServerProfile
                        do {
                            saved = try QRPairingProfileCommitter.commit(target: target, into: store)
                        } catch {
                            validationError = error.localizedDescription
                            pairingMachine.reset()
                            pendingPairingTarget = nil
                            return
                        }

                        // 3. Sync cookie into SharedSessionKeychain in an independent task so
                        //    dismissing onboarding cannot cancel it, then trigger web reload/close.
                        pendingPairingTarget = nil
                        Task { @MainActor in
                            await SharedContainerCoordinator.shared.syncSessionCookie(for: saved)
                        }
                        HapticsManager.shared.trigger(.success, isLocked: false)
                        onComplete?(saved)
                        return
                    }
                    if case .denied = pairingMachine.state {
                        HapticsManager.shared.trigger(.error, isLocked: false)
                        return
                    }
                    if case .expired = pairingMachine.state {
                        HapticsManager.shared.trigger(.warning, isLocked: false)
                        return
                    }
                    if case .failed = pairingMachine.state {
                        HapticsManager.shared.trigger(.error, isLocked: false)
                        return
                    }
                } catch {
                    guard !Task.isCancelled else { break }
                    pairingMachine.receivePollFailure(error)
                }
            }
        }
    }

    private func injectCookiesIntoWebKitStore(_ sessionCookies: [DeviceAuthSessionCookie]) async {
        let cookieStore = WKWebsiteDataStore.default().httpCookieStore
        for entry in sessionCookies {
            if let httpCookie = entry.makeHTTPCookie() {
                await cookieStore.setCookie(httpCookie)
            }
        }
    }

    private func cancelQRPairingFlow() {
        pairingTask?.cancel()
        pairingTask = nil
        pairingMachine.reset()
        pendingPairingTarget = nil
    }

    @ViewBuilder
    private var probeResultView: some View {
        switch probeState {
        case .idle, .probing:
            EmptyView()
        case .succeeded(let result):
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(PocketTheme.ok)
                    Text(result.kind.displayName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                    Text("v\(result.version)")
                        .font(.caption.monospaced().weight(.medium))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(PocketTheme.ok.opacity(0.14), in: Capsule())
                        .foregroundStyle(PocketTheme.ok)
                }
                Text("Reachable · protocol v\(result.protocolRange.min)–\(result.protocolRange.max) · \(result.normalizedURLString)")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(PocketTheme.ok.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(PocketTheme.ok.opacity(0.3), lineWidth: 1)
            )
            .accessibilityIdentifier("onboarding.probeSuccess")

        case .failed(let failure):
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(PocketTheme.danger)
                        .padding(.top, 1)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(failure.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.danger)
                        Text(failure.message)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.text)
                    }
                }
                if let guidance = failure.guidance, !guidance.isEmpty {
                    Text(guidance)
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                        .padding(.leading, 24)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(PocketTheme.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(PocketTheme.danger.opacity(0.3), lineWidth: 1)
            )
            .accessibilityIdentifier("onboarding.probeFailure")
        }
    }

    private func transportNoticeCard(_ notice: TransportNotice) -> some View {
        let tint = notice.severity == .warning ? PocketTheme.danger : PocketTheme.warn
        let icon = notice.severity == .warning ? "exclamationmark.shield.fill" : "info.circle.fill"
        return HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon)
                .foregroundStyle(tint)
                .font(.footnote)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 2) {
                Text(notice.title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                Text(notice.message)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityIdentifier("onboarding.transportNotice")
    }

    private var nearbyBonjourSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text("Nearby on this network")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                if bonjourBrowser.state == .browsing {
                    ProgressView()
                        .controlSize(.mini)
                }
                Spacer()
            }
            .padding(.horizontal, 4)

            if !bonjourBrowser.servers.isEmpty {
                VStack(spacing: 0) {
                    ForEach(bonjourBrowser.servers) { server in
                        Button {
                            selectDiscoveredServer(server)
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: server.role == .hub ? "network" : "desktopcomputer")
                                    .font(.subheadline)
                                    .foregroundStyle(PocketTheme.accent)
                                    .frame(width: 22)

                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(server.displayName)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(PocketTheme.text)
                                            .lineLimit(1)
                                        if server.role != .unknown {
                                            Text(server.role == .hub ? "Hub" : "Server")
                                                .font(.caption2.weight(.semibold))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(PocketTheme.elevated, in: Capsule())
                                                .foregroundStyle(PocketTheme.textDim)
                                        }
                                        if let version = server.version {
                                            Text("v\(version)")
                                                .font(.caption2.monospaced())
                                                .foregroundStyle(PocketTheme.textDim)
                                        }
                                    }
                                    Text(server.urlString)
                                        .font(.caption.monospaced())
                                        .foregroundStyle(PocketTheme.textDim)
                                        .lineLimit(1)
                                }
                                Spacer()
                                Image(systemName: "arrow.up.left")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                            .padding(12)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("onboarding.bonjourRow.\(server.serviceName)")

                        if server.id != bonjourBrowser.servers.last?.id {
                            Divider().padding(.leading, 44)
                        }
                    }
                }
                .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(PocketTheme.border, lineWidth: 1)
                )
            } else {
                HStack(spacing: 8) {
                    Image(systemName: bonjourBrowser.state == .permissionDenied ? "hand.raised" : "bonjour")
                        .font(.footnote)
                        .foregroundStyle(PocketTheme.textDim)
                    Text(
                        bonjourBrowser.state == .permissionDenied
                            ? "Local Network access is disabled in iOS Settings."
                            : "Searching for PocketAgent servers advertising _pocketagent._tcp…"
                    )
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(12)
                .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(PocketTheme.border, lineWidth: 1)
                )
            }
        }
        .accessibilityIdentifier("onboarding.bonjourSection")
    }

    private func selectDiscoveredServer(_ server: BonjourDiscoveredServer) {
        // Pre-fill URL and probe `/health` without ever auto-connecting or saving;
        // the user still confirms explicitly via Connect.
        if urlInput != server.urlString {
            suppressNextURLChangeReset = true
            urlInput = server.urlString
        }
        let trimmedName = nameInput.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedName.isEmpty || trimmedName == lastAutoFilledBonjourName {
            nameInput = server.displayName
            lastAutoFilledBonjourName = server.displayName
        }
        runProbe()
    }

    private var savedProfilesPicker: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Saved Servers")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(PocketTheme.textDim)
                .padding(.horizontal, 4)
            VStack(spacing: 0) {
                ForEach(store.profiles) { profile in
                    Button {
                        store.select(id: profile.id)
                        onComplete?(profile)
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(profile.name)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PocketTheme.text)
                                Text(profile.urlString)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .padding(12)
                    }
                    if profile.id != store.profiles.last?.id {
                        Divider().padding(.leading, 12)
                    }
                }
            }
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(PocketTheme.border, lineWidth: 1)
            )
        }
    }

    private func runProbe() {
        validationError = nil
        let normalized: String
        do {
            normalized = try ServerURLNormalizer.normalize(urlInput)
        } catch {
            validationError = error.localizedDescription
            probeState = .idle
            return
        }

        // Do not mutate `urlInput` here: doing so fires `.onChange(of: urlInput)`
        // on the next SwiftUI tick and would cancel the in-flight probe when the
        // user entered a trailing slash or mixed case. Normalization is applied on save.
        probeTask?.cancel()
        probeState = .probing
        probeTask = Task {
            let result = await probeClient.probe(rawURLString: normalized)
            guard !Task.isCancelled else { return }
            switch result {
            case .success(let info):
                probeState = .succeeded(info)
            case .failure(let failure):
                probeState = .failed(failure)
            }
        }
    }

    private func saveServer() {
        validationError = nil
        let probedKind: ServerKind
        let probedVersion: String?
        if case .succeeded(let info) = probeState {
            probedKind = info.kind
            probedVersion = info.version
        } else {
            probedKind = .unknown
            probedVersion = nil
        }

        do {
            let saved: ServerProfile
            switch mode {
            case .initial, .add, .pair:
                saved = try store.add(
                    id: draftProfileID,
                    name: nameInput,
                    urlString: urlInput,
                    kind: probedKind,
                    lastVersion: probedVersion,
                    colorTag: selectedColorTag,
                    select: true
                )
            case .edit(let existing):
                let wasActive = existing.id == store.activeProfileID
                let normalizedURL = (try? ServerURLNormalizer.normalize(urlInput)) ?? urlInput
                let sameOrigin = existing.origin != nil && existing.origin == Origin(urlString: normalizedURL)
                let resolvedEditKind: ServerKind
                if probedKind != .unknown {
                    resolvedEditKind = probedKind
                } else if sameOrigin {
                    resolvedEditKind = existing.kind
                } else {
                    resolvedEditKind = .unknown
                }
                saved = try store.update(
                    id: existing.id,
                    name: nameInput,
                    urlString: urlInput,
                    kind: resolvedEditKind,
                    lastVersion: probedVersion ?? existing.lastVersion,
                    colorTag: .some(selectedColorTag)
                )
                if ServerLifecycleCleanupPolicy.classifyEdit(previous: existing, updated: saved) == .originChanged {
                    // Real origin change (`scheme`, `host`, or `port` changed): revokes stale
                    // mTLS cert (preserving a replacement cert already imported for `saved.origin`),
                    // old cookies, push registration, and read-only caches while DETACHING (never
                    // silently deleting) unsent captures, meeting recordings, and study updates.
                    ServerProfileLifecycleCleanup.shared.handleServerOriginChanged(
                        previous: existing,
                        updated: saved,
                        remainingProfiles: store.profiles,
                        wasActive: wasActive
                    )
                } else if existing.urlString != saved.urlString {
                    NativeNotesTreePreferences.shared.wipeServer(serverID: existing.id)
                    UserDefaultsLastUsedHostStore.shared.clearHostID(forServerID: existing.id)
                }
                // Same-origin edits (display name, kind, or path-only URL edits) revoke
                // and discard NOTHING per `ServerLifecycleCleanupPolicy`.
            }
            SharedContainerCoordinator.shared.syncServers(
                profiles: store.profiles,
                activeProfileID: store.activeProfileID
            )
            didCommitServer = true
            onComplete?(saved)
        } catch {
            validationError = error.localizedDescription
        }
    }

    // MARK: - Optional mTLS Client Certificate UI (PA-365)

    private var mtlsCertificateCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: importedCertificate != nil ? "lock.shield.fill" : "lock.shield")
                    .foregroundStyle(importedCertificate != nil ? PocketTheme.ok : PocketTheme.textDim)
                Text("Client Certificate (mTLS · Optional)")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                Spacer()
            }

            if let cert = importedCertificate {
                let originMismatch = liveOrigin != nil && cert.origin != liveOrigin
                VStack(alignment: .leading, spacing: 4) {
                    Text(cert.commonName)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(1)
                    Text("SHA-256: \(cert.sha256FingerprintPrefix)… · Bound to \(cert.originSerialized)")
                        .font(.caption2.monospaced())
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(2)
                    Text("Stored in device-only Keychain. Never exported or synced to iCloud.")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                    if originMismatch {
                        Text("URL origin changed — saving will revoke this certificate until re-imported for the new origin.")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(PocketTheme.warn)
                    }
                }

                HStack(spacing: 10) {
                    Button {
                        mtlsErrorMessage = nil
                        showingPKCS12Picker = true
                    } label: {
                        Label("Replace .p12", systemImage: "arrow.triangle.2.circlepath")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .disabled(!isLiveHTTPS)
                    .accessibilityIdentifier("onboarding.mtlsImportButton")

                    Button(role: .destructive) {
                        ClientIdentityStore.shared.removeIdentity(forProfileID: draftProfileID)
                        importedCertificate = nil
                        didImportCertDuringDraft = false
                        mtlsErrorMessage = nil
                    } label: {
                        Label("Remove", systemImage: "trash")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("onboarding.mtlsRemoveButton")
                }
            } else {
                Text("For Cloudflare Zero Trust, Nginx mTLS, or private PKI. Import a .p12 or .pfx identity from Files; stored strictly in this device's Keychain.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .fixedSize(horizontal: false, vertical: true)

                Button {
                    mtlsErrorMessage = nil
                    showingPKCS12Picker = true
                } label: {
                    Label("Import .p12 / .pfx from Files…", systemImage: "doc.badge.plus")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .disabled(!isLiveHTTPS)
                .accessibilityIdentifier("onboarding.mtlsImportButton")

                if !isLiveHTTPS && !urlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text("Enter an https:// server URL to attach a client certificate.")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                }
            }

            if let mtlsErrorMessage {
                Text(mtlsErrorMessage)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.danger)
                    .accessibilityIdentifier("onboarding.mtlsError")
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
        .accessibilityIdentifier("onboarding.mtlsSection")
    }

    private var mtlsPassphraseSheet: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: "key.fill")
                            .foregroundStyle(PocketTheme.accent)
                        Text(pendingPKCS12FileName.isEmpty ? "Certificate (.p12)" : pendingPKCS12FileName)
                            .font(.subheadline.weight(.medium))
                            .lineLimit(1)
                    }

                    SecureField("Certificate passphrase (optional)", text: $pkcs12Passphrase)
                        .textContentType(.password)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .submitLabel(.done)
                        .onSubmit { commitPKCS12Import() }
                        .accessibilityIdentifier("onboarding.mtlsPassphraseField")
                } header: {
                    Text("Unlock PKCS#12 Identity")
                } footer: {
                    Text("The passphrase is used only to unlock the archive in memory and is cleared immediately after import. The private key stays strictly in this device's Keychain (never synced to iCloud).")
                }

                if let mtlsErrorMessage {
                    Section {
                        Text(mtlsErrorMessage)
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.danger)
                    }
                }
            }
            .navigationTitle("Import Certificate")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        clearPendingPKCS12State()
                        showingPassphrasePrompt = false
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Import") {
                        commitPKCS12Import()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("onboarding.mtlsPassphraseConfirmButton")
                }
            }
        }
        .presentationDetents([.medium])
        .preferredColorScheme(.light)
    }

    private func commitPKCS12Import() {
        guard let origin = liveOrigin, origin.scheme == "https" else {
            mtlsErrorMessage = MTLSImportError.httpsRequired.errorDescription
            return
        }
        guard let data = pendingPKCS12Data else {
            mtlsErrorMessage = MTLSImportError.emptyData.errorDescription
            return
        }
        var passphraseBytes = Array(pkcs12Passphrase.utf8)
        pkcs12Passphrase = ""
        defer { MTLSPassphraseZeroizer.zeroize(&passphraseBytes) }

        do {
            let metadata = try ClientIdentityStore.shared.importPKCS12(
                data: data,
                passphraseBytes: &passphraseBytes,
                forProfileID: draftProfileID,
                origin: origin
            )
            importedCertificate = metadata
            if !mode.isEditing {
                didImportCertDuringDraft = true
            }
            mtlsErrorMessage = nil
            clearPendingPKCS12State()
            showingPassphrasePrompt = false
        } catch {
            mtlsErrorMessage = error.localizedDescription
        }
    }

    private func clearPendingPKCS12State() {
        pkcs12Passphrase = ""
        pendingPKCS12Data = nil
        pendingPKCS12FileName = ""
    }

    private func cleanupUnsavedDraftIdentity() {
        if !mode.isEditing && !didCommitServer && didImportCertDuringDraft {
            ClientIdentityStore.shared.removeIdentity(forProfileID: draftProfileID)
            didImportCertDuringDraft = false
            importedCertificate = nil
        }
    }
}

/// Files.app `UIDocumentPickerViewController` wrapper accepting `.p12` / `.pfx`
/// client certificates (`asCopy: true`, cleaning up the copied temp file immediately).
private struct PKCS12DocumentPicker: UIViewControllerRepresentable {
    let onPicked: (Data, String) -> Void
    let onError: (String) -> Void
    let onCancel: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPicked: onPicked, onError: onError, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        var types: [UTType] = [.pkcs12]
        if let pfx = UTType(filenameExtension: "pfx"), !types.contains(pfx) {
            types.append(pfx)
        }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: true)
        picker.allowsMultipleSelection = false
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIDocumentPickerViewController, context: Context) {}

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let onPicked: (Data, String) -> Void
        let onError: (String) -> Void
        let onCancel: () -> Void

        init(
            onPicked: @escaping (Data, String) -> Void,
            onError: @escaping (String) -> Void,
            onCancel: @escaping () -> Void
        ) {
            self.onPicked = onPicked
            self.onError = onError
            self.onCancel = onCancel
        }

        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            guard let url = urls.first else {
                onCancel()
                return
            }
            defer {
                try? FileManager.default.removeItem(at: url)
            }
            do {
                let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
                if let size = attrs[.size] as? Int, size > ClientIdentityStore.maxPKCS12Bytes {
                    onError(MTLSImportError.fileTooLarge(maxBytes: ClientIdentityStore.maxPKCS12Bytes).errorDescription ?? "Certificate file is too large.")
                    return
                }
                let data = try Data(contentsOf: url)
                onPicked(data, url.lastPathComponent)
            } catch {
                onError("Could not read selected certificate file: \(error.localizedDescription)")
            }
        }

        func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
            onCancel()
        }
    }
}
#endif
