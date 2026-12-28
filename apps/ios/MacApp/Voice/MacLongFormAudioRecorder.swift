#if os(macOS)
import AppKit
import AVFoundation
import Combine
import Foundation
import PocketAgentCore

// MARK: - macOS AVFoundation CAF/M4A -> 16 kHz Mono PCM16 Transcoder

/// Decodes a staged audio chunk (`.caf` AAC or legacy `.m4a`) strictly in memory into raw
/// 16 kHz mono signed 16-bit little-endian PCM bytes expected by `POST /api/voice/transcribe` (PA-425).
///
/// - File-open or permission errors throw `MeetingRecorderError.fileAccessUnavailable` (retryable;
///   audio stays intact on disk).
/// - Confirmed container/stream corruption on a readable file throws
///   `MeetingRecorderError.corruptAudioSegment` so crash-recovered segments can fall back to
///   `"[audio segment N unrecoverable]"` when other segments decode cleanly.
public struct MacAVFoundationMeetingAudioTranscoder: MeetingAudioTranscoder, Sendable {
    public init() {}

    public func decodeToPCM16Mono16kHz(fileURL: URL) async throws -> (pcmData: Data, durationMs: Int) {
        try await Task.detached(priority: .userInitiated) {
            try Self.decodeSynchronously(fileURL: fileURL)
        }.value
    }

    private static func decodeSynchronously(fileURL: URL) throws -> (pcmData: Data, durationMs: Int) {
        // Step 1: Prove the file itself can be opened and read BEFORE asking AVFoundation to
        // parse its container, and measure its exact on-disk size while open.
        let headerSample: Data
        let fileSizeBytes: Int64
        do {
            let handle = try FileHandle(forReadingFrom: fileURL)
            defer { try? handle.close() }
            headerSample = try handle.read(upToCount: 64) ?? Data()
            fileSizeBytes = Int64(try handle.seekToEnd())
        } catch {
            throw MeetingRecorderError.fileAccessUnavailable(
                "Recorded audio segment is currently inaccessible: \(error.localizedDescription)"
            )
        }
        guard !headerSample.isEmpty, fileSizeBytes > 0 else {
            throw MeetingRecorderError.emptyAudioSegment
        }

        // Step 2: Open readable audio container with AVAudioFile; still classify any
        // permission/locking errors as retryable `.fileAccessUnavailable`.
        let inputFile: AVAudioFile
        do {
            inputFile = try AVAudioFile(forReading: fileURL)
        } catch {
            if MeetingRecorderError.isRetryableFileAccessError(error) {
                throw MeetingRecorderError.fileAccessUnavailable(
                    "Recorded audio segment could not be opened: \(error.localizedDescription)"
                )
            }
            throw MeetingRecorderError.corruptAudioSegment(
                "Could not decode recorded audio segment: \(error.localizedDescription)"
            )
        }

        guard inputFile.length > 0 else {
            if MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: fileSizeBytes) {
                throw MeetingRecorderError.emptyAudioSegment
            }
            throw MeetingRecorderError.corruptAudioSegment(
                "Recorded audio segment reported zero frames despite \(fileSizeBytes) bytes on disk."
            )
        }

        let inputFormat = inputFile.processingFormat
        guard let outputFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: MeetingRecorderLimits.transcribeSampleRateHz,
            channels: 1,
            interleaved: true
        ) else {
            throw MeetingRecorderError.transcriptionFailed("Could not create 16 kHz PCM16 audio format.")
        }

        guard let converter = AVAudioConverter(from: inputFormat, to: outputFormat) else {
            throw MeetingRecorderError.corruptAudioSegment("Could not initialize audio transcoder for recorded segment.")
        }

        let inputFrameCapacity: AVAudioFrameCount = 8192
        let sampleRateRatio = outputFormat.sampleRate / max(1.0, inputFormat.sampleRate)
        let outputFrameCapacity = AVAudioFrameCount(
            max(4096, ceil(Double(inputFrameCapacity) * sampleRateRatio) + 1024)
        )

        guard let inputBuffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: inputFrameCapacity),
              let outputBuffer = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: outputFrameCapacity) else {
            throw MeetingRecorderError.transcriptionFailed("Could not allocate audio conversion buffers.")
        }

        var pcmData = Data()
        var reachedEOF = false
        var readAccessError: Error?
        var readDecodeError: Error?

        while true {
            outputBuffer.frameLength = 0
            var conversionError: NSError?

            let status = converter.convert(to: outputBuffer, error: &conversionError) { _, outStatus in
                if reachedEOF {
                    outStatus.pointee = .endOfStream
                    return nil
                }
                do {
                    inputBuffer.frameLength = 0
                    try inputFile.read(into: inputBuffer)
                    if inputBuffer.frameLength == 0 {
                        reachedEOF = true
                        outStatus.pointee = .endOfStream
                        return nil
                    }
                    outStatus.pointee = .haveData
                    return inputBuffer
                } catch {
                    if MeetingRecorderError.isRetryableFileAccessError(error) {
                        readAccessError = error
                    } else {
                        readDecodeError = error
                    }
                    reachedEOF = true
                    outStatus.pointee = .endOfStream
                    return nil
                }
            }

            if let readAccessError, pcmData.isEmpty {
                throw MeetingRecorderError.fileAccessUnavailable(
                    "Audio segment became unreadable during decode: \(readAccessError.localizedDescription)"
                )
            }

            if let conversionError {
                // Keep usable PCM recovered from a crash-truncated CAF segment before trailing
                // bytes failed; otherwise distinguish access vs content corruption.
                if !pcmData.isEmpty {
                    break
                }
                if MeetingRecorderError.isRetryableFileAccessError(conversionError) {
                    throw MeetingRecorderError.fileAccessUnavailable(
                        "Audio segment could not be read: \(conversionError.localizedDescription)"
                    )
                }
                throw MeetingRecorderError.corruptAudioSegment(
                    "Audio conversion failed: \(conversionError.localizedDescription)"
                )
            }

            let frameCount = Int(outputBuffer.frameLength)
            if frameCount > 0, let channelData = outputBuffer.int16ChannelData {
                pcmData.append(UnsafeBufferPointer(start: channelData[0], count: frameCount))
            }

            if status == .endOfStream || status == .error {
                break
            }
            if reachedEOF && frameCount == 0 {
                break
            }
        }

        if let readAccessError, pcmData.isEmpty {
            throw MeetingRecorderError.fileAccessUnavailable(
                "Audio segment became unreadable during decode: \(readAccessError.localizedDescription)"
            )
        }

        guard !pcmData.isEmpty else {
            if let readDecodeError {
                throw MeetingRecorderError.corruptAudioSegment(
                    "Recorded audio segment failed to decode: \(readDecodeError.localizedDescription)"
                )
            }
            throw MeetingRecorderError.corruptAudioSegment(
                "Recorded audio segment claimed \(inputFile.length) frames but produced no decodable PCM audio."
            )
        }

        let durationMs = max(1, (pcmData.count * 1000) / MeetingRecorderLimits.transcribeBytesPerSecond)
        return (pcmData, durationMs)
    }
}

// MARK: - Crash-Safe macOS Long-Form Meeting & Lecture Audio Recorder

/// Crash-safe background Meeting & Lecture audio recorder for `PocketAgentMac` (PA-425).
///
/// Key guarantees:
/// - Reuses `MeetingRecorderStore` (`0600`/`0700` POSIX permissions via `MacFileProtection`,
///   `isExcludedFromBackup = true`, 5-minute truncation-tolerant AAC-in-CAF `.caf` chunks,
///   120-min / 128 MiB caps, atomic `manifest.json` crash recovery).
/// - Coordinates exclusive single-mic ownership via `MacAudioCoordinator` (`.meetingRecorder`).
/// - Allows an already-running recording to continue safely across App Lock and display sleep
///   (holding an `.idleSystemSleepDisabled` activity assertion without preventing display sleep),
///   finalizing cleanly before full macOS system sleep (`NSWorkspace.willSleepNotification`) and
///   rolling over cleanly if macOS switches the default input device mid-recording.
/// - Re-checks `MacAppLockRuntimeTracker` dynamically before every chunk transcode, chunk
///   upload, HTTP 413 sub-slice, Notes capture part, and optional non-auto-approving follow-up
///   prompt, and deletes all local audio files immediately on confirmed upload or discard.
@MainActor
public final class MacLongFormAudioRecorder: NSObject, ObservableObject {
    public static let shared = MacLongFormAudioRecorder()

    @Published public private(set) var sessions: [MeetingRecordingSession] = []
    @Published public private(set) var activeSession: MeetingRecordingSession?
    @Published public private(set) var isRecording = false
    @Published public private(set) var isPaused = false
    @Published public private(set) var isPausedByInterruption = false
    @Published public private(set) var isRequestingPermission = false
    @Published public private(set) var elapsedTotalSeconds: TimeInterval = 0
    @Published public private(set) var elapsedChunkSeconds: TimeInterval = 0
    @Published public private(set) var activeChunkIndex: Int = 0
    @Published public private(set) var normalizedLevel: Double = 0
    @Published public private(set) var meterSamples: [Double] = Array(repeating: 0.08, count: 28)
    @Published public private(set) var uploadingSessionIDs: Set<UUID> = []
    @Published public private(set) var uploadProgressBySession: [UUID: (completed: Int, total: Int)] = [:]
    @Published public private(set) var lastStatusMessage: String?
    @Published public private(set) var lastErrorMessage: String?

    public let store: MeetingRecorderStore

    private let audioLeaseID = UUID()
    private let audioCoordinator: MacAudioCoordinator
    private let transcoder: MeetingAudioTranscoder
    private let lockChecker: HeadlessAppLockChecker
    private var cookieProvider: SessionCookieProvider
    private var hintsStore: SharedCaptureHintsStore?
    private var activeProfileProvider: (() -> ServerProfile?)?

    private var recorder: AVAudioRecorder?
    private var activeChunkID: UUID?
    private var activeChunkStartedAt: Date?
    private var completedDurationBeforeChunk: TimeInterval = 0
    private var meteringTask: Task<Void, Never>?
    private var isRollingOver = false
    private var inputDeviceObserverToken: UUID?
    nonisolated(unsafe) private var recordingSleepAssertion: NSObjectProtocol?
    nonisolated(unsafe) private var notificationObservers: [NSObjectProtocol] = []
    nonisolated(unsafe) private var workspaceObservers: [NSObjectProtocol] = []

    public init(
        store: MeetingRecorderStore? = nil,
        audioCoordinator: MacAudioCoordinator = .shared,
        cookieProvider: SessionCookieProvider = MacSessionCookieProvider(),
        hintsStore: SharedCaptureHintsStore? = nil,
        transcoder: MeetingAudioTranscoder = MacAVFoundationMeetingAudioTranscoder(),
        lockChecker: HeadlessAppLockChecker = MacAppLockRuntimeTracker.shared
    ) {
        self.store = store ?? MeetingRecorderStore(
            protectedDataChecker: StaticProtectedDataAvailabilityChecker(available: true)
        )
        self.audioCoordinator = audioCoordinator
        self.cookieProvider = cookieProvider
        self.hintsStore = hintsStore
        self.transcoder = transcoder
        self.lockChecker = lockChecker
        super.init()
        refreshSessionsFromStore()
        installObservers()
    }

    deinit {
        if let token = recordingSleepAssertion {
            ProcessInfo.processInfo.endActivity(token)
        }
        for obs in notificationObservers {
            NotificationCenter.default.removeObserver(obs)
        }
        let wsCenter = NSWorkspace.shared.notificationCenter
        for obs in workspaceObservers {
            wsCenter.removeObserver(obs)
        }
    }

    /// Configures live `MacAppState` dependencies so reconnect/unlock auto-uploads use
    /// the active profile, Keychain cookies, and cached vault/host hints.
    public func configure(
        cookieProvider: SessionCookieProvider,
        hintsStore: SharedCaptureHintsStore,
        activeProfileProvider: @escaping () -> ServerProfile?
    ) {
        self.cookieProvider = cookieProvider
        self.hintsStore = hintsStore
        self.activeProfileProvider = activeProfileProvider
    }

    // MARK: - Scoped Queries

    public func pendingUploadCount(forProfileID profileID: UUID?) -> Int {
        guard let profileID else { return 0 }
        return sessions.filter {
            $0.profileID == profileID
                && !$0.isDetachedFromServer
                && ($0.state == .pendingUpload || $0.state == .failed)
        }.count
    }

    public func sessions(forProfileID profileID: UUID?) -> [MeetingRecordingSession] {
        guard let profileID else { return [] }
        return sessions.filter {
            $0.profileID == profileID && !$0.isDetachedFromServer && !$0.state.isActiveSession
        }
    }

    public func detachedSessions() -> [MeetingRecordingSession] {
        sessions.filter { $0.isDetachedFromServer && !$0.state.isActiveSession }
    }

    public var formattedElapsedTotal: String {
        MeetingTranscriptStitcher.formatTimestamp(elapsedTotalSeconds)
    }

    public var formattedElapsedChunk: String {
        MeetingTranscriptStitcher.formatTimestamp(elapsedChunkSeconds)
    }

    // MARK: - Recording Controls

    public func startRecording(
        profile: ServerProfile?,
        hostID: String?,
        vaultID: String?,
        vaultName: String?,
        title: String,
        destination: MeetingNotesDestination,
        triggerFollowUpAgent: Bool,
        followUpWorkspaceID: String?,
        followUpPrompt: String = MeetingRecorderLimits.defaultFollowUpPrompt,
        isLocked: Bool
    ) async {
        guard AppLockPolicy.allowsMeetingRecordingStart(isLocked: isLocked) else {
            lastErrorMessage = MeetingRecorderError.appLocked.localizedDescription
            return
        }
        guard let profile else {
            lastErrorMessage = MeetingRecorderError.notConfigured.localizedDescription
            return
        }
        guard !isRecording, !isPaused, !isRequestingPermission else { return }

        lastErrorMessage = nil
        lastStatusMessage = nil

        isRequestingPermission = true
        let granted = await MacAudioCoordinator.requestMicrophonePermission()
        isRequestingPermission = false
        guard granted else {
            lastErrorMessage = "Microphone access is required to record meetings. Enable PocketAgent in System Settings → Privacy & Security → Microphone."
            return
        }

        // Re-check App Lock after awaiting macOS permission sheet.
        guard AppLockPolicy.allowsMeetingRecordingStart(
            isLocked: isLocked || lockChecker.isLockedForHeadlessExecution()
        ) else {
            lastErrorMessage = MeetingRecorderError.appLocked.localizedDescription
            return
        }

        let leaseResult = audioCoordinator.acquireMicLease(
            for: audioLeaseID,
            owner: .meetingRecorder
        )
        guard leaseResult.isAcquired else {
            if case .busy(let owner) = leaseResult {
                lastErrorMessage = OnDeviceSpeechBlockReason.micBusy(owner).userMessage
            } else {
                lastErrorMessage = "Microphone is currently in use."
            }
            return
        }

        let begun: (session: MeetingRecordingSession, chunk: MeetingAudioChunk, fileURL: URL)
        do {
            begun = try store.beginSession(
                profileID: profile.id,
                hostID: hostID,
                vaultID: vaultID,
                vaultName: vaultName,
                title: title,
                destination: destination,
                triggerFollowUpAgent: triggerFollowUpAgent,
                followUpWorkspaceID: followUpWorkspaceID,
                followUpPrompt: followUpPrompt,
                originSerialized: profile.origin?.serialized,
                serverLabel: profile.name,
                isLocked: isLocked || lockChecker.isLockedForHeadlessExecution()
            )
        } catch {
            audioCoordinator.releaseMicLease(for: audioLeaseID)
            lastErrorMessage = error.localizedDescription
            return
        }

        guard startAVRecorder(chunk: begun.chunk, fileURL: begun.fileURL) else {
            store.discardSession(id: begun.session.id)
            audioCoordinator.releaseMicLease(for: audioLeaseID)
            refreshSessionsFromStore()
            return
        }

        completedDurationBeforeChunk = 0
        elapsedTotalSeconds = 0
        elapsedChunkSeconds = 0
        activeChunkIndex = begun.chunk.index
        normalizedLevel = 0
        meterSamples = Array(repeating: 0.08, count: 28)
        isRecording = true
        isPaused = false
        isPausedByInterruption = false
        beginRecordingSleepAssertion()
        refreshSessionsFromStore()
        startMeteringLoop()
    }

    public func pauseRecording() {
        guard isRecording, let session = activeSession else { return }
        let chunkElapsed = stopCurrentAVRecorderAndMeasureDuration()
        let chunkID = activeChunkID
        activeChunkID = nil
        activeChunkStartedAt = nil
        meteringTask?.cancel()
        meteringTask = nil
        endRecordingSleepAssertion()
        audioCoordinator.releaseMicLease(for: audioLeaseID)

        do {
            let updated = try store.pauseByUser(
                sessionID: session.id,
                activeChunkID: chunkID,
                elapsedChunkSeconds: chunkElapsed
            )
            completedDurationBeforeChunk = updated.totalDurationSeconds
            elapsedTotalSeconds = updated.totalDurationSeconds
            elapsedChunkSeconds = 0
            normalizedLevel = 0
            isRecording = false
            isPaused = true
            isPausedByInterruption = false
            lastStatusMessage = "Recording paused (\(updated.chunks.count) segment\(updated.chunks.count == 1 ? "" : "s") saved)."
        } catch {
            lastErrorMessage = error.localizedDescription
        }
        refreshSessionsFromStore()
    }

    public func resumeRecording(isLocked: Bool) {
        let effectiveLocked = isLocked || lockChecker.isLockedForHeadlessExecution()
        guard AppLockPolicy.allowsMeetingRecordingStart(isLocked: effectiveLocked) else {
            lastErrorMessage = MeetingRecorderError.appLocked.localizedDescription
            return
        }
        guard isPaused, let session = activeSession else { return }

        let leaseResult = audioCoordinator.acquireMicLease(
            for: audioLeaseID,
            owner: .meetingRecorder
        )
        guard leaseResult.isAcquired else {
            if case .busy(let owner) = leaseResult {
                lastErrorMessage = OnDeviceSpeechBlockReason.micBusy(owner).userMessage
            } else {
                lastErrorMessage = "Microphone is currently in use."
            }
            return
        }

        let resumed: (session: MeetingRecordingSession, chunk: MeetingAudioChunk, fileURL: URL)
        do {
            resumed = try store.resumeByUser(sessionID: session.id, isLocked: effectiveLocked)
        } catch {
            audioCoordinator.releaseMicLease(for: audioLeaseID)
            lastErrorMessage = error.localizedDescription
            return
        }

        guard startAVRecorder(chunk: resumed.chunk, fileURL: resumed.fileURL) else {
            _ = try? store.discardFailedStartChunk(
                sessionID: resumed.session.id,
                chunkID: resumed.chunk.id,
                fallbackState: isPausedByInterruption ? .pausedByInterruption : .pausedByUser
            )
            audioCoordinator.releaseMicLease(for: audioLeaseID)
            refreshSessionsFromStore()
            return
        }

        completedDurationBeforeChunk = resumed.chunk.startOffsetSeconds
        activeChunkIndex = resumed.chunk.index
        elapsedChunkSeconds = 0
        isRecording = true
        isPaused = false
        isPausedByInterruption = false
        lastErrorMessage = nil
        lastStatusMessage = nil
        beginRecordingSleepAssertion()
        refreshSessionsFromStore()
        startMeteringLoop()
    }

    /// Stops the active recording cleanly, releases the mic lease & sleep assertion,
    /// and automatically begins sequential upload + Notes ingest when unlocked & matching server.
    public func stopRecording(
        profile: ServerProfile?,
        isLocked: Bool,
        autoUpload: Bool = true
    ) async {
        guard let session = activeSession else { return }
        let chunkElapsed = stopCurrentAVRecorderAndMeasureDuration()
        let chunkID = activeChunkID
        activeChunkID = nil
        activeChunkStartedAt = nil
        meteringTask?.cancel()
        meteringTask = nil
        isRecording = false
        isPaused = false
        isPausedByInterruption = false
        normalizedLevel = 0
        elapsedChunkSeconds = 0
        endRecordingSleepAssertion()
        audioCoordinator.releaseMicLease(for: audioLeaseID)

        let finalized: MeetingRecordingSession?
        do {
            finalized = try store.stopSession(
                sessionID: session.id,
                activeChunkID: chunkID,
                elapsedChunkSeconds: chunkElapsed
            )
        } catch {
            lastErrorMessage = error.localizedDescription
            refreshSessionsFromStore()
            return
        }

        completedDurationBeforeChunk = 0
        elapsedTotalSeconds = 0
        activeChunkIndex = 0
        refreshSessionsFromStore()

        guard let finalized else {
            lastStatusMessage = "Recording was empty and was discarded."
            return
        }

        let effectiveLocked = isLocked || lockChecker.isLockedForHeadlessExecution()
        let targetProfile = profile ?? activeProfileProvider?()

        if let detachedReason = finalized.detachedFromServerReason {
            lastStatusMessage = detachedReason
        } else if MacMeetingSleepPolicy.shouldAutoUploadOnStop(
            session: finalized,
            activeProfile: targetProfile,
            isLocked: effectiveLocked,
            autoUploadRequested: autoUpload
        ), let targetProfile {
            await uploadSession(id: finalized.id, profile: targetProfile, isLocked: effectiveLocked)
        } else if !effectiveLocked && targetProfile?.id != finalized.profileID {
            lastStatusMessage = "Saved \(finalized.chunks.count) segment\(finalized.chunks.count == 1 ? "" : "s") — switch back to the recording's server to upload."
        } else {
            lastStatusMessage = "Saved \(finalized.chunks.count) segment\(finalized.chunks.count == 1 ? "" : "s") for upload."
        }
    }

    public func discardActiveRecording() {
        guard let session = activeSession else { return }
        _ = stopCurrentAVRecorderAndMeasureDuration()
        activeChunkID = nil
        activeChunkStartedAt = nil
        meteringTask?.cancel()
        meteringTask = nil
        isRecording = false
        isPaused = false
        isPausedByInterruption = false
        normalizedLevel = 0
        elapsedTotalSeconds = 0
        elapsedChunkSeconds = 0
        completedDurationBeforeChunk = 0
        activeChunkIndex = 0
        endRecordingSleepAssertion()
        audioCoordinator.releaseMicLease(for: audioLeaseID)

        store.discardSession(id: session.id)
        lastStatusMessage = "Recording discarded and local audio deleted."
        lastErrorMessage = nil
        refreshSessionsFromStore()
    }

    // MARK: - Upload, Export & Discard Pending Recordings

    public func uploadSession(
        id sessionID: UUID,
        profile: ServerProfile?,
        isLocked: Bool
    ) async {
        guard AppLockPolicy.allowsMeetingRecordingUpload(
            isLocked: isLocked || lockChecker.isLockedForHeadlessExecution()
        ) else {
            lastErrorMessage = MeetingRecorderError.appLocked.localizedDescription
            return
        }
        guard !uploadingSessionIDs.contains(sessionID) else { return }
        uploadingSessionIDs.insert(sessionID)
        lastErrorMessage = nil
        defer {
            uploadingSessionIDs.remove(sessionID)
            uploadProgressBySession.removeValue(forKey: sessionID)
            refreshSessionsFromStore()
        }

        let uploader = makeUploader(initialLocked: isLocked)
        do {
            let result = try await uploader.upload(
                sessionID: sessionID,
                profile: profile
            ) { [weak self] completed, total in
                Task { @MainActor [weak self] in
                    self?.uploadProgressBySession[sessionID] = (completed, total)
                }
            }
            let partNote = result.savedPartCount > 1 ? " (\(result.savedPartCount) parts)" : ""
            let skippedNote = result.unrecoverableChunkCount > 0
                ? " (\(result.unrecoverableChunkCount) unrecoverable segment\(result.unrecoverableChunkCount == 1 ? "" : "s") skipped)"
                : ""
            if result.followUpSent {
                lastStatusMessage = "Saved transcript\(partNote) to \(result.savedNotePath)\(skippedNote) and prompted Pocket Agent."
            } else {
                lastStatusMessage = "Saved transcript\(partNote) to \(result.savedNotePath)\(skippedNote) and deleted local audio."
            }
        } catch MeetingRecorderError.appLocked {
            lastStatusMessage = "Upload paused while PocketAgent is locked — segments remain pending."
            lastErrorMessage = nil
        } catch MeetingRecorderError.protectedDataUnavailable, MeetingRecorderError.fileAccessUnavailable {
            lastStatusMessage = "Audio segment temporarily inaccessible — will retry automatically."
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    public func uploadAllPending(
        for profile: ServerProfile?,
        isLocked: Bool
    ) async {
        guard let profile,
              AppLockPolicy.allowsMeetingRecordingUpload(
                  isLocked: isLocked || lockChecker.isLockedForHeadlessExecution()
              ) else {
            return
        }
        let pending = store.pendingUploadSessions(forProfileID: profile.id, origin: profile.origin)
            .sorted { $0.createdAt < $1.createdAt }
        for session in pending {
            guard !lockChecker.isLockedForHeadlessExecution() else { break }
            await uploadSession(id: session.id, profile: profile, isLocked: isLocked)
        }
    }

    public func discardPendingSession(id sessionID: UUID, isLocked: Bool) {
        guard AppLockPolicy.allowsMeetingRecorderPresentation(
            isLocked: isLocked || lockChecker.isLockedForHeadlessExecution()
        ) else {
            lastErrorMessage = MeetingRecorderError.appLocked.localizedDescription
            return
        }
        guard !uploadingSessionIDs.contains(sessionID) else { return }
        if store.discardSession(id: sessionID) {
            lastStatusMessage = "Deleted local audio segments."
        }
        refreshSessionsFromStore()
    }

    public func exportableChunkURLs(for sessionID: UUID, isLocked: Bool) -> [URL] {
        do {
            return try store.exportableChunkURLs(
                forSessionID: sessionID,
                isLocked: isLocked || lockChecker.isLockedForHeadlessExecution()
            )
        } catch {
            lastErrorMessage = error.localizedDescription
            return []
        }
    }

    /// Detaches active and pending recordings bound to `profile` when deleted (never
    /// stops an active recording and never deletes audio silently).
    public func handleServerDeleted(_ profile: ServerProfile) {
        let reason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile: profile,
            mutation: .deleted
        )
        _ = store.detachSessionsFromServer(
            forProfileID: profile.id,
            previousProfileName: profile.name,
            previousOrigin: profile.origin,
            reason: reason
        )
        refreshSessionsFromStore()
    }

    /// Detaches active and pending recordings when a server's origin changes so audio
    /// can never upload to a different origin while remaining available for Export/Discard.
    public func handleServerOriginChanged(previous: ServerProfile, updated: ServerProfile) {
        guard ServerLifecycleCleanupPolicy.classifyEdit(previous: previous, updated: updated) == .originChanged else {
            return
        }
        let reason = ServerLifecycleCleanupPolicy.detachedServerReason(
            previousProfile: previous,
            mutation: .originChanged
        )
        _ = store.detachSessionsFromServer(
            forProfileID: previous.id,
            previousProfileName: previous.name,
            previousOrigin: previous.origin,
            reason: reason
        )
        refreshSessionsFromStore()
    }

    // MARK: - Chunk Rollover & Metering

    private func startMeteringLoop() {
        meteringTask?.cancel()
        meteringTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 100_000_000)
                guard !Task.isCancelled, let self, self.isRecording, let avRecorder = self.recorder else {
                    break
                }
                avRecorder.updateMeters()
                let db = avRecorder.averagePower(forChannel: 0)
                let level = VoiceMemoLevelNormalizer.normalize(averagePowerDecibels: db)
                let chunkElapsed = max(
                    avRecorder.currentTime,
                    self.activeChunkStartedAt.map { Date().timeIntervalSince($0) } ?? 0
                )
                self.elapsedChunkSeconds = chunkElapsed
                self.elapsedTotalSeconds = self.completedDurationBeforeChunk + chunkElapsed
                self.normalizedLevel = level

                var nextSamples = self.meterSamples
                if !nextSamples.isEmpty {
                    nextSamples.removeFirst()
                }
                nextSamples.append(max(0.08, level))
                self.meterSamples = nextSamples

                if chunkElapsed >= self.store.chunkDurationSeconds && !self.isRollingOver {
                    self.performChunkRollover()
                }
            }
        }
    }

    private func performChunkRollover() {
        guard isRecording,
              !isRollingOver,
              let session = activeSession,
              let chunkID = activeChunkID else {
            return
        }
        isRollingOver = true
        defer { isRollingOver = false }

        let chunkElapsed = stopCurrentAVRecorderAndMeasureDuration()
        activeChunkID = nil
        activeChunkStartedAt = nil

        do {
            let outcome = try store.rolloverActiveChunk(
                sessionID: session.id,
                chunkID: chunkID,
                durationSeconds: chunkElapsed
            )
            switch outcome {
            case .continued(let nextChunk, let nextURL):
                completedDurationBeforeChunk = nextChunk.startOffsetSeconds
                activeChunkIndex = nextChunk.index
                elapsedChunkSeconds = 0
                if startAVRecorder(chunk: nextChunk, fileURL: nextURL) {
                    refreshSessionsFromStore()
                } else {
                    _ = try? store.discardFailedStartChunk(
                        sessionID: session.id,
                        chunkID: nextChunk.id,
                        fallbackState: .pausedByUser
                    )
                    endRecordingSleepAssertion()
                    audioCoordinator.releaseMicLease(for: audioLeaseID)
                    isRecording = false
                    isPaused = true
                    meteringTask?.cancel()
                    meteringTask = nil
                    refreshSessionsFromStore()
                }

            case .stoppedAtDurationCap(let cappedSession):
                handleCapReached(
                    session: cappedSession,
                    message: MeetingRecorderError.durationCapReached(
                        maxMinutes: Int(store.maxTotalDurationSeconds / 60)
                    ).localizedDescription
                )

            case .stoppedAtDiskCap(let cappedSession):
                handleCapReached(
                    session: cappedSession,
                    message: MeetingRecorderError.diskBudgetExceeded(
                        maxMegabytes: max(1, Int(store.maxTotalDiskBytes / (1024 * 1024)))
                    ).localizedDescription
                )
            }
        } catch {
            lastErrorMessage = error.localizedDescription
            refreshSessionsFromStore()
        }
    }

    private func handleCapReached(session: MeetingRecordingSession, message: String) {
        meteringTask?.cancel()
        meteringTask = nil
        isRecording = false
        isPaused = false
        isPausedByInterruption = false
        normalizedLevel = 0
        elapsedChunkSeconds = 0
        elapsedTotalSeconds = 0
        completedDurationBeforeChunk = 0
        endRecordingSleepAssertion()
        audioCoordinator.releaseMicLease(for: audioLeaseID)
        lastStatusMessage = message
        refreshSessionsFromStore()

        let isLocked = lockChecker.isLockedForHeadlessExecution()
        if let profile = activeProfileProvider?(),
           MacMeetingSleepPolicy.shouldAutoUploadOnStop(
               session: session,
               activeProfile: profile,
               isLocked: isLocked,
               autoUploadRequested: true
           ) {
            Task { @MainActor [weak self] in
                await self?.uploadSession(id: session.id, profile: profile, isLocked: false)
            }
        }
    }

    // MARK: - AVAudioRecorder, Sleep Assertion & macOS System Observers

    private func startAVRecorder(chunk: MeetingAudioChunk, fileURL: URL) -> Bool {
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: MeetingRecorderLimits.sampleRate,
            AVNumberOfChannelsKey: MeetingRecorderLimits.channelCount,
            AVEncoderBitRateKey: MeetingRecorderLimits.bitRate,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]

        do {
            let avRecorder = try AVAudioRecorder(url: fileURL, settings: settings)
            avRecorder.delegate = self
            avRecorder.isMeteringEnabled = true
            guard avRecorder.prepareToRecord(), avRecorder.record() else {
                avRecorder.delegate = nil
                avRecorder.stop()
                try? FileManager.default.removeItem(at: fileURL)
                lastErrorMessage = "Could not start meeting audio recording."
                return false
            }
            MacFileProtection.protectFile(at: fileURL)
            var mutableURL = fileURL
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? mutableURL.setResourceValues(values)

            self.recorder = avRecorder
            self.activeChunkID = chunk.id
            self.activeChunkStartedAt = Date()
            return true
        } catch {
            try? FileManager.default.removeItem(at: fileURL)
            lastErrorMessage = "Could not start meeting recording: \(error.localizedDescription)"
            return false
        }
    }

    private func stopCurrentAVRecorderAndMeasureDuration() -> TimeInterval {
        guard let avRecorder = recorder else {
            return activeChunkStartedAt.map { Date().timeIntervalSince($0) } ?? 0
        }
        let duration = max(
            avRecorder.currentTime,
            activeChunkStartedAt.map { Date().timeIntervalSince($0) } ?? 0
        )
        avRecorder.delegate = nil
        avRecorder.stop()
        self.recorder = nil
        return duration
    }

    private func beginRecordingSleepAssertion() {
        guard recordingSleepAssertion == nil else { return }
        // Prevent idle system sleep while recording (allowing display sleep / screen lock
        // so already-running background meeting recordings continue safely while locked).
        recordingSleepAssertion = ProcessInfo.processInfo.beginActivity(
            options: [.idleSystemSleepDisabled, .userInitiated],
            reason: "PocketAgent crash-safe meeting recording"
        )
    }

    private func endRecordingSleepAssertion() {
        if let token = recordingSleepAssertion {
            ProcessInfo.processInfo.endActivity(token)
            recordingSleepAssertion = nil
        }
    }

    private func installObservers() {
        let wsCenter = NSWorkspace.shared.notificationCenter

        // Full system sleep suspends CoreAudio hardware -> finalize active chunk cleanly.
        let willSleepObs = wsCenter.addObserver(
            forName: NSWorkspace.willSleepNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleSystemWillSleep()
            }
        }

        let didWakeObs = wsCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleSystemDidWake()
            }
        }
        workspaceObservers = [willSleepObs, didWakeObs]

        // Default input device switch mid-recording -> roll over cleanly to new mic.
        inputDeviceObserverToken = audioCoordinator.registerInputDeviceChangedObserver { [weak self] oldID, newID in
            guard let self else { return }
            if MacMeetingSleepPolicy.shouldRolloverOnInputDeviceChange(
                isActivelyRecording: self.isRecording,
                previousDeviceID: oldID,
                newDeviceID: newID
            ) {
                self.performChunkRollover()
            }
        }

        let nc = NotificationCenter.default

        let networkObs = nc.addObserver(
            forName: MacNetworkPathObserver.networkDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let payload = note.userInfo?[MacNetworkPathObserver.payloadUserInfoKey] as? NetworkChangeEventPayload
            Task { @MainActor [weak self] in
                guard let self, payload?.online == true else { return }
                let locked = self.lockChecker.isLockedForHeadlessExecution()
                guard AppLockPolicy.allowsMeetingRecordingUpload(isLocked: locked),
                      let profile = self.activeProfileProvider?() else {
                    return
                }
                await self.uploadAllPending(for: profile, isLocked: locked)
            }
        }

        let lockObs = nc.addObserver(
            forName: MacAppLockManager.lockStateDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let locked = (note.userInfo?[MacAppLockManager.isLockedUserInfoKey] as? Bool) ?? true
            Task { @MainActor [weak self] in
                guard let self, !locked else { return }
                // Already-running recordings kept capturing safely while locked;
                // flush any pending completed recordings now that App Lock unlocked.
                guard let profile = self.activeProfileProvider?() else { return }
                await self.uploadAllPending(for: profile, isLocked: false)
            }
        }

        notificationObservers = [networkObs, lockObs]
    }

    private func handleSystemWillSleep() {
        guard MacMeetingSleepPolicy.shouldPauseOnSystemSleep(isActivelyRecording: isRecording),
              let session = activeSession else {
            return
        }
        let chunkElapsed = stopCurrentAVRecorderAndMeasureDuration()
        let chunkID = activeChunkID
        activeChunkID = nil
        activeChunkStartedAt = nil
        meteringTask?.cancel()
        meteringTask = nil
        endRecordingSleepAssertion()
        audioCoordinator.releaseMicLease(for: audioLeaseID)

        if let updated = try? store.handleInterruptionBegan(
            sessionID: session.id,
            activeChunkID: chunkID,
            elapsedChunkSeconds: chunkElapsed
        ) {
            completedDurationBeforeChunk = updated.totalDurationSeconds
            elapsedTotalSeconds = updated.totalDurationSeconds
            elapsedChunkSeconds = 0
            normalizedLevel = 0
            isRecording = false
            isPaused = true
            isPausedByInterruption = true
            lastStatusMessage = "Paused before Mac sleep — previous segments are safely staged."
        }
        refreshSessionsFromStore()
    }

    private func handleSystemDidWake() {
        guard isPausedByInterruption, let session = activeSession else { return }
        let locked = lockChecker.isLockedForHeadlessExecution()
        let shouldAutoResume = MacMeetingSleepPolicy.shouldAutoResumeOnSystemWake(
            wasPausedBySystemSleep: true,
            isLocked: locked,
            hasAudioInputDevice: audioCoordinator.hasAudioInputDevice
        )
        _ = try? store.handleInterruptionEnded(
            sessionID: session.id,
            shouldResume: shouldAutoResume
        )
        if !shouldAutoResume {
            lastStatusMessage = "Paused across Mac sleep — click Resume or Finish & Ingest."
        }
        refreshSessionsFromStore()
    }

    private func refreshSessionsFromStore() {
        sessions = store.allSessions()
        activeSession = store.activeSession()
    }

    private func makeUploader(initialLocked: Bool) -> MeetingRecorderUploader {
        let runtimeChecker = self.lockChecker
        let dynamicChecker = ClosureHeadlessAppLockChecker {
            initialLocked || runtimeChecker.isLockedForHeadlessExecution()
        }
        return MeetingRecorderUploader(
            store: store,
            transport: URLSessionHeadlessTransport(),
            cookieProvider: cookieProvider,
            lockChecker: dynamicChecker,
            transcoder: transcoder,
            hintsStore: hintsStore,
            protectedDataChecker: StaticProtectedDataAvailabilityChecker(available: true)
        )
    }
}

extension MacLongFormAudioRecorder: AVAudioRecorderDelegate {
    public nonisolated func audioRecorderDidFinishRecording(
        _ recorder: AVAudioRecorder,
        successfully flag: Bool
    ) {
        Task { @MainActor [weak self] in
            guard let self, self.isRecording, !self.isRollingOver else { return }
            if flag {
                self.performChunkRollover()
            } else {
                self.pauseRecording()
                self.lastErrorMessage = "Audio segment interrupted — previous segments remain safe."
            }
        }
    }

    public nonisolated func audioRecorderEncodeErrorDidOccur(
        _ recorder: AVAudioRecorder,
        error: Error?
    ) {
        let message = error?.localizedDescription ?? "Audio encoding error occurred."
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.pauseRecording()
            self.lastErrorMessage = "\(message) Prior segments remain safely staged."
        }
    }
}
#endif
