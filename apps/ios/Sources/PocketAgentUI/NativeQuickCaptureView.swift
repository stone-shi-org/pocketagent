#if canImport(UIKit)
import Foundation
import PhotosUI
import PocketAgentCore
import SwiftUI
import UIKit

/// Reads the stored Keychain session cookie first (zero WebKit boot on cold start),
/// falling back to `WKWebsiteDataStore.default().httpCookieStore` if not yet mirrored.
public struct ZeroLoadSessionCookieProvider: SessionCookieProvider, Sendable {
    private let keychain: SharedSessionKeychain
    private let webKit: WebKitSessionCookieProvider

    public init(
        keychain: SharedSessionKeychain = .shared,
        webKit: WebKitSessionCookieProvider = WebKitSessionCookieProvider()
    ) {
        self.keychain = keychain
        self.webKit = webKit
    }

    public func cookieHeader(for url: URL) async -> String? {
        if let fromKeychain = await keychain.cookieHeader(for: url), !fromKeychain.isEmpty {
            return fromKeychain
        }
        return await webKit.cookieHeader(for: url)
    }
}

public struct NativeCaptureChatOption: Identifiable, Hashable, Sendable {
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

public struct NativeCapturePendingAttachment: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let payload: CaptureAttachmentPayload
    public let systemImage: String

    public init(
        id: UUID = UUID(),
        payload: CaptureAttachmentPayload,
        systemImage: String = "paperclip"
    ) {
        self.id = id
        self.payload = payload
        self.systemImage = systemImage
    }
}

/// View model powering PA-351's zero-load native Quick Capture & voice memo sheet.
///
/// Reuses PA-338's `OfflineCaptureQueueStore` and `SharedCaptureHintsStore` (working
/// on `FreeDev` via local sandbox fallback and on `PaidRelease` via shared App Group),
/// and never waits for `WKWebView` to load or connect.
@MainActor
public final class NativeQuickCaptureViewModel: ObservableObject {
    @Published public var destination: CaptureDestination = .dailyNote
    @Published public var hosts: [SharedHostHint] = []
    @Published public var selectedHostID: String?
    @Published public var vaultsByHost: [String: [SharedVaultHint]] = [:]
    @Published public var selectedVaultID: String?
    /// Fetched strictly in memory when online; never persisted to disk.
    @Published public var liveChats: [NativeCaptureChatOption] = []
    @Published public var selectedChatID: String = ""

    @Published public var titleText: String = ""
    @Published public var urlText: String = ""
    @Published public var noteText: String = ""
    @Published public var attachments: [NativeCapturePendingAttachment] = []
    @Published public var isSubmitting = false
    @Published public var isOfflineHint = false
    @Published public var errorMessage: String?

    public let profile: ServerProfile?
    private let initialHostID: String?
    private let coordinator: SharedContainerCoordinator
    private let cookieProvider: SessionCookieProvider
    private let session: URLSession

    public init(
        profile: ServerProfile?,
        initialHostID: String? = nil,
        coordinator: SharedContainerCoordinator = .shared,
        cookieProvider: SessionCookieProvider = ZeroLoadSessionCookieProvider(),
        session: URLSession = .shared
    ) {
        self.profile = profile
        self.initialHostID = initialHostID
        self.coordinator = coordinator
        self.cookieProvider = cookieProvider
        self.session = session
        loadCachedHintsImmediately()
    }

    public var availableVaults: [SharedVaultHint] {
        let key = selectedHostID ?? SharedCaptureHints.defaultHostKey
        return vaultsByHost[key] ?? []
    }

    public var resolvedURLString: String? {
        if let explicit = SharePayloadExtractor.sanitizeHTTPURL(urlText) {
            return explicit
        }
        let extracted = SharePayloadExtractor.extract(texts: [noteText])
        return extracted.urlString
    }

    public var canSubmit: Bool {
        canSubmit(recordedMemo: nil, isRecordingVoiceMemo: false, isLocked: false)
    }

    public func canSubmit(hasVoiceMemo: Bool) -> Bool {
        let placeholderMemo: StagedVoiceMemo? = hasVoiceMemo
            ? StagedVoiceMemo(
                id: UUID(),
                fileURL: URL(fileURLWithPath: "/dev/null"),
                fileName: "voice-memo.m4a",
                durationSeconds: 1,
                byteCount: 1
            )
            : nil
        return canSubmit(recordedMemo: placeholderMemo, isRecordingVoiceMemo: false, isLocked: false)
    }

    public func submissionValidation(
        recordedMemo: StagedVoiceMemo?,
        isRecordingVoiceMemo: Bool,
        isLocked: Bool
    ) -> CaptureSubmissionValidation {
        let descriptors = makeStagedDescriptors(recordedMemo: recordedMemo)
        let input = CaptureSubmissionInput(
            destination: destination,
            isLocked: isLocked,
            hasServerProfile: profile != nil,
            hasVault: selectedVaultID != nil && !availableVaults.isEmpty,
            urlText: urlText,
            noteText: noteText,
            titleText: titleText,
            isExistingChat: destination == .pocketAgent && !selectedChatID.isEmpty,
            stagedAttachments: descriptors,
            isRecordingVoiceMemo: isRecordingVoiceMemo
        )
        return CaptureDestinationPolicy.validate(input)
    }

    public func canSubmit(
        recordedMemo: StagedVoiceMemo?,
        isRecordingVoiceMemo: Bool,
        isLocked: Bool
    ) -> Bool {
        guard !isSubmitting else { return false }
        return submissionValidation(
            recordedMemo: recordedMemo,
            isRecordingVoiceMemo: isRecordingVoiceMemo,
            isLocked: isLocked
        ).isReady
    }

    /// Surfaces an inline destination compatibility or input warning whenever the user
    /// has staged media or invalid input that blocks Save for the selected destination.
    public func inlineBlockingHint(
        recordedMemo: StagedVoiceMemo?,
        isRecordingVoiceMemo: Bool,
        isLocked: Bool
    ) -> String? {
        switch submissionValidation(
            recordedMemo: recordedMemo,
            isRecordingVoiceMemo: isRecordingVoiceMemo,
            isLocked: isLocked
        ) {
        case .ready:
            return nil
        case .blocked(let blocker):
            switch blocker {
            case .attachmentsUnsupportedByDestination,
                 .tooManyAttachments,
                 .attachmentTooLarge,
                 .invalidURLField:
                return blocker.userMessage
            case .locked, .noServerConfigured, .missingVault, .missingURLForClip, .emptyContent:
                return nil
            }
        }
    }

    public var remainingAttachmentSlots: Int {
        remainingAttachmentSlots(hasVoiceMemo: false)
    }

    public func remainingAttachmentSlots(hasVoiceMemo: Bool) -> Int {
        CaptureDestinationPolicy.remainingAttachmentSlots(
            stagedFileCount: attachments.count,
            hasVoiceMemo: hasVoiceMemo,
            destination: destination
        )
    }

    /// Clears all staged in-memory attachments and composer input (used on Cancel / App Lock).
    public func discardAllStagedContent() {
        attachments.removeAll()
        titleText = ""
        urlText = ""
        noteText = ""
        errorMessage = nil
    }

    private func makeStagedDescriptors(recordedMemo: StagedVoiceMemo?) -> [StagedCaptureAttachmentDescriptor] {
        var descriptors = attachments.map { item in
            StagedCaptureAttachmentDescriptor(
                id: item.id,
                kind: .file,
                fileName: item.payload.fileName,
                byteCount: item.payload.data.count
            )
        }
        if let memo = recordedMemo {
            descriptors.append(
                StagedCaptureAttachmentDescriptor(
                    id: memo.id,
                    kind: .voiceMemo,
                    fileName: memo.fileName,
                    byteCount: memo.byteCount
                )
            )
        }
        return descriptors
    }

    /// Populates hosts, vaults, and last destination synchronously from cached hints
    /// so the sheet renders immediately on cold start before `WKWebView` boots.
    private func loadCachedHintsImmediately() {
        guard let profile else { return }
        if let hints = coordinator.hintsStore.load(forProfileID: profile.id) {
            self.hosts = hints.hosts.filter(\.enabled)
            self.vaultsByHost = hints.vaultsByHost
            if profile.kind == .hub {
                if let initialHostID, hosts.contains(where: { $0.id == initialHostID }) {
                    self.selectedHostID = initialHostID
                } else {
                    self.selectedHostID = hints.lastHostID
                        ?? hosts.first(where: \.isDefault)?.id
                        ?? hosts.first?.id
                }
            } else {
                self.selectedHostID = nil
            }
            if let lastDest = hints.lastDestination, lastDest != .notesClip {
                self.destination = lastDest
            }
            let vaults = availableVaults
            self.selectedVaultID = vaults.first(where: { $0.id == hints.lastVaultID })?.id ?? vaults.first?.id
        } else if profile.kind == .hub, let initialHostID {
            self.selectedHostID = initialHostID
        }
    }

    public func refreshLiveMetadata() async {
        guard let profile,
              let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString),
              let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            isOfflineHint = true
            return
        }

        let redirectGuard = SameOriginRedirectDelegate(originGuard: originGuard)

        if profile.kind == .hub,
           let req = CaptureRequestBuilder.listHubHostsRequest(
               baseURLString: profile.urlString,
               cookieHeader: cookieHeader
           ) {
            do {
                let (data, resp) = try await session.data(for: req, delegate: redirectGuard)
                if !redirectGuard.didBlockCrossOriginRedirect,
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
                isOfflineHint = true
            }
        }

        await refreshVaultsAndChats(for: profile, originGuard: originGuard, cookieHeader: cookieHeader)
    }

    public func onHostChanged() {
        selectedVaultID = availableVaults.first?.id
        liveChats = []
        selectedChatID = ""
        guard let profile,
              let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return
        }
        Task { @MainActor in
            guard let cookie = await cookieProvider.cookieHeader(for: baseURL), !cookie.isEmpty else {
                return
            }
            await refreshVaultsAndChats(for: profile, originGuard: originGuard, cookieHeader: cookie)
        }
    }

    public func addAttachment(_ payload: CaptureAttachmentPayload, systemImage: String) {
        errorMessage = nil
        guard attachments.count < SharePayloadExtractor.maxAttachments else {
            errorMessage = "At most \(SharePayloadExtractor.maxAttachments) attachments can be added."
            return
        }
        guard payload.data.count <= SharePayloadExtractor.maxAttachmentBytes else {
            let maxMB = max(1, SharePayloadExtractor.maxAttachmentBytes / (1024 * 1024))
            errorMessage = "\"\(payload.fileName)\" exceeds the \(maxMB) MB upload limit."
            return
        }
        attachments.append(NativeCapturePendingAttachment(payload: payload, systemImage: systemImage))
    }

    public func removeAttachment(id: UUID) {
        attachments.removeAll { $0.id == id }
    }

    public func addDocumentScanResult(_ result: DocumentScanResultPayload) {
        guard result.status == "done" else { return }
        if result.outputFormat == .pdf,
           let b64 = result.pdfBase64,
           let data = Data(base64Encoded: b64),
           !data.isEmpty {
            let stamp = Self.filenameTimestamp()
            addAttachment(
                CaptureAttachmentPayload(
                    fileName: "scan-\(stamp).pdf",
                    mimeType: "application/pdf",
                    data: data
                ),
                systemImage: "doc.viewfinder"
            )
        } else if result.outputFormat == .jpeg, let pages = result.pages {
            let stamp = Self.filenameTimestamp()
            for (idx, page) in pages.enumerated() {
                guard remainingAttachmentSlots > 0,
                      let data = Data(base64Encoded: page.jpegBase64),
                      !data.isEmpty else { continue }
                let suffix = pages.count > 1 ? "-p\(idx + 1)" : ""
                addAttachment(
                    CaptureAttachmentPayload(
                        fileName: "scan-\(stamp)\(suffix).jpg",
                        mimeType: "image/jpeg",
                        data: data
                    ),
                    systemImage: "doc.viewfinder"
                )
            }
        }
    }

    /// Uploads immediately when online or enqueues into `OfflineCaptureQueueStore` when offline.
    /// Returns a concise confirmation toast message on success, or `nil` on error.
    public func submit(
        voiceRecorder: VoiceMemoRecorder,
        isLocked: Bool
    ) async -> String? {
        guard !isLocked else {
            errorMessage = CaptureSubmissionBlocker.locked.userMessage
            return nil
        }
        guard let profile else {
            errorMessage = CaptureSubmissionBlocker.noServerConfigured.userMessage
            return nil
        }

        // Only finalize an in-progress voice recording if the chosen destination can carry it;
        // otherwise leave the recording intact and surface the destination policy blocker.
        if voiceRecorder.isRecording && CaptureDestinationPolicy.supportsAttachments(destination) {
            voiceRecorder.stopRecording()
            if voiceRecorder.recordedMemo == nil, let recError = voiceRecorder.errorMessage {
                errorMessage = recError
                return nil
            }
        }

        let validation = submissionValidation(
            recordedMemo: voiceRecorder.recordedMemo,
            isRecordingVoiceMemo: voiceRecorder.isRecording,
            isLocked: isLocked
        )
        let plan: CaptureCommitPlan
        switch validation {
        case .blocked(let blocker):
            errorMessage = blocker.userMessage
            return nil
        case .ready(let validPlan):
            plan = validPlan
        }

        // Assemble ONLY the exact staged items listed in `plan` (never drop or silently ignore media).
        var payloadsToSend: [CaptureAttachmentPayload] = []
        if CaptureDestinationPolicy.supportsAttachments(plan.destination) {
            for item in attachments where plan.sentFileAttachmentIDs.contains(item.id) {
                payloadsToSend.append(item.payload)
            }
            if let sentMemoID = plan.sentVoiceMemoID {
                guard let memo = voiceRecorder.recordedMemo, memo.id == sentMemoID else {
                    errorMessage = "Recorded voice memo is no longer available."
                    return nil
                }
                do {
                    if let voicePayload = try voiceRecorder.loadAttachmentPayload() {
                        payloadsToSend.append(voicePayload)
                    } else {
                        errorMessage = "Recorded voice memo could not be read."
                        return nil
                    }
                } catch {
                    errorMessage = error.localizedDescription
                    return nil
                }
            }
        }

        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }

        persistPreferences(for: profile)

        let captureUUID = UUID()
        let captureID = "ios-\(captureUUID.uuidString.lowercased())"
        let hostID = profile.kind == .hub ? selectedHostID : nil
        let chatID = plan.destination == .pocketAgent && !selectedChatID.isEmpty ? selectedChatID : nil

        let transport = URLSessionCaptureTransport(session: session, cookieProvider: cookieProvider)
        let result = await transport.send(
            profile: profile,
            hostID: hostID,
            vaultID: plan.destination.requiresVault ? selectedVaultID : nil,
            plannerChatID: chatID,
            destination: plan.destination,
            captureID: captureID,
            urlString: plan.urlString,
            text: plan.bodyText,
            title: plan.title,
            attachments: payloadsToSend
        )

        switch result {
        case .succeeded:
            applyPostCommitCleanup(
                CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .delivered),
                voiceRecorder: voiceRecorder
            )
            return plan.destination.shortSuccessToast

        case .deduplicated:
            applyPostCommitCleanup(
                CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .delivered),
                voiceRecorder: voiceRecorder
            )
            return plan.destination == .notesClip ? "Already clipped in Notes" : "Already saved"

        case .connectivityFailure(_, let progress), .retryable(_, let progress), .needsAuth(let progress):
            let isNeedsAuth: Bool
            if case .needsAuth = result {
                isNeedsAuth = true
            } else {
                isNeedsAuth = false
            }
            let queuedAttachments = payloadsToSend.enumerated().map { idx, att in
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
            let draft = CaptureDraft(
                id: captureUUID,
                captureID: captureID,
                profileID: profile.id,
                hostID: hostID,
                vaultID: plan.destination.requiresVault ? selectedVaultID : nil,
                plannerChatID: progress.resolvedPlannerChatID ?? chatID,
                destination: plan.destination,
                urlString: plan.urlString,
                text: plan.bodyText,
                title: plan.title,
                attachments: queuedAttachments,
                originSerialized: profile.origin?.serialized,
                serverLabel: profile.name
            )
            switch coordinator.queueStore.enqueue(draft) {
            case .enqueued:
                applyPostCommitCleanup(
                    CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .queuedOffline),
                    voiceRecorder: voiceRecorder
                )
                coordinator.refreshPendingCounts()
                return isNeedsAuth
                    ? "Saved offline — sign in to sync"
                    : "Saved offline — will send when online"
            case .deduplicated:
                applyPostCommitCleanup(
                    CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .queuedOffline),
                    voiceRecorder: voiceRecorder
                )
                coordinator.refreshPendingCounts()
                return "Already queued offline"
            case .rejected(let reason):
                _ = CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .failed)
                errorMessage = reason.errorDescription ?? "Could not queue capture offline."
                return nil
            }

        case .permanentFailure(let message):
            _ = CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .failed)
            errorMessage = message
            return nil
        }
    }

    private func applyPostCommitCleanup(
        _ cleanup: CapturePostCommitCleanup,
        voiceRecorder: VoiceMemoRecorder
    ) {
        if !cleanup.fileAttachmentIDsToRemove.isEmpty {
            attachments.removeAll { cleanup.fileAttachmentIDsToRemove.contains($0.id) }
        }
        if let memoID = cleanup.voiceMemoIDToCleanup {
            voiceRecorder.cleanupCommittedMemo(id: memoID)
        }
    }

    private func refreshVaultsAndChats(
        for profile: ServerProfile,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async {
        let redirectGuard = SameOriginRedirectDelegate(originGuard: originGuard)
        let hostForReq = profile.kind == .hub ? selectedHostID : nil
        if let vReq = CaptureRequestBuilder.listVaultsRequest(
            baseURLString: profile.urlString,
            hostID: hostForReq,
            cookieHeader: cookieHeader
        ) {
            do {
                let (data, resp) = try await session.data(for: vReq, delegate: redirectGuard)
                if !redirectGuard.didBlockCrossOriginRedirect,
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
                        persistPreferences(for: profile)
                    }
                }
            } catch {
                isOfflineHint = true
            }
        }

        if let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
           let chatsURL = URL(string: "\(normalized)\(CaptureRequestBuilder.hostPrefix(for: hostForReq))/api/planner/chats"),
           originGuard.isSameOriginNavigation(url: chatsURL) {
            var req = URLRequest(url: chatsURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
            req.httpMethod = "GET"
            req.httpShouldHandleCookies = false
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
            if let (data, resp) = try? await session.data(for: req, delegate: redirectGuard),
               !redirectGuard.didBlockCrossOriginRedirect,
               let http = resp as? HTTPURLResponse,
               (200...299).contains(http.statusCode) {
                struct ChatRow: Decodable { let id: String; let title: String?; let workspaceName: String? }
                struct Env: Decodable { let chats: [ChatRow] }
                if let parsed = try? JSONDecoder().decode(Env.self, from: data) {
                    liveChats = parsed.chats.prefix(15).map { row in
                        let label = row.title?.trimmingCharacters(in: .whitespacesAndNewlines)
                        let fallback = row.workspaceName ?? "Pocket Agent Chat"
                        return NativeCaptureChatOption(
                            id: row.id,
                            label: (label?.isEmpty == false ? label! : fallback)
                        )
                    }
                }
            }
        }
    }

    private func persistPreferences(for profile: ServerProfile) {
        var hints = coordinator.hintsStore.load(forProfileID: profile.id)
            ?? SharedCaptureHints(profileID: profile.id)
        hints.hosts = hosts
        hints.vaultsByHost = vaultsByHost
        hints.lastHostID = selectedHostID
        hints.lastVaultID = selectedVaultID
        if destination != .notesClip {
            hints.lastDestination = destination
        }
        hints.updatedAt = Date()
        try? coordinator.hintsStore.save(hints)
    }

    private static func filenameTimestamp() -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return formatter.string(from: Date())
    }
}

/// Zero-load native frosted-glass Quick Capture & Voice Memo composer (PA-351).
///
/// Launchable instantly from the Bottom Dock `+`, Action Button / Shortcut,
/// offline banner, or `pocketagent://native-capture` before `WKWebView` boots.
public struct NativeQuickCaptureView: View {
    @ObservedObject private var appLock: AppLockManager
    @StateObject private var viewModel: NativeQuickCaptureViewModel
    @StateObject private var voiceRecorder = VoiceMemoRecorder()
    @StateObject private var speechRecognizer = OnDeviceSpeechRecognizer()

    @State private var dictationBaseText: String = ""
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showingCameraPicker = false
    @State private var showingDocumentScanner = false
    @State private var showingSummarySheet = false
    @State private var didAttemptAutoScan = false
    @FocusState private var isBodyFocused: Bool
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared

    public let autoLaunchDocumentScanner: Bool
    public let onCancel: () -> Void
    public let onCompleted: (String) -> Void
    public let onOpenMeetingRecorder: (() -> Void)?

    public init(
        profile: ServerProfile?,
        initialHostID: String? = nil,
        appLock: AppLockManager,
        autoLaunchDocumentScanner: Bool = false,
        onCancel: @escaping () -> Void,
        onCompleted: @escaping (String) -> Void,
        onOpenMeetingRecorder: (() -> Void)? = nil
    ) {
        self.appLock = appLock
        self.autoLaunchDocumentScanner = autoLaunchDocumentScanner
        _viewModel = StateObject(
            wrappedValue: NativeQuickCaptureViewModel(
                profile: profile,
                initialHostID: initialHostID
            )
        )
        self.onCancel = onCancel
        self.onCompleted = onCompleted
        self.onOpenMeetingRecorder = onOpenMeetingRecorder
    }

    private var hasActiveOrStagedVoiceMemo: Bool {
        voiceRecorder.recordedMemo != nil || voiceRecorder.isRecording
    }

    private var canSubmitNow: Bool {
        viewModel.canSubmit(
            recordedMemo: voiceRecorder.recordedMemo,
            isRecordingVoiceMemo: voiceRecorder.isRecording,
            isLocked: appLock.isLocked
        )
    }

    private var inlineBlockingHint: String? {
        viewModel.inlineBlockingHint(
            recordedMemo: voiceRecorder.recordedMemo,
            isRecordingVoiceMemo: voiceRecorder.isRecording,
            isLocked: appLock.isLocked
        )
    }

    private var remainingSlotsNow: Int {
        viewModel.remainingAttachmentSlots(hasVoiceMemo: hasActiveOrStagedVoiceMemo)
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    headerCard
                    destinationCard
                    if let hint = inlineBlockingHint {
                        Label(hint, systemImage: "exclamationmark.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.warn)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(PocketTheme.warn.opacity(0.1), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .accessibilityIdentifier("quickCapture.destinationHint")
                    }
                    composerCard
                    dictationCard
                    if summaryManager.shouldShowAction(isLocked: appLock.isLocked),
                       viewModel.noteText.trimmingCharacters(in: .whitespacesAndNewlines).count >= OnDeviceSummaryConfig.minInputChars {
                        Button {
                            guard summaryManager.summarize(
                                rawText: viewModel.noteText,
                                kind: .voiceNote,
                                sourceTitle: viewModel.titleText.isEmpty ? "Captured Voice Note" : viewModel.titleText,
                                isLocked: appLock.isLocked
                            ) else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            showingSummarySheet = true
                        } label: {
                            Label("Summarize Note On Device", systemImage: "sparkles")
                                .font(.subheadline.weight(.semibold))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                        }
                        .buttonStyle(.bordered)
                        .tint(PocketTheme.accent)
                        .disabled(appLock.isLocked)
                        .accessibilityIdentifier("quickCapture.summarizeNoteButton")
                    }
                    voiceMemoCard
                    attachmentToolbar
                    if !viewModel.attachments.isEmpty {
                        attachmentsCard
                    }
                    if let error = viewModel.errorMessage ?? voiceRecorder.errorMessage ?? speechRecognizer.errorMessage {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.danger)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(PocketTheme.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .accessibilityIdentifier("quickCapture.errorBanner")
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Color.clear)
            .navigationTitle("Quick Capture")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        speechRecognizer.cancel()
                        voiceRecorder.discardRecording()
                        viewModel.discardAllStagedContent()
                        onCancel()
                    }
                    .disabled(viewModel.isSubmitting)
                    .accessibilityIdentifier("quickCapture.cancelButton")
                }
                ToolbarItem(placement: .confirmationAction) {
                    if viewModel.isSubmitting {
                        ProgressView()
                    } else {
                        Button(viewModel.destination == .pocketAgent ? "Send" : "Save") {
                            submitCapture()
                        }
                        .fontWeight(.semibold)
                        .foregroundStyle(canSubmitNow ? PocketTheme.accent : PocketTheme.textDim)
                        .disabled(!canSubmitNow)
                        .accessibilityIdentifier("quickCapture.submitButton")
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(.ultraThinMaterial)
        .preferredColorScheme(.light)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("quickCapture.sheet")
        .task {
            speechRecognizer.onTranscriptChanged = { recognized, _ in
                guard !appLock.isLocked else { return }
                viewModel.noteText = OnDeviceSpeechPolicy.mergeDictatedText(
                    base: dictationBaseText,
                    dictated: recognized
                )
            }
            if autoLaunchDocumentScanner && !didAttemptAutoScan && !appLock.isLocked {
                didAttemptAutoScan = true
                if DocumentScannerPresenter.isSupportedOnCurrentDevice {
                    showingDocumentScanner = true
                }
            }
            await viewModel.refreshLiveMetadata()
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                showingCameraPicker = false
                showingDocumentScanner = false
                showingSummarySheet = false
                summaryManager.clearAll()
                speechRecognizer.handleAppLock()
                voiceRecorder.discardRecording()
                viewModel.discardAllStagedContent()
                onCancel()
            }
        }
        .onChange(of: selectedPhotoItems) { _, items in
            guard !items.isEmpty else { return }
            let picked = items
            selectedPhotoItems = []
            Task { @MainActor in
                await importPhotoItems(picked)
            }
        }
        .onDisappear {
            if appLock.isLocked || (!showingCameraPicker && !showingDocumentScanner) {
                speechRecognizer.cancel()
                voiceRecorder.discardRecording()
                viewModel.discardAllStagedContent()
            }
        }
        .sheet(isPresented: $showingCameraPicker) {
            CameraPhotoPicker(
                onPicked: { image in
                    showingCameraPicker = false
                    attachCameraImage(image)
                },
                onCancel: {
                    showingCameraPicker = false
                }
            )
            .ignoresSafeArea()
        }
        .sheet(
            isPresented: Binding(
                get: { showingSummarySheet && !appLock.isLocked },
                set: { showingSummarySheet = appLock.isLocked ? false : $0 }
            )
        ) {
            OnDeviceSummarySheet(
                manager: summaryManager,
                appLock: appLock,
                onDismiss: {
                    showingSummarySheet = false
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        #if canImport(VisionKit)
        .fullScreenCover(isPresented: $showingDocumentScanner) {
            DocumentScannerView(
                request: DocumentScanRequest(
                    requestId: "qc_\(UUID().uuidString.prefix(8))",
                    outputFormat: .pdf,
                    maxPages: 12
                ),
                onComplete: { result in
                    showingDocumentScanner = false
                    viewModel.addDocumentScanResult(result)
                }
            )
            .ignoresSafeArea()
        }
        #endif
    }

    @ViewBuilder
    private var headerCard: some View {
        if let profile = viewModel.profile {
            HStack(spacing: 8) {
                Image(systemName: profile.kind == .hub ? "server.rack" : "desktopcomputer")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                Text(profile.name)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)
                if let badge = HostColorTagResolver.resolveBadge(
                    for: profile,
                    hostID: viewModel.selectedHostID
                ) {
                    HostColorBadgePill(badge: badge, compact: true)
                }
                Spacer()
                if viewModel.isOfflineHint {
                    Label("Offline Queue", systemImage: "icloud.slash")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.warn)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(PocketTheme.warn.opacity(0.12), in: Capsule())
                        .accessibilityIdentifier("quickCapture.offlineBadge")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .pocketGlassSurface(in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
    }

    private var destinationCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(CaptureDestination.allCases) { dest in
                        let isSelected = viewModel.destination == dest
                        Button {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            viewModel.destination = dest
                        } label: {
                            Label(dest.displayName, systemImage: dest.systemImage)
                                .font(.caption.weight(.semibold))
                                .padding(.horizontal, 11)
                                .padding(.vertical, 7)
                                .foregroundStyle(isSelected ? .white : PocketTheme.text)
                                .background(
                                    isSelected ? PocketTheme.accent : PocketTheme.elevated.opacity(0.8),
                                    in: Capsule()
                                )
                                .overlay(
                                    Capsule()
                                        .stroke(isSelected ? Color.clear : PocketTheme.border, lineWidth: 0.75)
                                )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("quickCapture.dest.\(dest.rawValue)")
                    }
                }
            }

            HStack(spacing: 10) {
                if viewModel.profile?.kind == .hub && viewModel.hosts.count > 1 {
                    Menu {
                        ForEach(viewModel.hosts) { host in
                            Button(host.label) {
                                viewModel.selectedHostID = host.id
                                viewModel.onHostChanged()
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "server.rack")
                            Text(viewModel.hosts.first(where: { $0.id == viewModel.selectedHostID })?.label ?? "Host")
                                .lineLimit(1)
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.caption2)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PocketTheme.text)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(PocketTheme.elevated.opacity(0.85), in: Capsule())
                    }
                }

                if viewModel.destination.requiresVault {
                    if viewModel.availableVaults.isEmpty {
                        Text("No cached Notes vaults — connect online once.")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    } else {
                        Menu {
                            ForEach(viewModel.availableVaults) { vault in
                                Button(vault.name) {
                                    viewModel.selectedVaultID = vault.id
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "book.closed")
                                Text(viewModel.availableVaults.first(where: { $0.id == viewModel.selectedVaultID })?.name ?? "Vault")
                                    .lineLimit(1)
                                Image(systemName: "chevron.up.chevron.down")
                                    .font(.caption2)
                            }
                            .font(.caption.weight(.medium))
                            .foregroundStyle(PocketTheme.text)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(PocketTheme.elevated.opacity(0.85), in: Capsule())
                        }
                        .accessibilityIdentifier("quickCapture.vaultPicker")
                    }
                } else {
                    Menu {
                        Button("New Pocket Agent chat") {
                            viewModel.selectedChatID = ""
                        }
                        ForEach(viewModel.liveChats) { chat in
                            Button(chat.label) {
                                viewModel.selectedChatID = chat.id
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "sparkles")
                            Text(
                                viewModel.liveChats.first(where: { $0.id == viewModel.selectedChatID })?.label
                                    ?? "New Pocket Agent chat"
                            )
                            .lineLimit(1)
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.caption2)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PocketTheme.text)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(PocketTheme.elevated.opacity(0.85), in: Capsule())
                    }
                    .accessibilityIdentifier("quickCapture.chatPicker")
                }

                Spacer(minLength: 0)
            }
        }
        .padding(12)
        .pocketGlassSurface(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private var composerCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            if viewModel.destination == .notesClip
                || !viewModel.urlText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "link")
                        .foregroundStyle(PocketTheme.textDim)
                    TextField("https://example.com/article", text: $viewModel.urlText)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.subheadline)
                        .accessibilityIdentifier("quickCapture.urlField")
                }
                .padding(.bottom, 4)
                Divider()
            }

            if CaptureDestinationPolicy.supportsDedicatedTitle(
                viewModel.destination,
                isExistingChat: viewModel.destination == .pocketAgent && !viewModel.selectedChatID.isEmpty
            ) || !viewModel.titleText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                TextField("Title (optional)", text: $viewModel.titleText)
                    .font(.subheadline.weight(.medium))
                    .accessibilityIdentifier("quickCapture.titleField")
                Divider()
            }

            TextField(
                viewModel.destination == .pocketAgent
                    ? "Ask Pocket Agent or paste a URL…"
                    : (viewModel.destination == .notesClip ? "Add a clip note (optional)…" : "Capture a thought, note, or URL…"),
                text: $viewModel.noteText,
                axis: .vertical
            )
            .font(.body)
            .lineLimit(3...8)
            .focused($isBodyFocused)
            .accessibilityIdentifier("quickCapture.bodyField")
        }
        .padding(12)
        .pocketGlassSurface(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    @ViewBuilder
    private var dictationCard: some View {
        if speechRecognizer.isListening {
            HStack(spacing: 10) {
                Circle()
                    .fill(PocketTheme.danger)
                    .frame(width: 9, height: 9)

                VStack(alignment: .leading, spacing: 2) {
                    Text(speechRecognizer.isOnDeviceActive ? "Offline Dictation (On-Device)" : "Apple Cloud Dictation")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                    Text(speechRecognizer.activeDisclosureBanner ?? "Speaking directly into note text…")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(2)
                }

                Spacer(minLength: 4)

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    speechRecognizer.stop()
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                        .frame(width: 30, height: 30)
                        .background(PocketTheme.danger, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Stop dictation")
                .accessibilityIdentifier("quickCapture.dictateStopButton")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .pocketGlassSurface(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .accessibilityIdentifier("quickCapture.dictationBar")
        } else if let disclosure = speechRecognizer.cloudDisclosureMessage {
            VStack(alignment: .leading, spacing: 8) {
                Label(disclosure, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.warn)
                HStack(spacing: 12) {
                    Button("Use Apple Dictation Anyway") {
                        dictationBaseText = viewModel.noteText
                        Task {
                            await speechRecognizer.start(isLocked: appLock.isLocked, allowCloudFallback: true)
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("quickCapture.dictateCloudConfirmButton")

                    Button("Cancel") {
                        speechRecognizer.dismissCloudDisclosure()
                    }
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .buttonStyle(.plain)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(PocketTheme.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .accessibilityIdentifier("quickCapture.cloudDisclosureBanner")
        }
    }

    @ViewBuilder
    private var voiceMemoCard: some View {
        if voiceRecorder.isRecording {
            HStack(spacing: 12) {
                Circle()
                    .fill(PocketTheme.danger)
                    .frame(width: 10, height: 10)

                Text(voiceRecorder.formattedElapsed)
                    .font(.subheadline.monospacedDigit().weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .accessibilityIdentifier("quickCapture.voiceElapsed")

                HStack(alignment: .center, spacing: 2.5) {
                    ForEach(Array(voiceRecorder.meterSamples.enumerated()), id: \.offset) { _, level in
                        Capsule()
                            .fill(PocketTheme.danger.opacity(0.85))
                            .frame(width: 3, height: max(4, CGFloat(level) * 24))
                    }
                }
                .frame(height: 26)
                .frame(maxWidth: .infinity, alignment: .leading)

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    voiceRecorder.discardRecording()
                } label: {
                    Image(systemName: "trash")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Discard voice memo")
                .accessibilityIdentifier("quickCapture.voiceDiscardButton")

                Button {
                    HapticsManager.shared.trigger(.medium, isLocked: appLock.isLocked)
                    voiceRecorder.stopRecording()
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                        .frame(width: 32, height: 32)
                        .background(PocketTheme.danger, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Stop voice memo")
                .accessibilityIdentifier("quickCapture.voiceStopButton")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .pocketGlassSurface(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .accessibilityIdentifier("quickCapture.voiceRecordingBar")
        } else if let memo = voiceRecorder.recordedMemo {
            HStack(spacing: 10) {
                Image(systemName: "waveform.circle.fill")
                    .font(.title3)
                    .foregroundStyle(PocketTheme.accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text(memo.fileName)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(1)
                    Text("\(VoiceMemoLevelNormalizer.formatDuration(memo.durationSeconds)) · \(ByteCountFormatter.string(fromByteCount: Int64(memo.byteCount), countStyle: .file))")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
                Spacer()
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    voiceRecorder.discardRecording()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(PocketTheme.textDim)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Remove voice memo")
                .accessibilityIdentifier("quickCapture.voiceRemoveButton")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .pocketGlassSurface(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .accessibilityIdentifier("quickCapture.voiceMemoChip")
        }
    }

    private var attachmentToolbar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if OnDeviceSpeechRecognizer.isFrameworkSupported {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        if speechRecognizer.isListening {
                            speechRecognizer.stop()
                        } else {
                            if voiceRecorder.isRecording {
                                voiceRecorder.stopRecording()
                            }
                            dictationBaseText = viewModel.noteText
                            Task {
                                await speechRecognizer.start(isLocked: appLock.isLocked, allowCloudFallback: false)
                            }
                        }
                    } label: {
                        Label(
                            speechRecognizer.isListening ? "Stop" : "Dictate",
                            systemImage: speechRecognizer.isListening ? "waveform.circle.fill" : "waveform.badge.mic"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(speechRecognizer.isListening ? PocketTheme.danger : PocketTheme.accent)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 8)
                        .pocketGlassSurface(in: Capsule(), interactive: true)
                    }
                    .buttonStyle(.plain)
                    .disabled(viewModel.isSubmitting || appLock.isLocked || voiceRecorder.isRecording || speechRecognizer.isRequestingPermission)
                    .accessibilityLabel(speechRecognizer.isListening ? "Stop offline dictation" : "Dictate text offline")
                    .accessibilityIdentifier("quickCapture.dictateButton")
                }

                Button {
                    HapticsManager.shared.trigger(.medium, isLocked: appLock.isLocked)
                    if voiceRecorder.isRecording {
                        voiceRecorder.stopRecording()
                    } else {
                        if speechRecognizer.isListening {
                            speechRecognizer.stop()
                        }
                        Task { await voiceRecorder.startRecording(isLocked: appLock.isLocked) }
                    }
                } label: {
                    Label(
                        voiceRecorder.isRecording ? "Stop" : "Voice",
                        systemImage: voiceRecorder.isRecording ? "stop.circle.fill" : "mic.fill"
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(voiceRecorder.isRecording ? PocketTheme.danger : PocketTheme.accent)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 8)
                    .pocketGlassSurface(in: Capsule(), interactive: true)
                }
                .buttonStyle(.plain)
                .disabled(!CaptureDestinationPolicy.supportsAttachments(viewModel.destination) || viewModel.isSubmitting || appLock.isLocked || speechRecognizer.isListening)
                .accessibilityIdentifier("quickCapture.voiceButton")

                if let onOpenMeetingRecorder {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        speechRecognizer.cancel()
                        voiceRecorder.discardRecording()
                        onOpenMeetingRecorder()
                    } label: {
                        Label("Meeting", systemImage: "record.circle")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.danger)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 8)
                            .pocketGlassSurface(in: Capsule(), interactive: true)
                    }
                    .buttonStyle(.plain)
                    .disabled(viewModel.isSubmitting || appLock.isLocked)
                    .accessibilityLabel("Open background Meeting Recorder")
                    .accessibilityIdentifier("quickCapture.meetingRecorderButton")
                }

                PhotosPicker(
                    selection: $selectedPhotoItems,
                    maxSelectionCount: max(1, remainingSlotsNow),
                    matching: .images
                ) {
                    Label("Photo", systemImage: "photo")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 8)
                        .background(.ultraThinMaterial, in: Capsule())
                        .overlay(
                            Capsule()
                                .stroke(PocketTheme.border, lineWidth: 0.75)
                        )
                }
                .disabled(!CaptureDestinationPolicy.supportsAttachments(viewModel.destination) || remainingSlotsNow == 0 || viewModel.isSubmitting || appLock.isLocked)
                .accessibilityIdentifier("quickCapture.photoButton")

                if UIImagePickerController.isSourceTypeAvailable(.camera) {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        showingCameraPicker = true
                    } label: {
                        Label("Camera", systemImage: "camera")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 8)
                            .pocketGlassSurface(in: Capsule(), interactive: true)
                    }
                    .buttonStyle(.plain)
                    .disabled(!CaptureDestinationPolicy.supportsAttachments(viewModel.destination) || remainingSlotsNow == 0 || viewModel.isSubmitting || appLock.isLocked)
                    .accessibilityIdentifier("quickCapture.cameraButton")
                }

                if DocumentScannerPresenter.isSupportedOnCurrentDevice {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        showingDocumentScanner = true
                    } label: {
                        Label("Scan", systemImage: "doc.viewfinder")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 8)
                            .pocketGlassSurface(in: Capsule(), interactive: true)
                    }
                    .buttonStyle(.plain)
                    .disabled(!CaptureDestinationPolicy.supportsAttachments(viewModel.destination) || remainingSlotsNow == 0 || viewModel.isSubmitting || appLock.isLocked)
                    .accessibilityIdentifier("quickCapture.scanButton")
                }

                Spacer(minLength: 0)
            }
        }
    }

    private var attachmentsCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(viewModel.attachments) { item in
                HStack(spacing: 10) {
                    Image(systemName: item.systemImage)
                        .foregroundStyle(PocketTheme.accent)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(item.payload.fileName)
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(1)
                        Text(ByteCountFormatter.string(fromByteCount: Int64(item.payload.data.count), countStyle: .file))
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    Spacer()
                    Button {
                        viewModel.removeAttachment(id: item.id)
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Remove \(item.payload.fileName)")
                }
            }
        }
        .padding(12)
        .pocketGlassSurface(in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func submitCapture() {
        speechRecognizer.stop()
        Task { @MainActor in
            if let confirmation = await viewModel.submit(
                voiceRecorder: voiceRecorder,
                isLocked: appLock.isLocked
            ) {
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                onCompleted(confirmation)
            } else {
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
            }
        }
    }

    private func attachCameraImage(_ image: UIImage) {
        guard let data = image.jpegData(compressionQuality: 0.85) else { return }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let name = "photo-\(formatter.string(from: Date())).jpg"
        viewModel.addAttachment(
            CaptureAttachmentPayload(fileName: name, mimeType: "image/jpeg", data: data),
            systemImage: "camera"
        )
    }

    private func importPhotoItems(_ items: [PhotosPickerItem]) async {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let stamp = formatter.string(from: Date())

        for (index, item) in items.enumerated() {
            guard remainingSlotsNow > 0 else { break }
            if let raw = try? await item.loadTransferable(type: Data.self), !raw.isEmpty {
                let isPNG = raw.prefix(4) == Data([0x89, 0x50, 0x4E, 0x47])
                let mime = isPNG ? "image/png" : "image/jpeg"
                let ext = isPNG ? "png" : "jpg"
                let suffix = items.count > 1 ? "-\(index + 1)" : ""
                viewModel.addAttachment(
                    CaptureAttachmentPayload(
                        fileName: "photo-\(stamp)\(suffix).\(ext)",
                        mimeType: mime,
                        data: raw
                    ),
                    systemImage: "photo"
                )
            }
        }
    }
}

private struct CameraPhotoPicker: UIViewControllerRepresentable {
    let onPicked: (UIImage) -> Void
    let onCancel: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPicked: onPicked, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onPicked: (UIImage) -> Void
        let onCancel: () -> Void

        init(onPicked: @escaping (UIImage) -> Void, onCancel: @escaping () -> Void) {
            self.onPicked = onPicked
            self.onCancel = onCancel
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCancel()
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            if let image = info[.originalImage] as? UIImage {
                onPicked(image)
            } else {
                onCancel()
            }
        }
    }
}
#endif
