#if canImport(UIKit)
import Combine
import Foundation
import PhotosUI
import PocketAgentCore
import SwiftUI
import UIKit

// MARK: - Wide iPad Shared Chat Host (PA-444)

/// Hosts the shared `MacNativeChatView` inside regular-width iPad windows (`IPadWideShellView`),
/// preserving every existing iPad chat capability alongside full Mac chat parity:
/// - Centered readable column, grouped tool calls, neutral approval cards, `AskUserQuestion` form.
/// - Single-layer glass back panel behind pinned prompts (PA-438 exception + fallbacks).
/// - Floating composer with `+` attach menu (Photos, Camera, Files, Document Scan, Live Text OCR,
///   Voice Mode), always-visible approval mode, model & effort picker, on-device dictation, Send/Stop.
/// - Latest button, in-place resume, slash commands, inline images, changed files with undo,
///   `@` file mentions, sandboxed offline Mermaid & KaTeX math, Page Watch rows, prompt queue,
///   draft recovery, and opt-in on-device summaries.
/// - Strictly memory-only; immediately wipes transient state, cancels dictation/capture sheets,
///   and purges image/rich-renderer caches on App Lock, logout, and server switch.
public struct IPadSharedChatHostView: View {
    @ObservedObject public var chatStore: NativeChatStore
    @ObservedObject public var usageStore: NativeUsageStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject public var scrollMemory: NativeChatScrollMemory
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared

    @StateObject private var speechRecognizer = OnDeviceSpeechRecognizer()
    @StateObject private var dictationBridge = ChatDictationBridge(
        isSupported: OnDeviceSpeechRecognizer.isFrameworkSupported
    )
    @State private var dictationCancellables: Set<AnyCancellable> = []

    public let profile: ServerProfile
    public let target: FastPathTargetSelection
    public let isManagedByTabPool: Bool
    public let isTabBarVisible: Bool
    public let initialScrollState: MacTabScrollState?
    public let onScrollStateChanged: ((MacTabScrollState) -> Void)?
    public let onDraftDidBecomeNonEmpty: (() -> Void)?
    public let shouldKeepStreamOnDisappear: () -> Bool
    public let externalCopyTranscriptToken: Int
    public let externalExportTranscriptToken: Int
    public let externalSummarizeToken: Int
    public let onOpenFullWebView: (String) -> Void
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onRequestStopSession: (() -> Void)?
    public let onOpenInspectorInfo: (() -> Void)?
    public let onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)?
    public let onOpenArtifacts: (() -> Void)?
    public let onRequestNewSession: ((String?, String?) -> Void)?
    public let onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)?
    public let onOpenVoiceMode: () -> Void
    public let onToast: (NativeToastPayload) -> Void
    public let onApprovalResolved: ((String) -> Void)?
    public let onTurnCompleted: (() -> Void)?

    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showingPhotoPicker = false
    @State private var showingCameraPicker = false
    @State private var showingDocumentScanner = false
    @State private var showingLiveTextScanner = false
    @State private var showingLocalSummarySheet = false
    @State private var memoryWipeSequence: UInt64 = 0
    @State private var fileAttachmentTask: Task<Void, Never>?

    private let cookieProvider: SessionCookieProvider = ZeroLoadSessionCookieProvider()

    public init(
        chatStore: NativeChatStore,
        usageStore: NativeUsageStore,
        appLock: AppLockManager,
        scrollMemory: NativeChatScrollMemory,
        profile: ServerProfile,
        target: FastPathTargetSelection,
        isManagedByTabPool: Bool = false,
        isTabBarVisible: Bool = false,
        initialScrollState: MacTabScrollState? = nil,
        onScrollStateChanged: ((MacTabScrollState) -> Void)? = nil,
        onDraftDidBecomeNonEmpty: (() -> Void)? = nil,
        shouldKeepStreamOnDisappear: @escaping () -> Bool,
        externalCopyTranscriptToken: Int = 0,
        externalExportTranscriptToken: Int = 0,
        externalSummarizeToken: Int = 0,
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onRequestStopSession: (() -> Void)? = nil,
        onOpenInspectorInfo: (() -> Void)? = nil,
        onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)? = nil,
        onOpenArtifacts: (() -> Void)? = nil,
        onRequestNewSession: ((String?, String?) -> Void)? = nil,
        onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)? = nil,
        onOpenVoiceMode: @escaping () -> Void,
        onToast: @escaping (NativeToastPayload) -> Void,
        onApprovalResolved: ((String) -> Void)? = nil,
        onTurnCompleted: (() -> Void)? = nil
    ) {
        self.chatStore = chatStore
        self.usageStore = usageStore
        self.appLock = appLock
        self.scrollMemory = scrollMemory
        self.profile = profile
        self.target = target
        self.isManagedByTabPool = isManagedByTabPool
        self.isTabBarVisible = isTabBarVisible
        self.initialScrollState = initialScrollState
        self.onScrollStateChanged = onScrollStateChanged
        self.onDraftDidBecomeNonEmpty = onDraftDidBecomeNonEmpty
        self.shouldKeepStreamOnDisappear = shouldKeepStreamOnDisappear
        self.externalCopyTranscriptToken = externalCopyTranscriptToken
        self.externalExportTranscriptToken = externalExportTranscriptToken
        self.externalSummarizeToken = externalSummarizeToken
        self.onOpenFullWebView = onOpenFullWebView
        self.onOpenBrowser = onOpenBrowser
        self.onRequestStopSession = onRequestStopSession
        self.onOpenInspectorInfo = onOpenInspectorInfo
        self.onOpenChangedFileInInspector = onOpenChangedFileInInspector
        self.onOpenArtifacts = onOpenArtifacts
        self.onRequestNewSession = onRequestNewSession
        self.onSessionResumed = onSessionResumed
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onToast = onToast
        self.onApprovalResolved = onApprovalResolved
        self.onTurnCompleted = onTurnCompleted
    }

    public var body: some View {
        MacNativeChatView(
            chatStore: chatStore,
            usageStore: usageStore,
            dictation: dictationBridge,
            profile: profile,
            target: target,
            isLocked: appLock.isLocked,
            memoryWipeSequence: memoryWipeSequence,
            authLogoutSequence: 0,
            cookieProvider: cookieProvider,
            isManagedByTabPool: isManagedByTabPool,
            isTabBarVisible: isTabBarVisible,
            shouldKeepStreamOnDisappear: shouldKeepStreamOnDisappear,
            initialScrollState: initialScrollState ?? scrollMemory.tabScrollState(for: target.id),
            onScrollStateChanged: { nextScroll in
                scrollMemory.save(tabScrollState: nextScroll, for: target.id)
                onScrollStateChanged?(nextScroll)
            },
            onDraftDidBecomeNonEmpty: onDraftDidBecomeNonEmpty,
            customAttachButton: { isDisabled, remainingSlots in
                AnyView(attachMenuButton(isDisabled: isDisabled, remainingSlots: remainingSlots))
            },
            onOpenFullWebView: onOpenFullWebView,
            onOpenBrowser: onOpenBrowser,
            onRequestStopSession: onRequestStopSession,
            onOpenInspectorInfo: onOpenInspectorInfo,
            onOpenChangedFileInInspector: onOpenChangedFileInInspector,
            onOpenArtifacts: onOpenArtifacts,
            onRequestNewSession: onRequestNewSession,
            onSessionResumed: onSessionResumed,
            onToast: onToast,
            onApprovalResolved: onApprovalResolved,
            onTurnCompleted: onTurnCompleted
        )
        .onAppear {
            bindDictationIfNeeded()
        }
        .onDisappear {
            fileAttachmentTask?.cancel()
            fileAttachmentTask = nil
            speechRecognizer.stop()
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                cancelAllCaptureSheetsAndWipe()
            }
        }
        .onChange(of: profile.id) { _, _ in
            cancelAllCaptureSheetsAndWipe()
        }
        .onChange(of: externalCopyTranscriptToken) { _, newValue in
            guard newValue > 0, !appLock.isLocked else { return }
            copyTranscriptAsMarkdown()
        }
        .onChange(of: externalExportTranscriptToken) { _, newValue in
            guard newValue > 0, !appLock.isLocked else { return }
            exportTranscriptAsMarkdown()
        }
        .onChange(of: externalSummarizeToken) { _, newValue in
            guard newValue > 0, !appLock.isLocked else { return }
            triggerConversationSummary()
        }
        .photosPicker(
            isPresented: Binding(
                get: { showingPhotoPicker && !appLock.isLocked },
                set: { showingPhotoPicker = appLock.isLocked ? false : $0 }
            ),
            selection: $selectedPhotoItems,
            maxSelectionCount: max(1, SharePayloadExtractor.maxAttachments - chatStore.stagedAttachments.count),
            matching: .images
        )
        .onChange(of: selectedPhotoItems) { _, items in
            guard !items.isEmpty, !appLock.isLocked else { return }
            Task { @MainActor in
                await importPhotoItems(items)
                selectedPhotoItems = []
            }
        }
        .fullScreenCover(
            isPresented: Binding(
                get: { showingCameraPicker && !appLock.isLocked },
                set: { showingCameraPicker = appLock.isLocked ? false : $0 }
            )
        ) {
            IPadChatCameraPicker(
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
                get: { showingLocalSummarySheet && !appLock.isLocked },
                set: { showingLocalSummarySheet = appLock.isLocked ? false : $0 }
            )
        ) {
            OnDeviceSummarySheet(
                manager: summaryManager,
                appLock: appLock,
                onDismiss: {
                    showingLocalSummarySheet = false
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        #if canImport(VisionKit)
        .fullScreenCover(
            isPresented: Binding(
                get: { showingDocumentScanner && !appLock.isLocked },
                set: { showingDocumentScanner = appLock.isLocked ? false : $0 }
            )
        ) {
            DocumentScannerView(
                request: DocumentScanRequest(
                    requestId: "ipad_chat_\(UUID().uuidString.prefix(8))",
                    outputFormat: .pdf,
                    maxPages: 12
                ),
                onComplete: { result in
                    showingDocumentScanner = false
                    attachDocumentScan(result)
                }
            )
            .ignoresSafeArea()
        }
        .fullScreenCover(
            isPresented: Binding(
                get: { showingLiveTextScanner && !appLock.isLocked },
                set: { showingLiveTextScanner = appLock.isLocked ? false : $0 }
            )
        ) {
            LiveTextScannerView(
                request: LiveTextScanRequest(
                    requestId: "ipad_chat_lt_\(UUID().uuidString.prefix(8))",
                    mode: .all
                ),
                onComplete: { result in
                    showingLiveTextScanner = false
                    if result.status == "done", let scanned = result.text, !scanned.isEmpty {
                        chatStore.appendCapturedText(scanned)
                        HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                    }
                }
            )
            .ignoresSafeArea()
        }
        #endif
    }

    // MARK: - Touch-Sized "+" Attach Menu (Photos, Camera, Files, Scan, Live Text, Voice)

    private func attachMenuButton(isDisabled: Bool, remainingSlots: Int) -> some View {
        Menu {
            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                showingPhotoPicker = true
            } label: {
                Label("Photo Library", systemImage: "photo.on.rectangle")
            }

            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    showingCameraPicker = true
                } label: {
                    Label("Take Photo", systemImage: "camera")
                }
            }

            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                presentFilePicker(remainingSlots: remainingSlots)
            } label: {
                Label("Choose Files…", systemImage: "doc")
            }

            if DocumentScannerPresenter.isSupportedOnCurrentDevice {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    showingDocumentScanner = true
                } label: {
                    Label("Scan Document", systemImage: "doc.viewfinder")
                }
            }

            if LiveTextScannerPresenter.isSupportedOnCurrentDevice {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    showingLiveTextScanner = true
                } label: {
                    Label("Live Text OCR", systemImage: "text.viewfinder")
                }
            }

            Divider()

            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                onOpenVoiceMode()
            } label: {
                Label("Full-Screen Voice Mode", systemImage: "waveform.circle")
            }
        } label: {
            Image(systemName: "plus")
                .font(.title3.weight(.medium))
                .foregroundStyle(isDisabled ? ChatPlatformColors.tertiaryLabel : Color.secondary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.highlight, in: Circle())
        .disabled(isDisabled)
        .accessibilityLabel("Attach photos, files, scan document, Live Text OCR, or Voice Mode")
        .accessibilityIdentifier("macNativeChat.attachButton")
    }

    // MARK: - Dictation Binding

    private func bindDictationIfNeeded() {
        guard dictationCancellables.isEmpty else { return }
        speechRecognizer.$transcript
            .dropFirst()
            .sink { [weak dictationBridge, weak speechRecognizer] text in
                guard speechRecognizer?.isListening == true else { return }
                dictationBridge?.onTranscriptUpdate?(text)
            }
            .store(in: &dictationCancellables)
        dictationBridge.configure(
            isSupported: OnDeviceSpeechRecognizer.isFrameworkSupported,
            start: { [weak speechRecognizer, weak appLock] allowCloud in
                let locked = appLock?.isLocked ?? true
                guard !locked else { return }
                HapticsManager.shared.trigger(.selection, isLocked: locked)
                await speechRecognizer?.start(isLocked: locked, allowCloudFallback: allowCloud)
            },
            stop: { [weak speechRecognizer] in
                speechRecognizer?.stop()
            },
            cancel: { [weak speechRecognizer] in
                speechRecognizer?.stop()
            },
            dismissCloudDisclosure: { [weak speechRecognizer] in
                speechRecognizer?.dismissCloudDisclosure()
            }
        )
        speechRecognizer.$isListening
            .sink { [weak dictationBridge] value in
                dictationBridge?.isListening = value
            }
            .store(in: &dictationCancellables)
        speechRecognizer.$cloudDisclosureMessage
            .sink { [weak dictationBridge] value in
                dictationBridge?.cloudDisclosureMessage = value
            }
            .store(in: &dictationCancellables)
        speechRecognizer.$errorMessage
            .sink { [weak dictationBridge] value in
                dictationBridge?.errorMessage = value
            }
            .store(in: &dictationCancellables)
    }

    // MARK: - Toolbar Actions (Copy/Export Markdown & On-Device Summary)

    private func copyTranscriptAsMarkdown() {
        guard !appLock.isLocked else { return }
        let markdown = NativeChatTranscriptExporter.toMarkdown(
            title: target.displayTitle,
            timeline: chatStore.timeline,
            compactionSummaries: chatStore.compactionDetailsByID,
            commandOutputIDs: chatStore.commandOutputIDs,
            pageDeltaIDs: Set(chatStore.pageDeltasByID.keys)
        )
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            onToast(NativeToastPayload(kind: .info, message: "Nothing to copy yet."))
            return
        }
        if ChatPlatformClipboard.copy(markdown) {
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            onToast(NativeToastPayload(kind: .clipboard, message: "Copied conversation as Markdown"))
        }
    }

    private func exportTranscriptAsMarkdown() {
        guard !appLock.isLocked else { return }
        let markdown = NativeChatTranscriptExporter.toMarkdown(
            title: target.displayTitle,
            timeline: chatStore.timeline,
            compactionSummaries: chatStore.compactionDetailsByID,
            commandOutputIDs: chatStore.commandOutputIDs,
            pageDeltaIDs: Set(chatStore.pageDeltasByID.keys)
        )
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            onToast(NativeToastPayload(kind: .info, message: "Nothing to export yet."))
            return
        }
        let suggested = FilenameSanitizer.sanitize(
            NativeChatTranscriptExporter.suggestedFilename(
                title: target.displayTitle,
                customArg: nil
            )
        )
        ChatPlatformFilePanels.presentSaveMarkdown(
            suggestedFilename: suggested,
            markdown: markdown,
            isLockedProvider: { appLock.isLocked },
            onResult: { result in
                switch result {
                case .success(let filename):
                    onToast(NativeToastPayload(kind: .success, message: "Exported \(filename)"))
                case .failure(let error):
                    onToast(NativeToastPayload(kind: .info, message: "Export failed: \(error.localizedDescription)"))
                }
            }
        )
    }

    private func triggerConversationSummary() {
        guard summaryManager.shouldShowAction(isLocked: appLock.isLocked) else { return }
        let markdown = NativeChatTranscriptExporter.toMarkdown(
            title: target.displayTitle,
            timeline: chatStore.timeline,
            compactionSummaries: chatStore.compactionDetailsByID,
            commandOutputIDs: chatStore.commandOutputIDs,
            pageDeltaIDs: Set(chatStore.pageDeltasByID.keys)
        )
        guard !markdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            onToast(NativeToastPayload(kind: .info, message: "Nothing to summarize yet."))
            return
        }
        guard summaryManager.summarize(
            rawText: markdown,
            kind: .voiceNote,
            sourceTitle: target.displayTitle,
            isLocked: appLock.isLocked
        ) else {
            return
        }
        showingLocalSummarySheet = true
    }

    // MARK: - Media & File Attachment Helpers (Strictly In Memory)

    private func cancelAllCaptureSheetsAndWipe() {
        fileAttachmentTask?.cancel()
        fileAttachmentTask = nil
        speechRecognizer.stop()
        showingPhotoPicker = false
        showingCameraPicker = false
        showingDocumentScanner = false
        showingLiveTextScanner = false
        showingLocalSummarySheet = false
        selectedPhotoItems = []
        ChatPlatformFilePanels.wipeAllTemporaryFiles()
        memoryWipeSequence &+= 1
    }

    private func presentFilePicker(remainingSlots: Int) {
        guard !appLock.isLocked, remainingSlots > 0 else { return }
        ChatPlatformFilePanels.presentOpenFiles(
            remaining: remainingSlots,
            isLockedProvider: { appLock.isLocked },
            onPicked: { urls in
                guard !urls.isEmpty else { return }
                guard !appLock.isLocked else {
                    ChatPlatformFilePanels.deleteTemporaryPickedCopies(urls)
                    return
                }
                let selected = Array(urls.prefix(remainingSlots))
                let overflow = Array(urls.dropFirst(remainingSlots))
                if !overflow.isEmpty {
                    ChatPlatformFilePanels.deleteTemporaryPickedCopies(overflow)
                }
                let truncatedCount = overflow.count
                fileAttachmentTask?.cancel()
                fileAttachmentTask = Task { @MainActor in
                    defer { fileAttachmentTask = nil }
                    let loaded = await Task.detached(priority: .userInitiated) {
                        selected.map { Self.readFileAttachment(url: $0) }
                    }.value
                    guard !Task.isCancelled, !appLock.isLocked else { return }
                    var firstWarning: String?
                    for result in loaded {
                        switch result {
                        case .success(let attachment):
                            chatStore.addAttachment(attachment)
                        case .failure(let error):
                            if firstWarning == nil {
                                firstWarning = error.localizedDescription
                            }
                        }
                    }
                    if firstWarning == nil && truncatedCount > 0 {
                        firstWarning = "Only the first \(SharePayloadExtractor.maxAttachments) attachments can be staged at once."
                    }
                    if let firstWarning {
                        onToast(NativeToastPayload(kind: .info, message: firstWarning))
                    }
                }
            }
        )
    }

    nonisolated static func readFileAttachment(url: URL) -> Result<NativeChatComposerAttachment, Error> {
        let accessed = url.startAccessingSecurityScopedResource()
        defer {
            if accessed { url.stopAccessingSecurityScopedResource() }
            // Delete the `asCopy: true` sandbox temporary copy immediately after reading
            // bytes into RAM — on both success and failure — so attachments stay memory-only.
            ChatPlatformFilePanels.cleanupTemporaryPickedFile(at: url)
        }
        do {
            let values = try url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .contentTypeKey])
            if let isRegular = values.isRegularFile, !isRegular {
                return .failure(NSError(
                    domain: "IPadSharedChatHost",
                    code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "\(url.lastPathComponent) is not a regular file."]
                ))
            }
            if let fileSize = values.fileSize, fileSize > SharePayloadExtractor.maxAttachmentBytes {
                let limitMB = SharePayloadExtractor.maxAttachmentBytes / (1024 * 1024)
                return .failure(NSError(
                    domain: "IPadSharedChatHost",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "\(url.lastPathComponent) exceeds the \(limitMB) MB attachment limit."]
                ))
            }
            let data = try Data(contentsOf: url)
            guard !data.isEmpty else {
                return .failure(NSError(
                    domain: "IPadSharedChatHost",
                    code: 3,
                    userInfo: [NSLocalizedDescriptionKey: "\(url.lastPathComponent) is empty."]
                ))
            }
            guard data.count <= SharePayloadExtractor.maxAttachmentBytes else {
                let limitMB = SharePayloadExtractor.maxAttachmentBytes / (1024 * 1024)
                return .failure(NSError(
                    domain: "IPadSharedChatHost",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "\(url.lastPathComponent) exceeds the \(limitMB) MB attachment limit."]
                ))
            }
            let mime = values.contentType?.preferredMIMEType ?? "application/octet-stream"
            let icon: String = mime.hasPrefix("image/") ? "photo" : (mime == "application/pdf" ? "doc.richtext" : "doc")
            return .success(NativeChatComposerAttachment(
                fileName: FilenameSanitizer.sanitize(url.lastPathComponent),
                mimeType: mime,
                data: data,
                systemImage: icon
            ))
        } catch {
            return .failure(error)
        }
    }

    private func attachCameraImage(_ image: UIImage) {
        guard !appLock.isLocked, let data = image.jpegData(compressionQuality: 0.85) else { return }
        chatStore.addAttachment(NativeChatComposerAttachment(
            fileName: "photo-\(Self.stamp()).jpg",
            mimeType: "image/jpeg",
            data: data,
            systemImage: "camera"
        ))
    }

    private func attachDocumentScan(_ result: DocumentScanResultPayload) {
        guard !appLock.isLocked, result.status == "done" else { return }
        if result.outputFormat == .pdf,
           let b64 = result.pdfBase64,
           let data = Data(base64Encoded: b64),
           !data.isEmpty {
            chatStore.addAttachment(NativeChatComposerAttachment(
                fileName: "scan-\(Self.stamp()).pdf",
                mimeType: "application/pdf",
                data: data,
                systemImage: "doc.viewfinder"
            ))
        } else if result.outputFormat == .jpeg, let pages = result.pages {
            let stamp = Self.stamp()
            for (idx, page) in pages.enumerated() {
                guard let data = Data(base64Encoded: page.jpegBase64), !data.isEmpty else { continue }
                let suffix = pages.count > 1 ? "-p\(idx + 1)" : ""
                chatStore.addAttachment(NativeChatComposerAttachment(
                    fileName: "scan-\(stamp)\(suffix).jpg",
                    mimeType: "image/jpeg",
                    data: data,
                    systemImage: "doc.viewfinder"
                ))
            }
        }
    }

    private func importPhotoItems(_ items: [PhotosPickerItem]) async {
        let stamp = Self.stamp()
        for (idx, item) in items.enumerated() {
            guard !appLock.isLocked else { return }
            if let raw = try? await item.loadTransferable(type: Data.self), !raw.isEmpty {
                let isPNG = raw.prefix(4) == Data([0x89, 0x50, 0x4E, 0x47])
                let mime = isPNG ? "image/png" : "image/jpeg"
                let ext = isPNG ? "png" : "jpg"
                let suffix = items.count > 1 ? "-\(idx + 1)" : ""
                chatStore.addAttachment(NativeChatComposerAttachment(
                    fileName: "photo-\(stamp)\(suffix).\(ext)",
                    mimeType: mime,
                    data: raw,
                    systemImage: "photo"
                ))
            }
        }
    }

    private static func stamp() -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(secondsFromGMT: 0)
        f.dateFormat = "yyyyMMdd-HHmmss"
        return f.string(from: Date())
    }
}

private struct IPadChatCameraPicker: UIViewControllerRepresentable {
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
