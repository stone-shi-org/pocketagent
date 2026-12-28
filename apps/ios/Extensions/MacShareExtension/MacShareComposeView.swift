#if os(macOS) && canImport(AppKit)
import Foundation
import PocketAgentCore
import SwiftUI

struct MacLivePlannerChatOption: Identifiable, Hashable, Sendable {
    let id: String
    let label: String
}

/// View model powering `PocketAgentMacShareExtension` (`PaidRelease` only, PA-428).
///
/// Privacy & security invariants:
/// - Fail-closed under App Lock (`SharedAppLockStateChecker`): refuses network requests,
///   Keychain reads, server/vault metadata disclosure, and App Group writes while locked
///   (or when `app-lock-state.json` is corrupt).
/// - Uses `MacSharedSessionKeychain.shared` (`kSecAttrAccessGroup` + Data Protection Keychain)
///   strictly over `OriginGuard` + `SameOriginRedirectDelegate`.
/// - Never writes terminal logs, transcripts, chat titles, or secrets to the App Group
///   container; `liveChats` stay strictly in memory for the lifetime of the Share sheet.
@MainActor
final class MacShareComposeViewModel: ObservableObject {
    @Published var isLoading = true
    @Published var isSubmitting = false
    @Published var accessState: MacShareExtensionAccessState = .readyOnline
    @Published var payload = ExtractedSharePayload(kind: .empty)
    @Published var attachmentPayloads: [CaptureAttachmentPayload] = []

    @Published var activeProfile: ServerProfile?
    @Published var destination: CaptureDestination = .dailyNote
    @Published var hosts: [SharedHostHint] = []
    @Published var selectedHostID: String?
    @Published var vaultsByHost: [String: [SharedVaultHint]] = [:]
    @Published var selectedVaultID: String?
    /// Fetched strictly in memory while unlocked and online; NEVER persisted to App Group.
    @Published var liveChats: [MacLivePlannerChatOption] = []
    @Published var selectedChatID: String = ""

    @Published var titleText: String = ""
    @Published var noteText: String = ""
    @Published var toastMessage: String?
    @Published var toastIsError = false
    @Published var isOfflineHint = false

    private let container: ResolvedAppGroupContainer
    private let serverStore: SharedServerSnapshotStore
    private let hintsStore: SharedCaptureHintsStore
    private let queueStore: OfflineCaptureQueueStore
    private let lockChecker: MacSharedAppLockStateChecker
    private let keychain: MacSharedSessionKeychain
    private let session: URLSession
    private var profileUsesMTLS = false

    init(
        container: ResolvedAppGroupContainer = AppGroupContainerResolver.resolve(),
        keychain: MacSharedSessionKeychain = .shared,
        session: URLSession? = nil
    ) {
        self.container = container
        self.serverStore = SharedServerSnapshotStore(paths: container.paths)
        self.hintsStore = SharedCaptureHintsStore(paths: container.paths)
        self.queueStore = OfflineCaptureQueueStore(paths: container.paths)
        self.lockChecker = MacSharedAppLockStateChecker(paths: container.paths)
        self.keychain = keychain
        if let session {
            self.session = session
        } else {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.httpShouldSetCookies = false
            cfg.httpCookieAcceptPolicy = .never
            cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
            cfg.urlCache = nil
            self.session = URLSession(configuration: cfg)
        }
    }

    var availableVaults: [SharedVaultHint] {
        let key = selectedHostID ?? SharedCaptureHints.defaultHostKey
        return vaultsByHost[key] ?? []
    }

    var canSubmit: Bool {
        guard !isLoading, !isSubmitting, accessState.allowsQueueSubmission, activeProfile != nil else {
            return false
        }
        let hasVault = selectedVaultID != nil && !availableVaults.isEmpty
        return SharePayloadExtractor.canSubmit(
            payload: payload,
            destination: destination,
            noteText: noteText,
            hasVault: hasVault
        )
    }

    var primaryButtonTitle: String {
        switch accessState {
        case .signedOutQueueOnly:
            return "Queue Offline"
        default:
            return isOfflineHint ? "Queue Offline" : "Save"
        }
    }

    func loadLocked() {
        clearSensitiveStateForLock()
        accessState = MacShareExtensionPolicy.evaluateAccess(
            isLocked: true,
            activeProfile: nil,
            hasSessionCookie: false
        )
        isLoading = false
    }

    func load(payload: ExtractedSharePayload, attachmentPayloads: [CaptureAttachmentPayload]) async {
        if lockChecker.isLockedForHeadlessExecution() {
            loadLocked()
            return
        }

        self.payload = payload
        self.attachmentPayloads = attachmentPayloads
        self.titleText = payload.title ?? ""
        self.destination = payload.suggestedDestination

        guard let snapshot = serverStore.load(), let profile = snapshot.activeProfile else {
            self.activeProfile = nil
            self.accessState = MacShareExtensionPolicy.evaluateAccess(
                isLocked: false,
                activeProfile: nil,
                hasSessionCookie: false
            )
            self.isLoading = false
            return
        }

        self.activeProfile = profile
        self.profileUsesMTLS = snapshot.hasMTLSIdentity(forProfileID: profile.id)
        let hasLocalMTLS = profile.origin.map {
            MTLSIdentityRegistry.shared.currentProvider.hasIdentity(forOrigin: $0)
        } ?? false

        let cookieHeader: String?
        if let url = profile.url {
            cookieHeader = await keychain.cookieHeader(for: url)
        } else {
            cookieHeader = nil
        }
        let hasCookie = (cookieHeader?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)

        let evaluated = MacShareExtensionPolicy.evaluateAccess(
            isLocked: lockChecker.isLockedForHeadlessExecution(),
            activeProfile: profile,
            hasSessionCookie: hasCookie,
            profileUsesMTLS: profileUsesMTLS,
            hasLocalMTLSIdentity: hasLocalMTLS
        )
        self.accessState = evaluated

        if case .lockedRefused = evaluated {
            clearSensitiveStateForLock()
            self.isLoading = false
            return
        }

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

        if evaluated.allowsNetworkRequests, let cookieHeader, !cookieHeader.isEmpty {
            await refreshLiveMetadata(for: profile, cookieHeader: cookieHeader)
        } else if case .signedOutQueueOnly = evaluated {
            self.isOfflineHint = true
            self.liveChats = []
        }
    }

    func onHostChanged() {
        selectedVaultID = availableVaults.first?.id
        liveChats = []
        selectedChatID = ""
        guard !lockChecker.isLockedForHeadlessExecution(),
              accessState.allowsNetworkRequests,
              let profile = activeProfile else {
            return
        }
        Task { @MainActor [weak self] in
            guard let self,
                  !self.lockChecker.isLockedForHeadlessExecution(),
                  let baseURL = profile.url,
                  let originGuard = OriginGuard(allowedURLString: profile.urlString),
                  let cookie = await self.keychain.cookieHeader(for: baseURL),
                  !cookie.isEmpty else {
                return
            }
            let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
            await self.refreshVaultsAndChats(for: profile, cookieHeader: cookie, delegate: delegate)
        }
    }

    private func refreshLiveMetadata(for profile: ServerProfile, cookieHeader: String) async {
        guard !lockChecker.isLockedForHeadlessExecution(),
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return
        }
        let delegate = SameOriginRedirectDelegate(originGuard: originGuard)

        if profile.kind == .hub,
           let req = CaptureRequestBuilder.listHubHostsRequest(
               baseURLString: profile.urlString,
               cookieHeader: cookieHeader
           ) {
            do {
                let (data, resp) = try await session.data(for: req, delegate: delegate)
                guard !lockChecker.isLockedForHeadlessExecution() else {
                    loadLocked()
                    return
                }
                if !delegate.didBlockCrossOriginRedirect,
                   let http = resp as? HTTPURLResponse {
                    if http.statusCode == 401 || http.statusCode == 403 {
                        handleSignedOutDuringFetch()
                        return
                    }
                    if (200...299).contains(http.statusCode) {
                        struct Env: Decodable { let hosts: [SharedHostHint] }
                        if let parsed = try? JSONDecoder().decode(Env.self, from: data) {
                            hosts = parsed.hosts.filter(\.enabled)
                            if selectedHostID == nil || !hosts.contains(where: { $0.id == selectedHostID }) {
                                selectedHostID = hosts.first(where: \.isDefault)?.id ?? hosts.first?.id
                            }
                        }
                    }
                }
            } catch {
                if MTLSIdentityLifecyclePolicy.isClientCertificateTransportError(error) {
                    accessState = .mtlsRequiresMainApp(
                        message: "This server requires a client certificate — open PocketAgent to send.",
                        handoffURL: WidgetDeepLinks.nativeCaptureURL()
                    )
                    return
                }
                isOfflineHint = true
            }
        }

        await refreshVaultsAndChats(for: profile, cookieHeader: cookieHeader, delegate: delegate)
    }

    private func refreshVaultsAndChats(
        for profile: ServerProfile,
        cookieHeader: String,
        delegate: SameOriginRedirectDelegate
    ) async {
        guard !lockChecker.isLockedForHeadlessExecution() else {
            loadLocked()
            return
        }
        let hostForReq = profile.kind == .hub ? selectedHostID : nil

        if let vReq = CaptureRequestBuilder.listVaultsRequest(
            baseURLString: profile.urlString,
            hostID: hostForReq,
            cookieHeader: cookieHeader
        ) {
            do {
                let (data, resp) = try await session.data(for: vReq, delegate: delegate)
                guard !lockChecker.isLockedForHeadlessExecution() else {
                    loadLocked()
                    return
                }
                if !delegate.didBlockCrossOriginRedirect,
                   let http = resp as? HTTPURLResponse {
                    if http.statusCode == 401 || http.statusCode == 403 {
                        handleSignedOutDuringFetch()
                        return
                    }
                    if (200...299).contains(http.statusCode) {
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
                }
            } catch {
                if MTLSIdentityLifecyclePolicy.isClientCertificateTransportError(error) {
                    accessState = .mtlsRequiresMainApp(
                        message: "This server requires a client certificate — open PocketAgent to send.",
                        handoffURL: WidgetDeepLinks.nativeCaptureURL()
                    )
                    return
                }
                isOfflineHint = true
            }
        }

        // Load recent Pocket Agent chats strictly in memory; NEVER persist chat titles to App Group.
        if let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
           let chatsURL = URL(string: "\(normalized)\(CaptureRequestBuilder.hostPrefix(for: hostForReq))/api/planner/chats") {
            var req = URLRequest(url: chatsURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
            req.httpMethod = "GET"
            req.httpShouldHandleCookies = false
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
            do {
                let (data, resp) = try await session.data(for: req, delegate: delegate)
                guard !lockChecker.isLockedForHeadlessExecution() else {
                    loadLocked()
                    return
                }
                if !delegate.didBlockCrossOriginRedirect,
                   let http = resp as? HTTPURLResponse,
                   (200...299).contains(http.statusCode) {
                    struct ChatRow: Decodable { let id: String; let title: String?; let workspaceName: String? }
                    struct Env: Decodable { let chats: [ChatRow] }
                    if let parsed = try? JSONDecoder().decode(Env.self, from: data) {
                        liveChats = parsed.chats.prefix(15).map { row in
                            let label = row.title?.trimmingCharacters(in: .whitespacesAndNewlines)
                            let fallback = row.workspaceName ?? "Pocket Agent Chat"
                            return MacLivePlannerChatOption(
                                id: row.id,
                                label: (label?.isEmpty == false ? label! : fallback)
                            )
                        }
                    }
                }
            } catch {
                if MTLSIdentityLifecyclePolicy.isClientCertificateTransportError(error) {
                    accessState = .mtlsRequiresMainApp(
                        message: "This server requires a client certificate — open PocketAgent to send.",
                        handoffURL: WidgetDeepLinks.nativeCaptureURL()
                    )
                }
            }
        }
    }

    private func handleSignedOutDuringFetch() {
        liveChats = []
        selectedChatID = ""
        isOfflineHint = true
        accessState = .signedOutQueueOnly(
            message: MacShareExtensionPolicy.signedOutQueueMessage,
            handoffURL: WidgetDeepLinks.agentsURL()
        )
    }

    /// Sends immediately when unlocked & signed in (with automatic `OfflineCaptureQueueStore`
    /// fallback on network/retryable/auth failures), or enqueues directly into
    /// `OfflineCaptureQueueStore` when `queueOnly == true` or signed out.
    func submit(queueOnly: Bool = false) async -> Bool {
        if lockChecker.isLockedForHeadlessExecution() {
            loadLocked()
            toastMessage = MacShareExtensionPolicy.lockedMessage
            toastIsError = true
            return false
        }

        let draftResult = MacShareExtensionPolicy.buildCaptureDraft(
            accessState: accessState,
            profile: activeProfile,
            hostID: selectedHostID,
            vaultID: selectedVaultID,
            plannerChatID: selectedChatID,
            destination: destination,
            payload: payload,
            titleText: titleText,
            noteText: noteText,
            attachments: attachmentPayloads
        )

        let draft: CaptureDraft
        switch draftResult {
        case .success(let built):
            draft = built
        case .failure(let error):
            toastMessage = error.errorDescription ?? "Could not prepare shared item."
            toastIsError = true
            return false
        }

        guard let profile = activeProfile else { return false }

        isSubmitting = true
        toastMessage = nil
        toastIsError = false
        defer { isSubmitting = false }

        persistPreferences(for: profile)

        // Direct queue path (signed out or user chose Queue Offline).
        if queueOnly || !accessState.allowsNetworkRequests {
            let needsSignIn: Bool
            if case .signedOutQueueOnly = accessState {
                needsSignIn = true
            } else {
                needsSignIn = false
            }
            return enqueueDraft(draft, needsAuth: needsSignIn)
        }

        let transport = URLSessionCaptureTransport(session: session, cookieProvider: keychain)
        let result = await transport.send(
            profile: profile,
            hostID: draft.hostID,
            vaultID: draft.vaultID,
            plannerChatID: draft.plannerChatID,
            destination: draft.destination,
            captureID: draft.captureID,
            urlString: draft.urlString,
            text: draft.text,
            title: draft.title,
            attachments: draft.attachments
        )

        if lockChecker.isLockedForHeadlessExecution() {
            loadLocked()
            toastMessage = MacShareExtensionPolicy.lockedMessage
            toastIsError = true
            return false
        }

        switch result {
        case .succeeded:
            toastMessage = draft.destination.shortSuccessToast
            return true
        case .deduplicated:
            toastMessage = draft.destination == .notesClip ? "Already clipped in Notes" : "Already saved"
            return true
        case .connectivityFailure(_, let progress), .retryable(_, let progress), .needsAuth(let progress):
            let isNeedsAuth: Bool
            if case .needsAuth = result {
                isNeedsAuth = true
            } else {
                isNeedsAuth = false
            }
            let queuedAttachments: [CaptureAttachmentPayload] = draft.attachments.enumerated().map { idx, att in
                let uploadedID = progress.clearStagedAttachmentIDs
                    ? nil
                    : (progress.uploadedAttachmentIDs[idx] ?? att.uploadedAttachmentID)
                return CaptureAttachmentPayload(
                    fileName: att.fileName,
                    mimeType: att.mimeType,
                    data: att.data,
                    uploadedAttachmentID: uploadedID
                )
            }
            let updatedDraft = CaptureDraft(
                id: draft.id,
                captureID: draft.captureID,
                profileID: draft.profileID,
                hostID: draft.hostID,
                vaultID: draft.vaultID,
                plannerChatID: progress.resolvedPlannerChatID ?? draft.plannerChatID,
                destination: draft.destination,
                urlString: draft.urlString,
                text: draft.text,
                title: draft.title,
                attachments: queuedAttachments,
                originSerialized: draft.originSerialized,
                serverLabel: draft.serverLabel
            )
            return enqueueDraft(updatedDraft, needsAuth: isNeedsAuth)
        case .permanentFailure(let message):
            toastMessage = message
            toastIsError = true
            return false
        }
    }

    private func enqueueDraft(_ draft: CaptureDraft, needsAuth: Bool) -> Bool {
        switch queueStore.enqueue(draft) {
        case .enqueued:
            toastMessage = needsAuth
                ? "Queued offline — open PocketAgent to sign in"
                : "Queued offline — will sync automatically"
            return true
        case .deduplicated:
            toastMessage = "Already queued offline"
            return true
        case .rejected(let reason):
            toastMessage = reason.errorDescription ?? "Could not queue capture."
            toastIsError = true
            return false
        }
    }

    /// Persists strictly non-secret host IDs/labels, vault IDs/names, and last destination.
    /// NEVER writes chat titles, transcripts, terminal logs, note bodies, or secrets.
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

    private func clearSensitiveStateForLock() {
        payload = ExtractedSharePayload(kind: .empty)
        attachmentPayloads = []
        activeProfile = nil
        hosts = []
        selectedHostID = nil
        vaultsByHost = [:]
        selectedVaultID = nil
        liveChats = []
        selectedChatID = ""
        titleText = ""
        noteText = ""
    }
}

struct MacShareComposeRootView: View {
    @ObservedObject var viewModel: MacShareComposeViewModel
    let onCancel: () -> Void
    let onComplete: () -> Void
    let onOpenMainApp: (URL) -> Void

    private let accent = Color(red: 0x0A / 255.0, green: 0x66 / 255.0, blue: 0xFF / 255.0)
    private let okColor = Color(red: 0x1F / 255.0, green: 0xA8 / 255.0, blue: 0x55 / 255.0)
    private let dangerColor = Color(red: 0xE0 / 255.0, green: 0x2D / 255.0, blue: 0x23 / 255.0)

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()
            ZStack(alignment: .bottom) {
                content
                if let toast = viewModel.toastMessage {
                    HStack(spacing: 8) {
                        Image(systemName: viewModel.toastIsError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                        Text(toast)
                            .font(.subheadline.weight(.medium))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background((viewModel.toastIsError ? dangerColor : okColor), in: Capsule())
                    .shadow(color: .black.opacity(0.18), radius: 8, y: 3)
                    .padding(.bottom, 14)
                }
            }
            Divider()
            footerBar
        }
        .frame(minWidth: 440, minHeight: 460)
    }

    private var headerBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "square.and.arrow.down")
                .foregroundStyle(accent)
            Text("Save to PocketAgent")
                .font(.headline)
            Spacer()
            if case .signedOutQueueOnly = viewModel.accessState {
                statusBadge("Sign in · Queue", tint: .orange)
            } else if case .mtlsRequiresMainApp = viewModel.accessState {
                statusBadge("Open App", tint: dangerColor)
            } else if viewModel.isOfflineHint && viewModel.accessState.revealsServerMetadata {
                statusBadge("Offline Queue", tint: .orange)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var footerBar: some View {
        HStack(spacing: 8) {
            Button("Cancel", action: onCancel)
                .keyboardShortcut(.escape, modifiers: [])
                .disabled(viewModel.isSubmitting)

            Button("Open PocketAgent") {
                onOpenMainApp(viewModel.accessState.handoffURL)
            }
            .disabled(viewModel.isSubmitting)

            Spacer()

            if viewModel.accessState == .readyOnline && !viewModel.isOfflineHint && viewModel.canSubmit {
                Button("Queue Offline") {
                    Task {
                        let done = await viewModel.submit(queueOnly: true)
                        if done {
                            try? await Task.sleep(nanoseconds: 650_000_000)
                            onComplete()
                        }
                    }
                }
                .disabled(viewModel.isSubmitting)
            }

            if viewModel.accessState.allowsQueueSubmission {
                if viewModel.isSubmitting {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Button(viewModel.primaryButtonTitle) {
                        Task {
                            let done = await viewModel.submit(queueOnly: false)
                            if done {
                                try? await Task.sleep(nanoseconds: 650_000_000)
                                onComplete()
                            }
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.return, modifiers: [.command])
                    .disabled(!viewModel.canSubmit)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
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
        } else {
            switch viewModel.accessState {
            case .lockedRefused(let message, let handoffURL):
                blockedStateView(
                    icon: "lock.shield.fill",
                    title: "PocketAgent is Locked",
                    message: message,
                    actionTitle: "Open PocketAgent to Unlock",
                    handoffURL: handoffURL
                )
            case .unconfigured(let message, let handoffURL):
                blockedStateView(
                    icon: "server.rack",
                    title: "No PocketAgent Server Configured",
                    message: message,
                    actionTitle: "Open PocketAgent",
                    handoffURL: handoffURL
                )
            case .mtlsRequiresMainApp(let message, let handoffURL):
                blockedStateView(
                    icon: "key.fill",
                    title: "Client Certificate Required",
                    message: message,
                    actionTitle: "Open PocketAgent",
                    handoffURL: handoffURL
                )
            case .signedOutQueueOnly(let message, _):
                composeForm(bannerMessage: message, bannerColor: .orange)
            case .readyOnline:
                composeForm(bannerMessage: nil, bannerColor: accent)
            }
        }
    }

    private func blockedStateView(
        icon: String,
        title: String,
        message: String,
        actionTitle: String,
        handoffURL: URL
    ) -> some View {
        VStack(spacing: 14) {
            Image(systemName: icon)
                .font(.system(size: 36, weight: .semibold))
                .foregroundStyle(.secondary)
            Text(title)
                .font(.headline)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
            Button(actionTitle) {
                onOpenMainApp(handoffURL)
            }
            .buttonStyle(.borderedProminent)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func composeForm(bannerMessage: String?, bannerColor: Color) -> some View {
        Form {
            if let profile = viewModel.activeProfile {
                Section("Server") {
                    HStack {
                        Label(
                            profile.name,
                            systemImage: profile.kind == .hub ? "server.rack" : "desktopcomputer"
                        )
                        .font(.subheadline.weight(.medium))
                        Spacer()
                        Text(profile.kind.displayName)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    if let bannerMessage {
                        Label(bannerMessage, systemImage: "info.circle")
                            .font(.caption)
                            .foregroundStyle(bannerColor)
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
                    if viewModel.destination == .inboxNote
                        || (viewModel.destination == .pocketAgent && viewModel.selectedChatID.isEmpty) {
                        TextField("Title (optional)", text: $viewModel.titleText)
                    }
                    TextField(
                        viewModel.destination == .pocketAgent ? "Instruction or prompt (optional)" : "Add a note (optional)",
                        text: $viewModel.noteText,
                        axis: .vertical
                    )
                    .lineLimit(2...5)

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
                    Section("Warnings") {
                        ForEach(viewModel.payload.warnings, id: \.self) { warning in
                            Label(warning, systemImage: "exclamationmark.triangle")
                                .font(.caption)
                                .foregroundStyle(.orange)
                        }
                    }
                }
            }
        }
        .formStyle(.grouped)
    }

    private func statusBadge(_ text: String, tint: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(tint.opacity(0.15), in: Capsule())
            .foregroundStyle(tint)
    }
}
#endif
