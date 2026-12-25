#if canImport(UIKit)
import AVFAudio
import AVFoundation
import Foundation
import PocketAgentCore

/// Native `AVAudioRecorder` voice memo recorder (M4A/AAC, 44.1 kHz mono 64 kbps)
/// with live elapsed timer and normalized level meter for `NativeQuickCaptureView`.
///
/// Audio files are written strictly to `VoiceMemoStagingStore` inside the capture
/// staging directory and deleted immediately upon confirmed upload, offline queue
/// staging, discard, App Lock activation, or deallocation.
@MainActor
public final class VoiceMemoRecorder: NSObject, ObservableObject {
    @Published public private(set) var isRecording = false
    @Published public private(set) var isRequestingPermission = false
    @Published public private(set) var elapsedSeconds: TimeInterval = 0
    @Published public private(set) var normalizedLevel: Double = 0
    @Published public private(set) var meterSamples: [Double] = Array(repeating: 0.08, count: 24)
    @Published public private(set) var recordedMemo: StagedVoiceMemo?
    @Published public private(set) var errorMessage: String?

    public let stagingStore: VoiceMemoStagingStore

    private let audioLeaseID = UUID()
    private var recorder: AVAudioRecorder?
    private var activeTarget: (id: UUID, fileURL: URL, fileName: String)?
    private var startedAt: Date?
    private var meteringTask: Task<Void, Never>?

    public init(stagingStore: VoiceMemoStagingStore? = nil) {
        self.stagingStore = stagingStore ?? VoiceMemoStagingStore(
            paths: SharedContainerCoordinator.shared.container.paths
        )
        super.init()
        _ = self.stagingStore.pruneStaleFiles()
    }

    deinit {
        let leaseID = audioLeaseID
        let store = stagingStore
        store.discardAllActive()
        Task { @MainActor in
            AudioSessionManager.shared.releaseMicLease(for: leaseID)
            AudioSessionManager.shared.setActive(false, for: leaseID)
        }
    }

    public var formattedElapsed: String {
        VoiceMemoLevelNormalizer.formatDuration(elapsedSeconds)
    }

    public func startRecording(isLocked: Bool) async {
        guard !isLocked else {
            errorMessage = "Unlock PocketAgent to record a voice memo."
            return
        }
        guard !isRecording, !isRequestingPermission else { return }

        // Discard any previous unsent recording so only one transient file exists.
        if let existing = recordedMemo {
            stagingStore.cleanup(memo: existing)
            recordedMemo = nil
        }
        errorMessage = nil

        isRequestingPermission = true
        let granted = await requestMicrophonePermission()
        isRequestingPermission = false
        guard granted else {
            errorMessage = "Microphone access is required to record voice memos. Enable it in iOS Settings."
            return
        }

        let target: (id: UUID, fileURL: URL, fileName: String)
        do {
            target = try stagingStore.prepareRecordingTarget()
        } catch {
            errorMessage = error.localizedDescription
            return
        }

        let leaseResult = AudioSessionManager.shared.acquireMicLease(
            for: audioLeaseID,
            owner: .voiceMemo
        )
        guard leaseResult.isAcquired else {
            stagingStore.cleanup(fileURL: target.fileURL)
            if case .busy(let owner) = leaseResult {
                errorMessage = OnDeviceSpeechBlockReason.micBusy(owner).userMessage
            } else {
                errorMessage = "Microphone is currently in use."
            }
            return
        }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .default,
                options: [.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker]
            )
            try session.setActive(true, options: [])
        } catch {
            // Continue attempting to initialize AVAudioRecorder; if audio hardware is
            // unavailable (e.g. simulator without mic), failure is surfaced cleanly below.
        }

        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: VoiceMemoLimits.sampleRate,
            AVNumberOfChannelsKey: VoiceMemoLimits.channelCount,
            AVEncoderBitRateKey: VoiceMemoLimits.bitRate,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]

        do {
            let avRecorder = try AVAudioRecorder(url: target.fileURL, settings: settings)
            avRecorder.delegate = self
            avRecorder.isMeteringEnabled = true
            guard avRecorder.prepareToRecord(), avRecorder.record() else {
                stagingStore.cleanup(fileURL: target.fileURL)
                AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)
                errorMessage = "Could not start voice memo recording."
                return
            }

            self.recorder = avRecorder
            self.activeTarget = target
            self.startedAt = Date()
            self.elapsedSeconds = 0
            self.normalizedLevel = 0
            self.meterSamples = Array(repeating: 0.08, count: 24)
            self.isRecording = true
            startMeteringLoop()
        } catch {
            stagingStore.cleanup(fileURL: target.fileURL)
            AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)
            errorMessage = "Could not start voice memo recording: \(error.localizedDescription)"
        }
    }

    public func stopRecording() {
        guard isRecording, let avRecorder = recorder, let target = activeTarget else {
            return
        }
        meteringTask?.cancel()
        meteringTask = nil

        let recordedDuration = max(
            avRecorder.currentTime,
            startedAt.map { Date().timeIntervalSince($0) } ?? 0
        )
        avRecorder.stop()
        self.recorder = nil
        self.activeTarget = nil
        self.startedAt = nil
        self.isRecording = false
        self.normalizedLevel = 0
        AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)

        do {
            let finalized = try stagingStore.finalizeRecording(
                id: target.id,
                fileURL: target.fileURL,
                fileName: target.fileName,
                durationSeconds: recordedDuration
            )
            self.elapsedSeconds = finalized.durationSeconds
            self.recordedMemo = finalized
            self.errorMessage = nil
        } catch {
            stagingStore.cleanup(fileURL: target.fileURL)
            self.recordedMemo = nil
            self.elapsedSeconds = 0
            self.errorMessage = error.localizedDescription
        }
    }

    /// Stops any active recording and deletes all transient `.m4a` staging files immediately.
    public func discardRecording() {
        meteringTask?.cancel()
        meteringTask = nil
        if let avRecorder = recorder {
            avRecorder.delegate = nil
            avRecorder.stop()
            self.recorder = nil
        }
        if let target = activeTarget {
            stagingStore.cleanup(fileURL: target.fileURL)
            self.activeTarget = nil
        }
        if let memo = recordedMemo {
            stagingStore.cleanup(memo: memo)
            self.recordedMemo = nil
        }
        stagingStore.discardAllActive()
        self.startedAt = nil
        self.isRecording = false
        self.elapsedSeconds = 0
        self.normalizedLevel = 0
        self.meterSamples = Array(repeating: 0.08, count: 24)
        self.errorMessage = nil
        AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)
    }

    /// Reads the staged voice memo into an in-memory `CaptureAttachmentPayload`.
    public func loadAttachmentPayload() throws -> CaptureAttachmentPayload? {
        guard let memo = recordedMemo else { return nil }
        return try stagingStore.readAttachmentPayload(for: memo)
    }

    /// Deletes ONLY the specific staged `.m4a` file whose ID was confirmed sent or
    /// durably written to `OfflineCaptureQueueStore`. Never deletes an unsent or newer memo.
    public func cleanupCommittedMemo(id: UUID) {
        guard let memo = recordedMemo, memo.id == id else { return }
        stagingStore.cleanup(memo: memo)
        recordedMemo = nil
        elapsedSeconds = 0
        normalizedLevel = 0
        meterSamples = Array(repeating: 0.08, count: 24)
    }

    /// Deletes the currently staged `.m4a` file after confirmed upload or offline queue commit.
    public func cleanupAfterCommit() {
        guard let memo = recordedMemo else { return }
        cleanupCommittedMemo(id: memo.id)
    }

    private func startMeteringLoop() {
        meteringTask?.cancel()
        meteringTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 65_000_000)
                guard !Task.isCancelled, let self, self.isRecording, let avRecorder = self.recorder else {
                    break
                }
                avRecorder.updateMeters()
                let db = avRecorder.averagePower(forChannel: 0)
                let level = VoiceMemoLevelNormalizer.normalize(averagePowerDecibels: db)
                let current = max(
                    avRecorder.currentTime,
                    self.startedAt.map { Date().timeIntervalSince($0) } ?? 0
                )
                self.elapsedSeconds = current
                self.normalizedLevel = level
                var next = self.meterSamples
                if !next.isEmpty {
                    next.removeFirst()
                }
                next.append(max(0.08, level))
                self.meterSamples = next

                if current >= VoiceMemoLimits.maxDurationSeconds {
                    self.stopRecording()
                    break
                }
            }
        }
    }

    private func requestMicrophonePermission() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return true
        case .denied:
            return false
        case .undetermined:
            return await withCheckedContinuation { continuation in
                AVAudioApplication.requestRecordPermission { allowed in
                    continuation.resume(returning: allowed)
                }
            }
        @unknown default:
            return false
        }
    }
}

extension VoiceMemoRecorder: AVAudioRecorderDelegate {
    public nonisolated func audioRecorderDidFinishRecording(
        _ recorder: AVAudioRecorder,
        successfully flag: Bool
    ) {
        Task { @MainActor [weak self] in
            guard let self, self.isRecording else { return }
            if flag {
                self.stopRecording()
            } else {
                self.discardRecording()
                self.errorMessage = "Voice memo recording was interrupted."
            }
        }
    }

    public nonisolated func audioRecorderEncodeErrorDidOccur(
        _ recorder: AVAudioRecorder,
        error: Error?
    ) {
        let message = error?.localizedDescription ?? "Voice memo encoding failed."
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.discardRecording()
            self.errorMessage = message
        }
    }
}
#endif
