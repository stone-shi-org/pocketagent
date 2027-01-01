#if canImport(UIKit)
import AVFAudio
import AVFoundation
import Combine
import Foundation
import PocketAgentCore
#if canImport(Speech)
import Speech
#endif
import UIKit

/// On-device offline speech-to-text controller (`#if canImport(Speech)`,
/// `FreeDev` + `PaidRelease` compatible) powering instant offline dictation in
/// `NativeQuickCaptureView` and voice search in `CommandPaletteView` (PA-356).
///
/// Privacy & audio-hygiene invariants:
/// - Always prefers `SFSpeechAudioBufferRecognitionRequest.requiresOnDeviceRecognition = true`
///   when supported on device.
/// - Explicitly discloses if the on-device model is unavailable (`cloudDisclosureMessage`)
///   rather than silently sending audio to Apple's cloud speech servers.
/// - Coordinates single-mic ownership through `AudioSessionManager.shared`
///   (`.onDeviceDictation` lease).
/// - Stops immediately on cancel, backgrounding, or App Lock and cleans up
///   the `AVAudioEngine` tap, recognition task, and mic lease.
@MainActor
public final class OnDeviceSpeechRecognizer: NSObject, ObservableObject {
    @Published public private(set) var isListening: Bool = false
    @Published public private(set) var isRequestingPermission: Bool = false
    @Published public private(set) var isOnDeviceActive: Bool = true
    @Published public private(set) var transcript: String = ""
    @Published public private(set) var normalizedLevel: Double = 0
    @Published public private(set) var cloudDisclosureMessage: String?
    @Published public private(set) var activeDisclosureBanner: String?
    @Published public private(set) var errorMessage: String?

    public var onTranscriptChanged: ((String, Bool) -> Void)?

    private var sessionState = OnDeviceSpeechSessionState()
    private var generation: UInt64 = 0
    nonisolated(unsafe) private var lifecycleObservers: [NSObjectProtocol] = []

    #if canImport(Speech)
    private var speechRecognizer: SFSpeechRecognizer?
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    #endif

    public static var isFrameworkSupported: Bool {
        #if canImport(Speech)
        return true
        #else
        return false
        #endif
    }

    public override init() {
        super.init()
        installLifecycleObservers()
    }

    deinit {
        for observer in lifecycleObservers {
            NotificationCenter.default.removeObserver(observer)
        }
        let ownerID = sessionState.ownerID
        Task { @MainActor in
            AudioSessionManager.shared.releaseMicLease(for: ownerID)
        }
    }

    /// Queries the current device's on-device speech availability.
    public func currentAvailability() -> OnDeviceSpeechAvailability {
        #if canImport(Speech)
        let recognizer = SFSpeechRecognizer(locale: .current) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
        return OnDeviceSpeechAvailability(
            isFrameworkAvailable: true,
            isRecognizerAvailable: recognizer?.isAvailable ?? false,
            supportsOnDeviceRecognition: recognizer?.supportsOnDeviceRecognition ?? false,
            localeIdentifier: recognizer?.locale.identifier ?? Locale.current.identifier
        )
        #else
        return OnDeviceSpeechAvailability(
            isFrameworkAvailable: false,
            isRecognizerAvailable: false,
            supportsOnDeviceRecognition: false
        )
        #endif
    }

    /// Starts offline dictation, preferring `requiresOnDeviceRecognition = true`.
    ///
    /// When the on-device model is unavailable and `allowCloudFallback == false`,
    /// this does NOT start recognition or send audio to Apple cloud; instead it
    /// populates `cloudDisclosureMessage` so the UI asks the user explicitly.
    public func start(isLocked: Bool, allowCloudFallback: Bool = false) async {
        guard !isListening, !isRequestingPermission else { return }

        errorMessage = nil
        cloudDisclosureMessage = nil
        activeDisclosureBanner = nil

        let isBackgrounded = UIApplication.shared.applicationState == .background
        guard !isLocked else {
            errorMessage = OnDeviceSpeechBlockReason.locked.userMessage
            return
        }
        guard !isBackgrounded else {
            errorMessage = OnDeviceSpeechBlockReason.backgrounded.userMessage
            return
        }
        guard Self.isFrameworkSupported else {
            errorMessage = OnDeviceSpeechBlockReason.frameworkUnavailable.userMessage
            return
        }

        #if canImport(Speech)
        generation &+= 1
        let startGeneration = generation
        isRequestingPermission = true
        let permissionsGranted = await Self.requestSpeechAndMicPermissions()
        isRequestingPermission = false

        // Abort immediately if App Lock, cancel, stop, or background fired mid-prompt.
        guard generation == startGeneration else {
            return
        }

        let backgroundAfterPrompt = UIApplication.shared.applicationState == .background
        let availability = currentAvailability()

        var micSnapshot = AudioSessionManager.shared.currentMicOwnershipState
        let decision = OnDeviceSpeechPolicy.evaluateStart(
            availability: availability,
            hasPermissions: permissionsGranted,
            allowCloudFallback: allowCloudFallback,
            isLocked: isLocked,
            isBackgrounded: backgroundAfterPrompt,
            micOwnership: micSnapshot,
            requesterID: sessionState.ownerID
        )

        switch decision {
        case .requiresCloudDisclosure(let message):
            cloudDisclosureMessage = message
            return

        case .blocked(let reason):
            errorMessage = reason.userMessage
            return

        case .start(let requiresOnDevice, let disclosure):
            let leaseResult = AudioSessionManager.shared.acquireMicLease(
                for: sessionState.ownerID,
                owner: .onDeviceDictation
            )
            guard leaseResult.isAcquired else {
                if case .busy(let owner) = leaseResult {
                    errorMessage = OnDeviceSpeechBlockReason.micBusy(owner).userMessage
                } else {
                    errorMessage = OnDeviceSpeechBlockReason.micBusy(.webVoice).userMessage
                }
                return
            }

            _ = sessionState.begin(
                availability: availability,
                hasPermissions: permissionsGranted,
                allowCloudFallback: allowCloudFallback,
                isLocked: isLocked,
                isBackgrounded: backgroundAfterPrompt,
                micOwnership: &micSnapshot
            )

            do {
                try startEngineAndRecognition(
                    requiresOnDeviceRecognition: requiresOnDevice,
                    disclosureBanner: disclosure
                )
            } catch {
                AudioSessionManager.shared.releaseMicLease(for: sessionState.ownerID)
                var resetMic = AudioMicOwnershipState()
                sessionState.cancel(micOwnership: &resetMic)
                teardownAudioObjects()
                isListening = false
                normalizedLevel = 0
                activeDisclosureBanner = nil
                errorMessage = "Could not start dictation: \(error.localizedDescription)"
            }
        }
        #endif
    }

    /// Dismisses a pending cloud-fallback disclosure without sending any audio.
    public func dismissCloudDisclosure() {
        cloudDisclosureMessage = nil
    }

    /// Stops listening cleanly while keeping the finalized `transcript`.
    public func stop() {
        generation &+= 1
        teardownAudioObjects()
        var micSnapshot = AudioSessionManager.shared.currentMicOwnershipState
        sessionState.stop(micOwnership: &micSnapshot)
        AudioSessionManager.shared.releaseMicLease(for: sessionState.ownerID)
        isListening = false
        normalizedLevel = 0
        activeDisclosureBanner = nil
    }

    /// Cancels recognition immediately, clears transient text/errors, and releases the mic lease.
    public func cancel() {
        generation &+= 1
        teardownAudioObjects()
        var micSnapshot = AudioSessionManager.shared.currentMicOwnershipState
        sessionState.cancel(micOwnership: &micSnapshot)
        AudioSessionManager.shared.releaseMicLease(for: sessionState.ownerID)
        isListening = false
        transcript = ""
        normalizedLevel = 0
        cloudDisclosureMessage = nil
        activeDisclosureBanner = nil
        errorMessage = nil
    }

    /// Immediately stops, wipes transient state, and releases the mic lease on App Lock.
    public func handleAppLock() {
        cancel()
    }

    #if DEBUG
    func _seedTransientStateForTesting(
        transcript: String,
        errorMessage: String? = nil,
        cloudDisclosureMessage: String? = nil
    ) {
        self.transcript = transcript
        self.errorMessage = errorMessage
        self.cloudDisclosureMessage = cloudDisclosureMessage
    }
    #endif

    /// Immediately stops and releases the mic lease when entering the background.
    public func handleBackground() {
        guard isListening || cloudDisclosureMessage != nil else { return }
        generation &+= 1
        teardownAudioObjects()
        var micSnapshot = AudioSessionManager.shared.currentMicOwnershipState
        sessionState.handleBackground(micOwnership: &micSnapshot)
        AudioSessionManager.shared.releaseMicLease(for: sessionState.ownerID)
        isListening = false
        normalizedLevel = 0
        cloudDisclosureMessage = nil
        activeDisclosureBanner = nil
    }

    private func teardownAudioObjects() {
        #if canImport(Speech)
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest = nil
        if let engine = audioEngine {
            if engine.isRunning {
                engine.stop()
            }
            engine.inputNode.removeTap(onBus: 0)
            audioEngine = nil
        }
        speechRecognizer = nil
        #endif
    }

    #if canImport(Speech)
    private func startEngineAndRecognition(
        requiresOnDeviceRecognition: Bool,
        disclosureBanner: String?
    ) throws {
        teardownAudioObjects()

        guard let recognizer = SFSpeechRecognizer(locale: .current)
            ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
              recognizer.isAvailable else {
            throw NSError(
                domain: "com.shifamily.pocketagent.speech",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: OnDeviceSpeechBlockReason.recognizerUnavailable.userMessage]
            )
        }

        let audioSession = AVAudioSession.sharedInstance()
        try audioSession.setCategory(
            .record,
            mode: .measurement,
            options: [.duckOthers]
        )
        try audioSession.setActive(true, options: [.notifyOthersOnDeactivation])

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = requiresOnDeviceRecognition
        if #available(iOS 16.0, *) {
            request.addsPunctuation = true
        }

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)

        generation &+= 1
        let activeGeneration = generation

        let tapBox = SpeechAudioTapBox(request: request) { [weak self] level in
            Task { @MainActor [weak self] in
                guard let self, self.generation == activeGeneration, self.isListening else { return }
                self.normalizedLevel = level
            }
        }
        Self.installAudioTap(on: inputNode, format: format, box: tapBox)

        engine.prepare()
        try engine.start()

        self.speechRecognizer = recognizer
        self.audioEngine = engine
        self.recognitionRequest = request
        self.isOnDeviceActive = requiresOnDeviceRecognition
        self.activeDisclosureBanner = disclosureBanner
        self.transcript = ""
        self.normalizedLevel = 0
        self.isListening = true

        self.recognitionTask = Self.startRecognitionTask(
            recognizer: recognizer,
            request: request
        ) { [weak self] formatted, isFinal, errorMessage in
            Task { @MainActor [weak self] in
                guard let self, self.generation == activeGeneration else { return }
                if let formatted {
                    let clean = OnDeviceSpeechPolicy.sanitizeTranscript(formatted)
                    self.sessionState.updateTranscript(clean, isLocked: false)
                    self.transcript = clean
                    self.onTranscriptChanged?(clean, isFinal)
                }
                if isFinal {
                    self.stop()
                } else if let errorMessage {
                    let wasListening = self.isListening
                    self.stop()
                    if wasListening && self.transcript.isEmpty {
                        self.errorMessage = errorMessage
                    }
                }
            }
        }
    }

    private nonisolated static func startRecognitionTask(
        recognizer: SFSpeechRecognizer,
        request: SFSpeechAudioBufferRecognitionRequest,
        onResult: @escaping @Sendable (String?, Bool, String?) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            let formatted = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let errorMessage = error?.localizedDescription
            onResult(formatted, isFinal, errorMessage)
        }
    }

    private nonisolated static func installAudioTap(
        on inputNode: AVAudioInputNode,
        format: AVAudioFormat,
        box: SpeechAudioTapBox
    ) {
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            box.handle(buffer: buffer)
        }
    }

    /// Requests Speech and Microphone permissions from a `nonisolated` context so
    /// the completion closures passed to `SFSpeechRecognizer.requestAuthorization`
    /// and `AVAudioApplication.requestRecordPermission` never inherit `@MainActor`
    /// isolation in Swift 6 when invoked on Speech/AVFoundation background queues.
    private nonisolated static func requestSpeechAndMicPermissions() async -> Bool {
        let speechStatus = await withCheckedContinuation { (continuation: CheckedContinuation<SFSpeechRecognizerAuthorizationStatus, Never>) in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        guard speechStatus == .authorized else {
            return false
        }

        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return true
        case .denied:
            return false
        case .undetermined:
            return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                AVAudioApplication.requestRecordPermission { allowed in
                    continuation.resume(returning: allowed)
                }
            }
        @unknown default:
            return false
        }
    }
    #endif

    private func installLifecycleObservers() {
        let center = NotificationCenter.default
        let didEnterBackground = center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleBackground()
            }
        }
        let willResignActive = center.addObserver(
            forName: UIApplication.willResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleBackground()
            }
        }
        lifecycleObservers = [didEnterBackground, willResignActive]
    }
}

#if canImport(Speech)
private final class SpeechAudioTapBox: @unchecked Sendable {
    private let request: SFSpeechAudioBufferRecognitionRequest
    private let onLevel: @Sendable (Double) -> Void
    private var frameCounter: UInt32 = 0

    init(
        request: SFSpeechAudioBufferRecognitionRequest,
        onLevel: @escaping @Sendable (Double) -> Void
    ) {
        self.request = request
        self.onLevel = onLevel
    }

    func handle(buffer: AVAudioPCMBuffer) {
        request.append(buffer)
        frameCounter &+= 1
        // Throttle UI meter updates to ~15 Hz from the 44.1/48 kHz audio tap.
        guard frameCounter % 3 == 0 else { return }
        guard let channelData = buffer.floatChannelData?[0] else { return }
        let frameLength = Int(buffer.frameLength)
        guard frameLength > 0 else { return }

        var sumSquares: Float = 0
        for index in 0..<frameLength {
            let sample = channelData[index]
            sumSquares += sample * sample
        }
        let rms = sqrt(sumSquares / Float(frameLength))
        let normalized = min(1.0, max(0.0, Double(rms) * 4.5))
        onLevel(normalized)
    }
}
#endif
#endif
