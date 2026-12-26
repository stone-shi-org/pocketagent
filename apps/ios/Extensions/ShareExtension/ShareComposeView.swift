#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI

struct LivePlannerChatOption: Identifiable, Hashable, Sendable {
    let id: String
    let label: String
}

@MainActor
final class ShareComposeViewModel: ObservableObject {
    @Published var isLoading = true
    @Published var isSubmitting = false
    @Published var payload = ExtractedSharePayload(kind: .empty)
    @Published var attachmentPayloads: [CaptureAttachmentPayload] = []

    @Published var activeProfile: ServerProfile?
    @Published var destination: CaptureDestination = .dailyNote
    @Published var hosts: [SharedHostHint] = []
    @Published var selectedHostID: String?
    @Published var vaultsByHost: [String: [SharedVaultHint]] = [:]
    @Published var selectedVaultID: String?
    /// Fetched strictly in memory when online; never persisted to the App Group container.
    @Published var liveChats: [LivePlannerChatOption] = []
    @Published var selectedChatID: String = ""

    @Published var titleText: String = ""
    @Published var noteText: String = ""
    @Published var toastMessage: String?
    @Published var toastIsError = false
    @Published var isOfflineHint = false
    /// Non-nil when the selected server requires an mTLS client certificate that
    /// cannot be accessed from the Share Extension process.
    @Published var mtlsUnavailableMessage: String?

    private let container: ResolvedAppGroupContainer
    private let serverStore: SharedServerSnapshotStore
    private let hintsStore: SharedCaptureHintsStore
    private let queueStore: OfflineCaptureQueueStore
    private let keychain: SharedSessionKeychain
    private let session: URLSession
    private var profileUsesMTLS = false

    init(
        container: ResolvedAppGroupContainer = AppGroupContainerResolver.resolve(),
        keychain: SharedSessionKeychain = .shared,
        session: URLSession = .shared
    ) {
        self.container = container
        self.serverStore = SharedServerSnapshotStore(paths: container.paths)
        self.hintsStore = SharedCaptureHintsStore(paths: container.paths)
        self.queueStore = OfflineCaptureQueueStore(paths: container.paths)
        self.keychain = keychain
        self.session = session
    }

    var availableVaults: [SharedVaultHint] {
        let key = selectedHostID ?? SharedCaptureHints.defaultHostKey
        return vaultsByHost[key] ?? []
    }

    var canSubmit: Bool {
        guard activeProfile != nil, !isLoading, !isSubmitting else { return false }
        let hasVault = selectedVaultID != nil && !availableVaults.isEmpty
        return SharePayloadExtractor.canSubmit(
            payload: payload,
            destination: destination,
            noteText: noteText,
            hasVault: hasVault
        )
    }

    func load(payload: ExtractedSharePayload, attachmentPayloads: [CaptureAttachmentPayload]) async {
        self.payload = payload
        self.attachmentPayloads = attachmentPayloads
        self.titleText = payload.title ?? ""
        self.destination = payload.suggestedDestination

        if let snapshot = serverStore.load(), let profile = snapshot.activeProfile {
            self.activeProfile = profile
            self.profileUsesMTLS = snapshot.hasMTLSIdentity(forProfileID: profile.id)
            let hasLocalMTLSIdentity = profile.origin.map {
                MTLSIdentityRegistry.shared.currentProvider.hasIdentity(forOrigin: $0)
            } ?? false
            self.mtlsUnavailableMessage = MTLSIdentityLifecyclePolicy.extensionAccessError(
                profileUsesMTLS: self.profileUsesMTLS,
                hasLocalIdentity: hasLocalMTLSIdentity
            )
            if let hints = hintsStore.load(forProfileID: profile.id) {
                self.hosts = hints.hosts.filter(\.enabled)
                self.vaultsByHost = hints.vaultsByHost
                self.selectedHostID = profile.kind == .hub
                    ? (hints.lastHostID ?? hosts.first(where: \.isDefault)?.id ?? hosts.first?.id)
                    : nil
                if let lastDest = hints.lastDestination,
                   !(lastDest == .notesClip && (!payload.hasValidURL || !attachmentPayloads.isEmpty)) {
                    self.destination = lastDest
                }
                let vaults = availableVaults
                self.selectedVaultID = vaults.first(where: { $0.id == hints.lastVaultID })?.id ?? vaults.first?.id
            }
            self.isLoading = false
            if self.mtlsUnavailableMessage == nil {
                await refreshLiveMetadata(for: profile)
            }
        } else {
            self.isLoading = false
        }
    }

    func refreshLiveMetadata(for profile: ServerProfile) async {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString),
              let cookieHeader = await keychain.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            isOfflineHint = true
            return
        }

        let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
        if profile.kind == .hub,
           let req = CaptureRequestBuilder.listHubHostsRequest(baseURLString: profile.urlString, cookieHeader: cookieHeader) {
            do {
                let (data, resp) = try await session.data(for: req, delegate: delegate)
                if !delegate.didBlockCrossOriginRedirect,
                   let http = resp as? HTTPURLResponse,
                   (200...299).contains(http.statusCode) {
                    struct Env: Decodable { let hosts: [SharedHostHint] }
                    if let parsed = try? JSONDecoder().decode(Env.self, from: data) {
                        hosts = parsed.hosts.filter(\.enabled)
                        if selectedHostID == nil || !hosts.contains(where: { $0.id == selectedHostID }) {
                            selectedHostID = hosts.first(where: \.isDefault)?.id ?? hosts.first?.id
                        }
                    }
                }
            } catch {
                if MTLSIdentityLifecyclePolicy.isClientCertificateTransportError(error) {
                    mtlsUnavailableMessage = "This server requires a client certificate — open PocketAgent to send."
                    return
                }
                isOfflineHint = true
            }
        }

        await refreshVaultsAndChats(for: profile, cookieHeader: cookieHeader, delegate: delegate)
    }

    func onHostChanged() {
        selectedVaultID = availableVaults.first?.id
        liveChats = []
        selectedChatID = ""
        guard let profile = activeProfile, mtlsUnavailableMessage == nil else { return }
        Task { @MainActor in
            guard let baseURL = profile.url,
                  let originGuard = OriginGuard(allowedURLString: profile.urlString),
                  let cookie = await keychain.cookieHeader(for: baseURL),
                  !cookie.isEmpty else { return }
            let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
            await refreshVaultsAndChats(for: profile, cookieHeader: cookie, delegate: delegate)
        }
    }

    private func refreshVaultsAndChats(
        for profile: ServerProfile,
        cookieHeader: String,
        delegate: SameOriginRedirectDelegate
    ) async {
        let hostForReq = profile.kind == .hub ? selectedHostID : nil
        if let vReq = CaptureRequestBuilder.listVaultsRequest(
            baseURLString: profile.urlString,
            hostID: hostForReq,
            cookieHeader: cookieHeader
        ) {
            do {
                let (data, resp) = try await session.data(for: vReq, delegate: delegate)
                if !delegate.didBlockCrossOriginRedirect,
                   let http = resp as? HTTPURLResponse,
                   (200...299).contains(http.statusCode) {
                    struct Env: Decodable { let vaults: [SharedVaultHint] }
                    if let parsed = try? JSONDecoder().decode(Env.self, from: data) {
                        let key = hostForReq ?? SharedCaptureHints.defaultHostKey
                        vaultsByHost[key] = parsed.vaults
                        if selectedVaultID == nil || !parsed.vaults.contains(where: { $0.id == selectedVaultID }) {
                            selectedVaultID = parsed.vaults.first?.id
                        }
                        isOfflineHint = false
                    }
                }
            } catch {
                if MTLSIdentityLifecyclePolicy.isClientCertificateTransportError(error) {
                    mtlsUnavailableMessage = "This server requires a client certificate — open PocketAgent to send."
                    return
                }
                isOfflineHint = true
            }
        }

        // Load recent Pocket Agent chats strictly in memory for handoff target selection.
        if let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
           let chatsURL = URL(string: "\(normalized)\(CaptureRequestBuilder.hostPrefix(for: hostForReq))/api/planner/chats") {
            var req = URLRequest(url: chatsURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
            req.httpMethod = "GET"
            req.httpShouldHandleCookies = false
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
            do {
                let (data, resp) = try await session.data(for: req, delegate: delegate)
                if !delegate.didBlockCrossOriginRedirect,
                   let http = resp as? HTTPURLResponse,
                   (200...299).contains(http.statusCode) {
                    struct ChatRow: Decodable { let id: String; let title: String?; let workspaceName: String? }
                    struct Env: Decodable { let chats: [ChatRow] }
                    if let parsed = try? JSONDecoder().decode(Env.self, from: data) {
                        liveChats = parsed.chats.prefix(15).map { row in
                            let label = row.title?.trimmingCharacters(in: .whitespacesAndNewlines)
                            let fallback = row.workspaceName ?? "Pocket Agent Chat"
                            return LivePlannerChatOption(id: row.id, label: (label?.isEmpty == false ? label! : fallback))
                        }
                    }
                }
            } catch {
                if MTLSIdentityLifecyclePolicy.isClientCertificateTransportError(error) {
                    mtlsUnavailableMessage = "This server requires a client certificate — open PocketAgent to send."
                }
            }
        }
    }

    func submit() async -> Bool {
        guard let profile = activeProfile, canSubmit else { return false }
        if let mtlsUnavailableMessage {
            toastMessage = mtlsUnavailableMessage
            toastIsError = true
            return false
        }
        isSubmitting = true
        toastMessage = nil
        toastIsError = false
        defer { isSubmitting = false }

        persistPreferences(for: profile)

        let captureUUID = UUID()
        let captureID = "ios-\(captureUUID.uuidString.lowercased())"
        let hostID = profile.kind == .hub ? selectedHostID : nil
        let chatID = destination == .pocketAgent && !selectedChatID.isEmpty ? selectedChatID : nil
        let bodyText: String
        if destination == .notesClip {
            bodyText = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            bodyText = SharePayloadExtractor.composeBodyText(
                urlString: payload.urlString,
                sharedText: payload.text,
                userNote: noteText,
                title: titleText
            )
        }

        guard CaptureDestinationPolicy.supportsAttachments(destination) || attachmentPayloads.isEmpty else {
            toastMessage = CaptureSubmissionBlocker.attachmentsUnsupportedByDestination(
                destination: destination,
                unsentCount: attachmentPayloads.count,
                includesVoiceMemo: false
            ).userMessage
            toastIsError = true
            return false
        }

        let sentAttachments = CaptureDestinationPolicy.supportsAttachments(destination) ? attachmentPayloads : []
        let transport = URLSessionCaptureTransport(session: session, cookieProvider: keychain)
        let result = await transport.send(
            profile: profile,
            hostID: hostID,
            vaultID: destination.requiresVault ? selectedVaultID : nil,
            plannerChatID: chatID,
            destination: destination,
            captureID: captureID,
            urlString: payload.urlString,
            text: bodyText,
            title: titleText,
            attachments: sentAttachments
        )

        switch result {
        case .succeeded:
            toastMessage = destination.shortSuccessToast
            return true
        case .deduplicated:
            toastMessage = destination == .notesClip ? "Already clipped in Notes" : "Already saved"
            return true
        case .connectivityFailure(_, let progress), .retryable(_, let progress), .needsAuth(let progress):
            let isNeedsAuth: Bool
            if case .needsAuth = result {
                isNeedsAuth = true
            } else {
                isNeedsAuth = false
            }
            let queuedAttachments: [CaptureAttachmentPayload] = sentAttachments.enumerated().map { idx, att in
                let uploadedID = progress.clearStagedAttachmentIDs ? nil : (progress.uploadedAttachmentIDs[idx] ?? att.uploadedAttachmentID)
                return CaptureAttachmentPayload(
                    fileName: att.fileName,
                    mimeType: att.mimeType,
                    data: att.data,
                    uploadedAttachmentID: uploadedID
                )
            }
            let draft = CaptureDraft(
                id: captureUUID,
                captureID: captureID,
                profileID: profile.id,
                hostID: hostID,
                vaultID: destination.requiresVault ? selectedVaultID : nil,
                plannerChatID: progress.resolvedPlannerChatID ?? chatID,
                destination: destination,
                urlString: payload.urlString,
                text: bodyText,
                title: titleText,
                attachments: queuedAttachments,
                originSerialized: profile.origin?.serialized,
                serverLabel: profile.name
            )
            switch queueStore.enqueue(draft) {
            case .enqueued:
                toastMessage = isNeedsAuth
                    ? "Saved offline — open PocketAgent to sign in"
                    : "Saved offline — will send when back online"
                return true
            case .deduplicated:
                toastMessage = "Already queued offline"
                return true
            case .rejected(let reason):
                toastMessage = reason.errorDescription ?? "Could not queue capture."
                toastIsError = true
                return false
            }
        case .permanentFailure(let message):
            toastMessage = message
            toastIsError = true
            return false
        }
    }

    private func persistPreferences(for profile: ServerProfile) {
        var hints = hintsStore.load(forProfileID: profile.id) ?? SharedCaptureHints(profileID: profile.id)
        hints.hosts = hosts
        hints.vaultsByHost = vaultsByHost
        hints.lastHostID = selectedHostID
        hints.lastVaultID = selectedVaultID
        hints.lastDestination = destination
        hints.updatedAt = Date()
        try? hintsStore.save(hints)
    }
}

struct ShareComposeRootView: View {
    @ObservedObject var viewModel: ShareComposeViewModel
    let onCancel: () -> Void
    let onComplete: () -> Void

    private let accent = Color(red: 0x0A / 255.0, green: 0x66 / 255.0, blue: 0xFF / 255.0)
    private let okColor = Color(red: 0x1F / 255.0, green: 0xA8 / 255.0, blue: 0x55 / 255.0)
    private let dangerColor = Color(red: 0xE0 / 255.0, green: 0x2D / 255.0, blue: 0x23 / 255.0)

    var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                content
                if let toast = viewModel.toastMessage {
                    HStack(spacing: 8) {
                        Image(systemName: viewModel.toastIsError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                        Text(toast)
                            .font(.subheadline.weight(.medium))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background((viewModel.toastIsError ? dangerColor : okColor), in: Capsule())
                    .shadow(color: .black.opacity(0.15), radius: 8, y: 3)
                    .padding(.bottom, 16)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .navigationTitle("Save to PocketAgent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                        .disabled(viewModel.isSubmitting)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if viewModel.isSubmitting {
                        ProgressView()
                    } else {
                        Button("Save") {
                            Task {
                                let done = await viewModel.submit()
                                if done {
                                    try? await Task.sleep(nanoseconds: 850_000_000)
                                    onComplete()
                                }
                            }
                        }
                        .fontWeight(.semibold)
                        .foregroundStyle(viewModel.canSubmit ? accent : .secondary)
                        .disabled(!viewModel.canSubmit)
                    }
                }
            }
        }
        .preferredColorScheme(.light)
    }

    @ViewBuilder
    private var content: some View {
        if viewModel.isLoading {
            VStack(spacing: 12) {
                ProgressView()
                Text("Preparing shared item…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let profile = viewModel.activeProfile {
            Form {
                Section {
                    HStack {
                        Label(profile.name, systemImage: profile.kind == .hub ? "server.rack" : "desktopcomputer")
                            .font(.subheadline.weight(.medium))
                        Spacer()
                        if viewModel.mtlsUnavailableMessage != nil {
                            Text("Open App")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(dangerColor.opacity(0.15), in: Capsule())
                                .foregroundStyle(dangerColor)
                        } else if viewModel.isOfflineHint {
                            Text("Offline / Queue")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Color.orange.opacity(0.15), in: Capsule())
                                .foregroundStyle(.orange)
                        }
                    }
                    if let mtlsMessage = viewModel.mtlsUnavailableMessage {
                        Label(mtlsMessage, systemImage: "lock.shield")
                            .font(.caption)
                            .foregroundStyle(dangerColor)
                    }
                }

                Section("Destination") {
                    Picker("Destination", selection: $viewModel.destination) {
                        ForEach(CaptureDestination.allCases) { dest in
                            if dest != .notesClip || (viewModel.payload.hasValidURL && viewModel.attachmentPayloads.isEmpty) {
                                Label(dest.displayName, systemImage: dest.systemImage).tag(dest)
                            }
                        }
                    }
                    .pickerStyle(.menu)

                    if profile.kind == .hub && viewModel.hosts.count > 1 {
                        Picker("Host", selection: Binding(
                            get: { viewModel.selectedHostID ?? "" },
                            set: { newValue in
                                viewModel.selectedHostID = newValue.isEmpty ? nil : newValue
                                viewModel.onHostChanged()
                            }
                        )) {
                            ForEach(viewModel.hosts) { host in
                                Text(host.label).tag(host.id)
                            }
                        }
                    }

                    if viewModel.destination.requiresVault {
                        if viewModel.availableVaults.isEmpty {
                            Text("No cached Notes vaults. Open PocketAgent while online once to load your vaults.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        } else {
                            Picker("Vault", selection: Binding(
                                get: { viewModel.selectedVaultID ?? "" },
                                set: { viewModel.selectedVaultID = $0.isEmpty ? nil : $0 }
                            )) {
                                ForEach(viewModel.availableVaults) { vault in
                                    Text(vault.name).tag(vault.id)
                                }
                            }
                        }
                    } else {
                        Picker("Chat", selection: $viewModel.selectedChatID) {
                            Text("New Pocket Agent chat").tag("")
                            ForEach(viewModel.liveChats) { chat in
                                Text(chat.label).tag(chat.id)
                            }
                        }
                    }
                }

                Section("Content") {
                    if let url = viewModel.payload.urlString {
                        Label(url, systemImage: "link")
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                    if viewModel.destination == .inboxNote || (viewModel.destination == .pocketAgent && viewModel.selectedChatID.isEmpty) {
                        TextField("Title (optional)", text: $viewModel.titleText)
                    }
                    TextField(
                        viewModel.destination == .pocketAgent ? "Instruction or prompt (optional)" : "Add a note (optional)",
                        text: $viewModel.noteText,
                        axis: .vertical
                    )
                    .lineLimit(2...6)

                    if !viewModel.payload.text.isEmpty && viewModel.destination != .notesClip {
                        Text(viewModel.payload.text)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .lineLimit(4)
                    }
                }

                if !viewModel.payload.attachments.isEmpty {
                    Section("Attachments (\(viewModel.payload.attachments.count))") {
                        ForEach(viewModel.payload.attachments, id: \.fileName) { att in
                            HStack {
                                Image(systemName: att.isPDF ? "doc.richtext" : (att.isImage ? "photo" : "doc"))
                                    .foregroundStyle(accent)
                                Text(att.fileName)
                                    .font(.subheadline)
                                    .lineLimit(1)
                                Spacer()
                                Text(ByteCountFormatter.string(fromByteCount: Int64(att.byteCount), countStyle: .file))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }

                if !viewModel.payload.warnings.isEmpty {
                    Section {
                        ForEach(viewModel.payload.warnings, id: \.self) { warning in
                            Label(warning, systemImage: "exclamationmark.triangle")
                                .font(.caption)
                                .foregroundStyle(.orange)
                        }
                    }
                }
            }
        } else {
            VStack(spacing: 12) {
                Image(systemName: "server.rack")
                    .font(.largeTitle)
                    .foregroundStyle(.secondary)
                Text("No PocketAgent server configured")
                    .font(.headline)
                Text("Open PocketAgent and connect to your server or Hub first.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }
}
#endif
