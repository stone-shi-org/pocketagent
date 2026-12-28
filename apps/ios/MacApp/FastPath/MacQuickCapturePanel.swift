#if os(macOS)
import AppKit
import AVFoundation
import Foundation
import PocketAgentCore
#if canImport(Speech)
import Speech
#endif
import SwiftUI

// MARK: - Translucent Floating NSPanel (Above Full-Screen Apps / IDEs)

/// Borderless translucent `NSPanel` that floats above full-screen apps and Spaces
/// without stealing the active workspace, while accepting immediate keyboard focus.
@MainActor
final class FloatingTranslucentPanel: NSPanel {
    var onEscapeDismiss: (() -> Void)?

    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.titled, .closable, .fullSizeContentView, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        titleVisibility = .hidden
        titlebarAppearsTransparent = true
        standardWindowButton(.closeButton)?.isHidden = true
        standardWindowButton(.miniaturizeButton)?.isHidden = true
        standardWindowButton(.zoomButton)?.isHidden = true

        isFloatingPanel = true
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        isMovableByWindowBackground = true
        hidesOnDeactivate = false
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        onEscapeDismiss?()
    }
}

/// Hosts any SwiftUI view inside a rounded translucent `NSVisualEffectView` (`hudWindow`).
@MainActor
private func makeTranslucentHostingView<Content: View>(rootView: Content, size: NSSize) -> NSView {
    let effectView = NSVisualEffectView(frame: NSRect(origin: .zero, size: size))
    effectView.material = .hudWindow
    effectView.blendingMode = .behindWindow
    effectView.state = .active
    effectView.wantsLayer = true
    effectView.layer?.cornerRadius = 16
    effectView.layer?.masksToBounds = true
    effectView.autoresizingMask = [.width, .height]

    let hosting = NSHostingView(rootView: rootView)
    hosting.frame = effectView.bounds
    hosting.autoresizingMask = [.width, .height]
    effectView.addSubview(hosting)
    return effectView
}

@MainActor
private func centerPanelUpperThird(_ panel: NSPanel) {
    let screen = NSScreen.main ?? NSScreen.screens.first
    guard let visible = screen?.visibleFrame else {
        panel.center()
        return
    }
    let size = panel.frame.size
    let x = visible.midX - (size.width / 2)
    let y = visible.minY + (visible.height * 0.62) - (size.height / 2)
    panel.setFrameOrigin(NSPoint(x: round(x), y: round(y)))
}

// MARK: - macOS Voice Memo Recorder (AVAudioRecorder + VoiceMemoStagingStore)

@MainActor
final class MacVoiceMemoRecorder: ObservableObject {
    @Published private(set) var isRecording = false
    @Published private(set) var elapsedSeconds: TimeInterval = 0
    @Published private(set) var normalizedLevel: Double = 0
    @Published private(set) var recordedMemo: StagedVoiceMemo?
    @Published var errorMessage: String?

    private let stagingStore: VoiceMemoStagingStore
    private let audioLeaseID = UUID()
    private var recorder: AVAudioRecorder?
    private var activeRecordingID: UUID?
    private var activeRecordingURL: URL?
    private var activeDisplayFileName: String?
    private var meterTask: Task<Void, Never>?

    init(stagingStore: VoiceMemoStagingStore) {
        self.stagingStore = stagingStore
    }

    deinit {
        let leaseID = audioLeaseID
        Task { @MainActor in
            MacAudioCoordinator.shared.releaseMicLease(for: leaseID)
        }
    }

    func startRecording() async {
        guard !isRecording else { return }
        errorMessage = nil

        let granted = await MacAudioCoordinator.requestMicrophonePermission()
        guard granted else {
            errorMessage = "Microphone access is required to record a voice memo."
            return
        }

        let leaseResult = MacAudioCoordinator.shared.acquireMicLease(
            for: audioLeaseID,
            owner: .voiceMemo
        )
        guard leaseResult.isAcquired else {
            if case .busy(let owner) = leaseResult {
                errorMessage = OnDeviceSpeechBlockReason.micBusy(owner).userMessage
            } else {
                errorMessage = "Microphone is currently in use."
            }
            return
        }

        discardRecording(releaseLease: false)

        do {
            let target = try stagingStore.prepareRecordingTarget()
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                AVSampleRateKey: VoiceMemoLimits.sampleRate,
                AVNumberOfChannelsKey: VoiceMemoLimits.channelCount,
                AVEncoderBitRateKey: VoiceMemoLimits.bitRate,
                AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
            ]
            let avRecorder = try AVAudioRecorder(url: target.fileURL, settings: settings)
            avRecorder.isMeteringEnabled = true
            guard avRecorder.record() else {
                stagingStore.cleanup(fileURL: target.fileURL)
                MacAudioCoordinator.shared.releaseMicLease(for: audioLeaseID)
                errorMessage = "Could not start microphone recording."
                return
            }

            self.recorder = avRecorder
            self.activeRecordingID = target.id
            self.activeRecordingURL = target.fileURL
            self.activeDisplayFileName = target.fileName
            self.elapsedSeconds = 0
            self.normalizedLevel = 0
            self.isRecording = true

            meterTask = Task { @MainActor [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(80))
                    guard let self, let rec = self.recorder, self.isRecording else { break }
                    rec.updateMeters()
                    self.elapsedSeconds = rec.currentTime
                    self.normalizedLevel = VoiceMemoLevelNormalizer.normalize(
                        averagePowerDecibels: rec.averagePower(forChannel: 0)
                    )
                    if rec.currentTime >= VoiceMemoLimits.maxDurationSeconds {
                        self.stopRecording()
                        break
                    }
                }
            }
        } catch {
            MacAudioCoordinator.shared.releaseMicLease(for: audioLeaseID)
            errorMessage = "Could not start recording: \(error.localizedDescription)"
        }
    }

    func stopRecording() {
        meterTask?.cancel()
        meterTask = nil

        guard isRecording, let avRecorder = recorder else {
            isRecording = false
            MacAudioCoordinator.shared.releaseMicLease(for: audioLeaseID)
            return
        }
        let duration = max(elapsedSeconds, avRecorder.currentTime)
        avRecorder.stop()
        self.recorder = nil
        self.isRecording = false
        self.normalizedLevel = 0
        MacAudioCoordinator.shared.releaseMicLease(for: audioLeaseID)

        guard let id = activeRecordingID,
              let fileURL = activeRecordingURL,
              let fileName = activeDisplayFileName else {
            return
        }
        activeRecordingID = nil
        activeRecordingURL = nil
        activeDisplayFileName = nil

        do {
            recordedMemo = try stagingStore.finalizeRecording(
                id: id,
                fileURL: fileURL,
                fileName: fileName,
                durationSeconds: duration
            )
        } catch {
            errorMessage = error.localizedDescription
            recordedMemo = nil
        }
    }

    func loadAttachmentPayload() throws -> CaptureAttachmentPayload? {
        guard let memo = recordedMemo else { return nil }
        return try stagingStore.readAttachmentPayload(for: memo)
    }

    func cleanupCommittedMemo(id: UUID) {
        if let memo = recordedMemo, memo.id == id {
            stagingStore.cleanup(memo: memo)
            recordedMemo = nil
        }
    }

    func discardRecording(releaseLease: Bool = true) {
        meterTask?.cancel()
        meterTask = nil
        if let avRecorder = recorder {
            avRecorder.stop()
            recorder = nil
        }
        if releaseLease {
            MacAudioCoordinator.shared.releaseMicLease(for: audioLeaseID)
        }
        if let activeURL = activeRecordingURL {
            stagingStore.cleanup(fileURL: activeURL)
        }
        if let memo = recordedMemo {
            stagingStore.cleanup(memo: memo)
        }
        activeRecordingID = nil
        activeRecordingURL = nil
        activeDisplayFileName = nil
        recordedMemo = nil
        isRecording = false
        elapsedSeconds = 0
        normalizedLevel = 0
    }
}

// MARK: - macOS On-Device Dictation (Preferring requiresOnDeviceRecognition)

#if canImport(Speech)
private final class MacSpeechAudioTapBox: @unchecked Sendable {
    private let request: SFSpeechAudioBufferRecognitionRequest

    init(request: SFSpeechAudioBufferRecognitionRequest) {
        self.request = request
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        request.append(buffer)
    }
}
#endif

@MainActor
final class MacSpeechDictationController: ObservableObject {
    @Published private(set) var isListening = false
    @Published private(set) var transcript = ""
    @Published var cloudDisclosureMessage: String?
    @Published var errorMessage: String?

    var onTranscriptUpdate: ((String) -> Void)?

    private let audioLeaseID = UUID()
    private var generation: UInt64 = 0
    #if canImport(Speech)
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    #endif

    deinit {
        let leaseID = audioLeaseID
        Task { @MainActor in
            MacAudioCoordinator.shared.releaseMicLease(for: leaseID)
        }
    }

    func start(allowCloudFallback: Bool = false) async {
        guard !isListening else { return }
        errorMessage = nil
        cloudDisclosureMessage = nil

        #if canImport(Speech)
        generation &+= 1
        let activeGen = generation

        let granted = await Self.requestPermissions()
        guard generation == activeGen else { return }
        guard granted else {
            errorMessage = "Speech recognition and microphone permissions are required to dictate."
            return
        }

        guard let recognizer = SFSpeechRecognizer(locale: .current)
            ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
              recognizer.isAvailable else {
            errorMessage = OnDeviceSpeechBlockReason.recognizerUnavailable.userMessage
            return
        }

        let supportsOnDevice = recognizer.supportsOnDeviceRecognition
        if !supportsOnDevice && !allowCloudFallback {
            cloudDisclosureMessage = OnDeviceSpeechLimits.cloudDisclosureMessage
            return
        }

        let leaseResult = MacAudioCoordinator.shared.acquireMicLease(
            for: audioLeaseID,
            owner: .onDeviceDictation
        )
        guard leaseResult.isAcquired else {
            if case .busy(let owner) = leaseResult {
                errorMessage = OnDeviceSpeechBlockReason.micBusy(owner).userMessage
            } else {
                errorMessage = "Microphone is currently in use."
            }
            return
        }

        do {
            teardown(releaseLease: false)
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            request.requiresOnDeviceRecognition = supportsOnDevice
            request.addsPunctuation = true

            let engine = AVAudioEngine()
            let inputNode = engine.inputNode
            let format = inputNode.outputFormat(forBus: 0)
            let box = MacSpeechAudioTapBox(request: request)
            Self.installTap(on: inputNode, format: format, box: box)
            engine.prepare()
            try engine.start()

            self.audioEngine = engine
            self.recognitionRequest = request
            self.transcript = ""
            self.isListening = true

            self.recognitionTask = Self.startTask(recognizer: recognizer, request: request) { [weak self] text, isFinal, err in
                Task { @MainActor [weak self] in
                    guard let self, self.generation == activeGen else { return }
                    if let text {
                        let sanitized = OnDeviceSpeechPolicy.sanitizeTranscript(text)
                        self.transcript = sanitized
                        self.onTranscriptUpdate?(sanitized)
                    }
                    if isFinal || err != nil {
                        self.stop()
                    }
                }
            }
        } catch {
            teardown(releaseLease: true)
            isListening = false
            errorMessage = "Could not start dictation: \(error.localizedDescription)"
        }
        #else
        errorMessage = OnDeviceSpeechBlockReason.frameworkUnavailable.userMessage
        #endif
    }

    func stop() {
        generation &+= 1
        teardown(releaseLease: true)
        isListening = false
    }

    func cancel() {
        generation &+= 1
        teardown(releaseLease: true)
        isListening = false
        transcript = ""
        cloudDisclosureMessage = nil
        errorMessage = nil
    }

    private func teardown(releaseLease: Bool) {
        #if canImport(Speech)
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest = nil
        if let engine = audioEngine {
            if engine.isRunning { engine.stop() }
            engine.inputNode.removeTap(onBus: 0)
            audioEngine = nil
        }
        #endif
        if releaseLease {
            MacAudioCoordinator.shared.releaseMicLease(for: audioLeaseID)
        }
    }

    #if canImport(Speech)
    private nonisolated static func installTap(
        on inputNode: AVAudioInputNode,
        format: AVAudioFormat,
        box: MacSpeechAudioTapBox
    ) {
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            box.append(buffer)
        }
    }

    private nonisolated static func startTask(
        recognizer: SFSpeechRecognizer,
        request: SFSpeechAudioBufferRecognitionRequest,
        onResult: @escaping @Sendable (String?, Bool, String?) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            onResult(
                result?.bestTranscription.formattedString,
                result?.isFinal ?? false,
                error?.localizedDescription
            )
        }
    }

    private nonisolated static func requestPermissions() async -> Bool {
        let speechStatus = await withCheckedContinuation { (cont: CheckedContinuation<SFSpeechRecognizerAuthorizationStatus, Never>) in
            SFSpeechRecognizer.requestAuthorization { cont.resume(returning: $0) }
        }
        guard speechStatus == .authorized else { return false }

        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            return true
        case .denied, .restricted:
            return false
        case .notDetermined:
            return await withCheckedContinuation { cont in
                AVCaptureDevice.requestAccess(for: .audio) { cont.resume(returning: $0) }
            }
        @unknown default:
            return false
        }
    }
    #endif
}

// MARK: - Quick Capture ViewModel & Floating Panel Controller

public struct MacPendingAttachment: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let payload: CaptureAttachmentPayload
    public let systemImage: String

    public init(id: UUID = UUID(), payload: CaptureAttachmentPayload, systemImage: String) {
        self.id = id
        self.payload = payload
        self.systemImage = systemImage
    }
}

@MainActor
final class MacQuickCaptureViewModel: ObservableObject {
    @Published var destination: CaptureDestination = .dailyNote
    @Published var hosts: [SharedHostHint] = []
    @Published var selectedHostID: String?
    @Published var vaultsByHost: [String: [SharedVaultHint]] = [:]
    @Published var selectedVaultID: String?
    @Published var titleText: String = ""
    @Published var urlText: String = ""
    @Published var noteText: String = ""
    @Published var attachments: [MacPendingAttachment] = []
    @Published var isSubmitting = false
    @Published var statusBanner: String?
    @Published var errorMessage: String?

    let appState: MacAppState
    let voiceRecorder: MacVoiceMemoRecorder
    let dictation: MacSpeechDictationController
    private var dictationBaseText = ""

    init(appState: MacAppState) {
        self.appState = appState
        self.voiceRecorder = MacVoiceMemoRecorder(stagingStore: appState.voiceMemoStagingStore)
        self.dictation = MacSpeechDictationController()
        self.dictation.onTranscriptUpdate = { [weak self] text in
            guard let self else { return }
            let prefix = self.dictationBaseText.trimmingCharacters(in: .whitespacesAndNewlines)
            if prefix.isEmpty {
                self.noteText = text
            } else {
                self.noteText = "\(prefix)\n\(text)"
            }
        }
        loadCachedHints()
    }

    var availableVaults: [SharedVaultHint] {
        let key = selectedHostID ?? SharedCaptureHints.defaultHostKey
        return vaultsByHost[key] ?? []
    }

    func prepareForPresentation(
        prefillHostID: String? = nil,
        prefillVaultID: String? = nil,
        prefillDestination: CaptureDestination? = nil,
        prefillText: String? = nil,
        prefillURL: String? = nil
    ) {
        errorMessage = nil
        statusBanner = nil
        loadCachedHints()
        applyPrefill(hostID: prefillHostID, vaultID: prefillVaultID, destination: prefillDestination)
        if let prefillURL, !prefillURL.isEmpty {
            urlText = prefillURL
        }
        if let prefillText, !prefillText.isEmpty {
            noteText = prefillText
        }
        Task { @MainActor in
            if let profile = appState.serverStore.activeProfile {
                await appState.refreshCaptureHints(for: profile)
                loadCachedHints()
                applyPrefill(hostID: prefillHostID, vaultID: prefillVaultID, destination: prefillDestination)
            }
        }
    }

    private func applyPrefill(
        hostID: String?,
        vaultID: String?,
        destination: CaptureDestination?
    ) {
        if let destination {
            self.destination = destination
        }
        if let hostID, appState.serverStore.activeProfile?.kind == .hub,
           hosts.contains(where: { $0.id == hostID }) {
            selectedHostID = hostID
        }
        if let vaultID, availableVaults.contains(where: { $0.id == vaultID }) {
            selectedVaultID = vaultID
        }
    }

    func loadCachedHints() {
        guard let profile = appState.serverStore.activeProfile,
              let hints = appState.hintsStore.load(forProfileID: profile.id) else {
            return
        }
        hosts = hints.hosts.filter(\.enabled)
        vaultsByHost = hints.vaultsByHost
        if profile.kind == .hub {
            if selectedHostID == nil || !hosts.contains(where: { $0.id == selectedHostID }) {
                selectedHostID = hints.lastHostID
                    ?? hosts.first(where: \.isDefault)?.id
                    ?? hosts.first?.id
            }
        } else {
            selectedHostID = nil
        }
        if let lastDest = hints.lastDestination {
            destination = lastDest
        }
        let vaults = availableVaults
        if selectedVaultID == nil || !vaults.contains(where: { $0.id == selectedVaultID }) {
            selectedVaultID = vaults.first(where: { $0.id == hints.lastVaultID })?.id ?? vaults.first?.id
        }
    }

    func toggleDictation(allowCloudFallback: Bool = false) {
        if dictation.isListening {
            dictation.stop()
        } else {
            if voiceRecorder.isRecording {
                voiceRecorder.stopRecording()
            }
            dictationBaseText = noteText
            Task { @MainActor in
                await dictation.start(allowCloudFallback: allowCloudFallback)
            }
        }
    }

    /// Reads URL, screenshot/image, or plain text from `NSPasteboard.general`.
    func pasteFromClipboard() {
        errorMessage = nil
        let pb = NSPasteboard.general

        // 1. Check for screenshot / image data first.
        if let pngData = pb.data(forType: .png), !pngData.isEmpty {
            addScreenshotData(pngData)
            return
        }
        if let tiffData = pb.data(forType: .tiff),
           let rep = NSBitmapImageRep(data: tiffData),
           let pngData = rep.representation(using: .png, properties: [:]),
           !pngData.isEmpty {
            addScreenshotData(pngData)
            return
        }

        // 2. Check for URL or plain text.
        var urls: [String] = []
        if let urlStr = pb.string(forType: .URL), !urlStr.isEmpty {
            urls.append(urlStr)
        }
        let texts = pb.string(forType: .string).map { [$0] } ?? []
        let extracted = SharePayloadExtractor.extract(urls: urls, texts: texts)

        if let safeURL = extracted.urlString {
            urlText = safeURL
            if attachments.isEmpty && voiceRecorder.recordedMemo == nil && noteText.isEmpty {
                destination = .notesClip
            }
        }
        if !extracted.text.isEmpty {
            if noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                noteText = extracted.text
            } else {
                noteText += "\n\n\(extracted.text)"
            }
        }
        if extracted.isEmpty {
            statusBanner = "Clipboard has no text, URL, or screenshot."
        } else {
            statusBanner = "Pasted from clipboard."
        }
    }

    private func addScreenshotData(_ pngData: Data) {
        guard attachments.count < SharePayloadExtractor.maxAttachments else {
            errorMessage = "At most \(SharePayloadExtractor.maxAttachments) attachments can be attached."
            return
        }
        guard pngData.count <= SharePayloadExtractor.maxAttachmentBytes else {
            errorMessage = "Clipboard image exceeds the 20 MB upload limit."
            return
        }
        let stamp = Self.timestampString()
        let payload = CaptureAttachmentPayload(
            fileName: "screenshot-\(stamp).png",
            mimeType: "image/png",
            data: pngData
        )
        attachments.append(MacPendingAttachment(payload: payload, systemImage: "photo"))
        if destination == .notesClip {
            destination = .dailyNote
        }
        statusBanner = "Attached screenshot from clipboard."
    }

    func removeAttachment(id: UUID) {
        attachments.removeAll { $0.id == id }
    }

    func cleanupOnDismiss() {
        dictation.cancel()
        voiceRecorder.discardRecording()
        attachments.removeAll()
        titleText = ""
        urlText = ""
        noteText = ""
        errorMessage = nil
        statusBanner = nil
    }

    func validationState() -> CaptureSubmissionValidation {
        var descriptors = attachments.map {
            StagedCaptureAttachmentDescriptor(
                id: $0.id,
                kind: .file,
                fileName: $0.payload.fileName,
                byteCount: $0.payload.data.count
            )
        }
        if let memo = voiceRecorder.recordedMemo {
            descriptors.append(StagedCaptureAttachmentDescriptor(
                id: memo.id,
                kind: .voiceMemo,
                fileName: memo.fileName,
                byteCount: memo.byteCount
            ))
        }
        let input = CaptureSubmissionInput(
            destination: destination,
            isLocked: appState.isLocked,
            hasServerProfile: appState.serverStore.activeProfile != nil,
            hasVault: selectedVaultID != nil && !availableVaults.isEmpty,
            urlText: urlText,
            noteText: noteText,
            titleText: titleText,
            isExistingChat: false,
            stagedAttachments: descriptors,
            isRecordingVoiceMemo: voiceRecorder.isRecording
        )
        return CaptureDestinationPolicy.validate(input)
    }

    func submit() async -> Bool {
        guard !appState.isLocked else {
            errorMessage = CaptureSubmissionBlocker.locked.userMessage
            return false
        }
        guard let profile = appState.serverStore.activeProfile else {
            errorMessage = CaptureSubmissionBlocker.noServerConfigured.userMessage
            return false
        }

        if dictation.isListening {
            dictation.stop()
        }
        if voiceRecorder.isRecording && CaptureDestinationPolicy.supportsAttachments(destination) {
            voiceRecorder.stopRecording()
        }

        let plan: CaptureCommitPlan
        switch validationState() {
        case .blocked(let blocker):
            errorMessage = blocker.userMessage
            return false
        case .ready(let validPlan):
            plan = validPlan
        }

        var payloads: [CaptureAttachmentPayload] = []
        if CaptureDestinationPolicy.supportsAttachments(plan.destination) {
            for item in attachments where plan.sentFileAttachmentIDs.contains(item.id) {
                payloads.append(item.payload)
            }
            if let memoID = plan.sentVoiceMemoID,
               voiceRecorder.recordedMemo?.id == memoID {
                do {
                    if let voicePayload = try voiceRecorder.loadAttachmentPayload() {
                        payloads.append(voicePayload)
                    }
                } catch {
                    errorMessage = error.localizedDescription
                    return false
                }
            }
        }

        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }

        persistLastDestination(for: profile)

        let captureUUID = UUID()
        let captureID = "macos-\(captureUUID.uuidString.lowercased())"
        let hostID = profile.kind == .hub ? selectedHostID : nil
        let vaultID = plan.destination.requiresVault ? selectedVaultID : nil

        let transport = URLSessionCaptureTransport(cookieProvider: appState.cookieProvider)
        let result = await transport.send(
            profile: profile,
            hostID: hostID,
            vaultID: vaultID,
            plannerChatID: nil,
            destination: plan.destination,
            captureID: captureID,
            urlString: plan.urlString,
            text: plan.bodyText,
            title: plan.title,
            attachments: payloads
        )

        switch result {
        case .succeeded, .deduplicated:
            applyCleanup(CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .delivered))
            if plan.destination.requiresVault {
                NotificationCenter.default.post(
                    name: .pocketAgentMacQuickCaptureCommitted,
                    object: MacQuickCaptureCommittedEvent(
                        profileID: profile.id,
                        hostID: hostID,
                        vaultID: vaultID,
                        destination: plan.destination
                    )
                )
            }
            statusBanner = plan.destination.shortSuccessToast
            return true

        case .connectivityFailure(_, let progress), .retryable(_, let progress), .needsAuth(let progress):
            let queuedAttachments = payloads.enumerated().map { idx, att in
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
                vaultID: vaultID,
                plannerChatID: progress.resolvedPlannerChatID,
                destination: plan.destination,
                urlString: plan.urlString,
                text: plan.bodyText,
                title: plan.title,
                attachments: queuedAttachments
            )
            switch appState.queueStore.enqueue(draft) {
            case .enqueued, .deduplicated:
                applyCleanup(CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .queuedOffline))
                appState.refreshCaptureCounts()
                statusBanner = "Queued offline — will sync automatically."
                return true
            case .rejected(let reason):
                errorMessage = reason.errorDescription
                return false
            }

        case .permanentFailure(let message):
            errorMessage = message
            return false
        }
    }

    private func applyCleanup(_ cleanup: CapturePostCommitCleanup) {
        if !cleanup.fileAttachmentIDsToRemove.isEmpty {
            attachments.removeAll { cleanup.fileAttachmentIDsToRemove.contains($0.id) }
        }
        if let memoID = cleanup.voiceMemoIDToCleanup, voiceRecorder.recordedMemo?.id == memoID {
            voiceRecorder.discardRecording()
        }
        titleText = ""
        urlText = ""
        noteText = ""
    }

    private func persistLastDestination(for profile: ServerProfile) {
        var hints = appState.hintsStore.load(forProfileID: profile.id) ?? SharedCaptureHints(profileID: profile.id)
        hints.lastHostID = selectedHostID
        hints.lastVaultID = selectedVaultID
        hints.lastDestination = destination
        hints.updatedAt = Date()
        try? appState.hintsStore.save(hints)
    }

    private static func timestampString() -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return formatter.string(from: Date())
    }
}

/// Manages the floating translucent Quick Capture `NSPanel` (`⌥Space`).
@MainActor
public final class MacQuickCapturePanelController {
    private let appState: MacAppState
    private let viewModel: MacQuickCaptureViewModel
    private var panel: FloatingTranslucentPanel?

    public init(appState: MacAppState) {
        self.appState = appState
        self.viewModel = MacQuickCaptureViewModel(appState: appState)
    }

    public func toggle() {
        if let panel, panel.isVisible {
            dismiss()
        } else {
            show()
        }
    }

    public func show(
        prefillHostID: String? = nil,
        prefillVaultID: String? = nil,
        prefillDestination: CaptureDestination? = nil,
        prefillText: String? = nil,
        prefillURL: String? = nil
    ) {
        guard !appState.isLocked else {
            dismiss()
            return
        }
        let panel = ensurePanel()
        viewModel.prepareForPresentation(
            prefillHostID: prefillHostID,
            prefillVaultID: prefillVaultID,
            prefillDestination: prefillDestination,
            prefillText: prefillText,
            prefillURL: prefillURL
        )
        centerPanelUpperThird(panel)
        panel.makeKeyAndOrderFront(nil)
    }

    public func dismiss() {
        viewModel.cleanupOnDismiss()
        panel?.orderOut(nil)
    }

    private func ensurePanel() -> FloatingTranslucentPanel {
        if let panel {
            return panel
        }
        let size = NSSize(width: 540, height: 390)
        let newPanel = FloatingTranslucentPanel(contentRect: NSRect(origin: .zero, size: size))
        newPanel.onEscapeDismiss = { [weak self] in
            self?.dismiss()
        }
        let content = MacQuickCaptureView(
            viewModel: viewModel,
            onDismiss: { [weak self] in self?.dismiss() }
        )
        newPanel.contentView = makeTranslucentHostingView(rootView: content, size: size)
        self.panel = newPanel
        return newPanel
    }
}

private struct MacQuickCaptureView: View {
    @ObservedObject var viewModel: MacQuickCaptureViewModel
    @ObservedObject private var voiceRecorder: MacVoiceMemoRecorder
    @ObservedObject private var dictation: MacSpeechDictationController
    let onDismiss: () -> Void

    init(viewModel: MacQuickCaptureViewModel, onDismiss: @escaping () -> Void) {
        self.viewModel = viewModel
        self._voiceRecorder = ObservedObject(wrappedValue: viewModel.voiceRecorder)
        self._dictation = ObservedObject(wrappedValue: viewModel.dictation)
        self.onDismiss = onDismiss
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("Quick Capture", systemImage: "square.and.pencil")
                    .font(.headline)
                Spacer()
                if let server = viewModel.appState.serverStore.activeProfile {
                    Text(server.name)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Button(action: onDismiss) {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.escape, modifiers: [])
            }

            Picker("Destination", selection: $viewModel.destination) {
                ForEach(CaptureDestination.allCases) { dest in
                    Label(dest.displayName, systemImage: dest.systemImage).tag(dest)
                }
            }
            .pickerStyle(.segmented)

            if !viewModel.hosts.isEmpty || viewModel.destination.requiresVault {
                HStack(spacing: 10) {
                    if !viewModel.hosts.isEmpty {
                        Picker("Host", selection: $viewModel.selectedHostID) {
                            ForEach(viewModel.hosts) { host in
                                Text(host.label).tag(Optional(host.id))
                            }
                        }
                        .onChange(of: viewModel.selectedHostID) { _, _ in
                            viewModel.selectedVaultID = viewModel.availableVaults.first?.id
                        }
                    }
                    if viewModel.destination.requiresVault {
                        Picker("Vault", selection: $viewModel.selectedVaultID) {
                            ForEach(viewModel.availableVaults) { vault in
                                Text(vault.name).tag(Optional(vault.id))
                            }
                        }
                    }
                }
                .controlSize(.small)
            }

            if viewModel.destination == .notesClip || !viewModel.urlText.isEmpty {
                TextField("https://example.com/article", text: $viewModel.urlText)
                    .textFieldStyle(.roundedBorder)
            }

            TextEditor(text: $viewModel.noteText)
                .font(.body)
                .frame(minHeight: 110, maxHeight: 150)
                .scrollContentBackground(.hidden)
                .padding(6)
                .background(.background.opacity(0.65), in: RoundedRectangle(cornerRadius: 8))
                .overlay(
                    RoundedRectangle(cornerRadius: 8)
                        .stroke(.separator.opacity(0.6), lineWidth: 1)
                )

            if !viewModel.attachments.isEmpty || voiceRecorder.recordedMemo != nil {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(viewModel.attachments) { item in
                            HStack(spacing: 4) {
                                Image(systemName: item.systemImage)
                                Text(item.payload.fileName)
                                    .lineLimit(1)
                                Button {
                                    viewModel.removeAttachment(id: item.id)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.caption2)
                                }
                                .buttonStyle(.plain)
                            }
                            .font(.caption)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(.quaternary, in: Capsule())
                        }
                        if let memo = voiceRecorder.recordedMemo {
                            HStack(spacing: 4) {
                                Image(systemName: "waveform")
                                Text("Voice \(VoiceMemoLevelNormalizer.formatDuration(memo.durationSeconds))")
                                Button {
                                    voiceRecorder.discardRecording()
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.caption2)
                                }
                                .buttonStyle(.plain)
                            }
                            .font(.caption)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(.blue.opacity(0.18), in: Capsule())
                        }
                    }
                }
            }

            if let cloudMsg = dictation.cloudDisclosureMessage {
                HStack(spacing: 8) {
                    Text(cloudMsg)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Button("Use Cloud") {
                        viewModel.toggleDictation(allowCloudFallback: true)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    Button("Cancel") {
                        dictation.cloudDisclosureMessage = nil
                    }
                    .buttonStyle(.borderless)
                    .controlSize(.mini)
                }
            }

            if let error = viewModel.errorMessage ?? voiceRecorder.errorMessage ?? dictation.errorMessage {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .lineLimit(2)
            } else if let banner = viewModel.statusBanner {
                Text(banner)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 8) {
                Button {
                    viewModel.pasteFromClipboard()
                } label: {
                    Label("Paste", systemImage: "doc.on.clipboard")
                }
                .controlSize(.small)

                Button {
                    if voiceRecorder.isRecording {
                        voiceRecorder.stopRecording()
                    } else {
                        if dictation.isListening { dictation.stop() }
                        Task { @MainActor in await voiceRecorder.startRecording() }
                    }
                } label: {
                    if voiceRecorder.isRecording {
                        Label(
                            "Stop \(VoiceMemoLevelNormalizer.formatDuration(voiceRecorder.elapsedSeconds))",
                            systemImage: "stop.circle.fill"
                        )
                        .foregroundStyle(.red)
                    } else {
                        Label("Voice Memo", systemImage: "mic")
                    }
                }
                .controlSize(.small)

                Button {
                    viewModel.toggleDictation(allowCloudFallback: false)
                } label: {
                    Label(
                        dictation.isListening ? "Stop Dictation" : "Dictate",
                        systemImage: dictation.isListening ? "waveform.circle.fill" : "waveform"
                    )
                }
                .controlSize(.small)

                Spacer()

                Button("Save") {
                    Task { @MainActor in
                        let ok = await viewModel.submit()
                        if ok {
                            try? await Task.sleep(for: .milliseconds(350))
                            onDismiss()
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.return, modifiers: [.command])
                .disabled(viewModel.isSubmitting || !viewModel.validationState().isReady)
            }
        }
        .padding(16)
    }
}

// MARK: - Floating Command Palette Panel (`⌥⌘K` / `⌘K`)

@MainActor
public final class MacCommandPalettePanelController {
    private let appState: MacAppState
    private var panel: FloatingTranslucentPanel?

    public init(appState: MacAppState) {
        self.appState = appState
    }

    public func toggle() {
        if let panel, panel.isVisible {
            dismiss()
        } else {
            show()
        }
    }

    public func show() {
        guard !appState.isLocked else {
            dismiss()
            return
        }
        let panel = ensurePanel()
        centerPanelUpperThird(panel)
        panel.makeKeyAndOrderFront(nil)
    }

    public func dismiss() {
        panel?.orderOut(nil)
    }

    private func ensurePanel() -> FloatingTranslucentPanel {
        if let panel {
            return panel
        }
        let size = NSSize(width: 560, height: 380)
        let newPanel = FloatingTranslucentPanel(contentRect: NSRect(origin: .zero, size: size))
        newPanel.onEscapeDismiss = { [weak self] in
            self?.dismiss()
        }
        let content = MacCommandPaletteView(
            appState: appState,
            onDismiss: { [weak self] in self?.dismiss() }
        )
        newPanel.contentView = makeTranslucentHostingView(rootView: content, size: size)
        self.panel = newPanel
        return newPanel
    }
}

private struct MacCommandPaletteView: View {
    @ObservedObject var appState: MacAppState
    let onDismiss: () -> Void

    @State private var query = ""
    @State private var selectedIndex = 0
    @FocusState private var isQueryFocused: Bool

    private var results: [CommandPaletteItem] {
        appState.searchCommandPalette(query: query)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
                TextField("Jump to server, host, session, note, or action…", text: $query)
                    .textFieldStyle(.plain)
                    .font(.title3)
                    .focused($isQueryFocused)
                    .onSubmit {
                        activateSelected(openInNewWindow: false)
                    }
                if !query.isEmpty {
                    Button {
                        query = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(14)

            Divider()

            ScrollViewReader { proxy in
                List {
                    ForEach(Array(results.enumerated()), id: \.element.id) { idx, item in
                        HStack(spacing: 10) {
                            Image(systemName: item.builtInAction?.systemImage ?? item.kind.systemImage)
                                .foregroundStyle(idx == selectedIndex ? Color.accentColor : Color.secondary)
                                .frame(width: 18)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.title)
                                    .font(.body.weight(.medium))
                                    .lineLimit(1)
                                if let sub = item.subtitle, !sub.isEmpty {
                                    Text(sub)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                            Spacer()
                            Text(item.kind.displayLabel)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(.quaternary, in: Capsule())
                        }
                        .padding(.vertical, 4)
                        .padding(.horizontal, 6)
                        .background(
                            idx == selectedIndex ? Color.accentColor.opacity(0.15) : Color.clear,
                            in: RoundedRectangle(cornerRadius: 6)
                        )
                        .contentShape(Rectangle())
                        .id(item.id)
                        .onTapGesture {
                            selectedIndex = idx
                            activate(item: item, openInNewWindow: false)
                        }
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .onChange(of: selectedIndex) { _, newIdx in
                    if results.indices.contains(newIdx) {
                        proxy.scrollTo(results[newIdx].id, anchor: .center)
                    }
                }
            }

            Divider()
            HStack(spacing: 12) {
                Text("⏎ Open")
                Text("⌘⏎ New Window")
                Text("Esc Close")
                Spacer()
            }
            .font(.caption2)
            .foregroundStyle(.secondary)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .onAppear {
            query = ""
            selectedIndex = 0
            isQueryFocused = true
        }
        .onChange(of: query) { _, _ in
            selectedIndex = 0
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                query = ""
                selectedIndex = 0
                onDismiss()
            }
        }
        .onKeyPress(.upArrow) {
            if !results.isEmpty {
                selectedIndex = max(0, selectedIndex - 1)
            }
            return .handled
        }
        .onKeyPress(.downArrow) {
            if !results.isEmpty {
                selectedIndex = min(results.count - 1, selectedIndex + 1)
            }
            return .handled
        }
        .onKeyPress(.return, phases: .down) { press in
            if press.modifiers.contains(.command) {
                activateSelected(openInNewWindow: true)
                return .handled
            }
            return .ignored
        }
        .onKeyPress(.escape) {
            onDismiss()
            return .handled
        }
    }

    private func activateSelected(openInNewWindow: Bool) {
        guard results.indices.contains(selectedIndex) else { return }
        activate(item: results[selectedIndex], openInNewWindow: openInNewWindow)
    }

    private func activate(item: CommandPaletteItem, openInNewWindow: Bool) {
        onDismiss()
        if let profileID = item.serverProfileID {
            appState.selectServer(id: profileID)
            appState.openMainWindow()
            return
        }
        if let builtIn = item.builtInAction {
            switch builtIn {
            case .globalSearch:
                appState.openMainWindow()
                NotificationCenter.default.post(name: .pocketAgentMacOpenGlobalSearchActiveWindow, object: nil)
            case .quickCapture:
                appState.openQuickCaptureAction?()
            case .switchServer:
                appState.openServerSwitcherInWindow()
            case .newWindow:
                appState.openNewWindow()
            case .openApprovals:
                appState.openRouteInWindow(item.route, preferNewWindow: openInNewWindow)
            case .openOfflineReader:
                appState.openOfflineReaderInWindow()
            }
            return
        }
        appState.openRouteInWindow(item.route, preferNewWindow: openInNewWindow)
    }
}
#endif
