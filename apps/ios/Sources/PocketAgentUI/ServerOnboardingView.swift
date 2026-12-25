#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

public enum ServerOnboardingMode: Identifiable, Equatable {
    case initial
    case add(prefillURL: String? = nil, prefillName: String? = nil)
    case edit(ServerProfile)

    public var id: String {
        switch self {
        case .initial:
            return "initial"
        case .add(let url, let name):
            return "add-\(url ?? "")-\(name ?? "")"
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
    @State private var validationError: String?
    @State private var probeState: ProbeState = .idle
    @State private var probeTask: Task<Void, Never>?
    @State private var suppressNextURLChangeReset = false
    @State private var lastAutoFilledBonjourName: String?
    @StateObject private var bonjourBrowser = BonjourBrowser()

    private let probeClient = HealthProbeClient()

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
        case .add(let prefillURL, let prefillName):
            _urlInput = State(initialValue: prefillURL ?? "")
            _nameInput = State(initialValue: prefillName ?? "")
        case .edit(let profile):
            _urlInput = State(initialValue: profile.urlString)
            _nameInput = State(initialValue: profile.name)
        }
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
                        Button("Cancel", action: onCancel)
                            .accessibilityIdentifier("onboarding.cancelButton")
                    }
                }
            }
        }
        .onAppear {
            if !mode.isEditing {
                bonjourBrowser.start()
            }
        }
        .onDisappear {
            bonjourBrowser.stop()
            probeTask?.cancel()
        }
        .interactiveDismissDisabled(mode.isInitial)
    }

    private var navigationTitle: String {
        switch mode {
        case .initial:
            return ""
        case .add:
            return "Add Server"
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
            case .initial, .add:
                saved = try store.add(
                    name: nameInput,
                    urlString: urlInput,
                    kind: probedKind,
                    lastVersion: probedVersion,
                    select: true
                )
            case .edit(let existing):
                saved = try store.update(
                    id: existing.id,
                    name: nameInput,
                    urlString: urlInput,
                    kind: probedKind == .unknown ? existing.kind : probedKind,
                    lastVersion: probedVersion ?? existing.lastVersion
                )
            }
            onComplete?(saved)
        } catch {
            validationError = error.localizedDescription
        }
    }
}
#endif
