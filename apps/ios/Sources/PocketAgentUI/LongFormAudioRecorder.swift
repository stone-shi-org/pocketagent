#if canImport(UIKit)
import AVFAudio
import AVFoundation
import Foundation
import PocketAgentCore
import UIKit

// MARK: - Protected Data Runtime Tracker

/// Thread-safe mirror of `UIApplication.shared.isProtectedDataAvailable` so background
/// `MeetingRecorderStore` loads and `MeetingRecorderUploader` runs never attempt to open
/// `FileProtectionType.completeUnlessOpen` files while iPhone/iPad is passcode-locked
/// (even when optional in-app App Lock is disabled).
public final class ProtectedDataRuntimeTracker: ProtectedDataAvailabilityChecker, @unchecked Sendable {
    public static let shared = ProtectedDataRuntimeTracker()

    private let lock = NSLock()
    private var available: Bool = true

    public init(initialAvailable: Bool = true) {
        self.available = initialAvailable
    }

    public func setAvailable(_ isAvailable: Bool) {
        lock.lock()
        available = isAvailable
        lock.unlock()
    }

    @MainActor
    public func syncFromApplication() {
        setAvailable(UIApplication.shared.isProtectedDataAvailable)
    }

    public func isProtectedDataAvailable() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return available
    }
}

// MARK: - AVFoundation CAF/M4A -> 16 kHz Mono PCM16 Transcoder

/// Decodes a staged audio chunk (`.caf` AAC or legacy `.m4a`) strictly in memory into raw
/// 16 kHz mono signed 16-bit little-endian PCM bytes expected by `POST /api/voice/transcribe`.
///
/// - File-open, permission, or iOS Data Protection (`completeUnlessOpen` while device locked)
///   failures throw `MeetingRecorderError.fileAccessUnavailable` (retryable; audio is kept).
/// - Confirmed container/stream corruption on a readable file throws
///   `MeetingRecorderError.corruptAudioSegment` so crash-recovered segments can fall back to
///   `"[audio segment N unrecoverable]"` when other segments decode cleanly.
public struct AVFoundationMeetingAudioTranscoder: MeetingAudioTranscoder, Sendable {
    public init() {}

    public func decodeToPCM16Mono16kHz(fileURL: URL) async throws -> (pcmData: Data, durationMs: Int) {
        try await Task.detached(priority: .userInitiated) {
            try Self.decodeSynchronously(fileURL: fileURL)
        }.value
    }

    private static func decodeSynchronously(fileURL: URL) throws -> (pcmData: Data, durationMs: Int) {
        // Step 1: Prove the file itself can be opened and read BEFORE asking AVFoundation to
        // parse its container, and measure its exact on-disk size while open. Any open/permission/
        // Data Protection error is strictly retryable and must never be misclassified as corrupt.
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
        // late permission / Data Protection error as retryable `.fileAccessUnavailable`.
        let inputFile: AVAudioFile
        do {
            inputFile = try AVAudioFile(forReading: fileURL)
        } catch {
            if MeetingRecorderError.isRetryableFileAccessError(error) {
                throw MeetingRecorderError.fileAccessUnavailable(
                    "Recorded audio segment could not be opened while protected data is unavailable: \(error.localizedDescription)"
                )
            }
            throw MeetingRecorderError.corruptAudioSegment(
                "Could not decode recorded audio segment: \(error.localizedDescription)"
            )
        }

        // Only classify a zero-frame container as `.emptyAudioSegment` when its on-disk size is
        // small enough to be a genuine header-only container; larger files that report zero length
        // (e.g. crash-truncated or damaged CAF holding minutes of audio) must be treated as corrupt.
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
        let outputFrameCapacity = AVAudioFrameCount(max(4096, ceil(Double(inputFrameCapacity) * sampleRateRatio) + 1024))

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
                // If we already recovered usable PCM from a truncated CAF segment before trailing
                // bytes failed, keep what decoded cleanly; otherwise classify access vs corruption.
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

        // We only reach here after `inputFile.length > 0` passed (the container claimed to hold
        // audio). Producing zero PCM bytes — whether via `inputFile.read` decode failure or an
        // unreadable stream — is content corruption, never an empty header-only segment.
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

// MARK: - Crash-Safe Background Long-Form Audio Recorder

/// Crash-safe background Meeting & Lecture audio recorder (PA-363, `FreeDev` + `PaidRelease`).
///
/// - Reuses `UIBackgroundModes: audio` so 5–90 minute meetings continue recording
///   reliably with the screen locked.
/// - Coordinates exclusive single-mic ownership via `AudioSessionManager` (`.meetingRecorder`).
/// - Rolls over into sequential bounded 5-minute truncation-tolerant AAC-in-CAF (`.caf`) chunks
///   backed by `MeetingRecorderStore` (`FileProtectionType.completeUnlessOpen` + atomic `manifest.json`)
///   so OS kill, battery drop, or phone call interruptions never lose completed segments.
/// - Auto-uploads pending recordings on stop or network reconnect (strictly when unlocked and
///   matching the recording's originating server profile), re-checking App Lock dynamically before
///   every chunk and ingest step, and deletes local audio chunks immediately upon confirmed Notes
///   save or explicit discard.
@MainActor
public final class LongFormAudioRecorder: NSObject, ObservableObject {
    public static let shared = LongFormAudioRecorder()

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
    private let cookieProvider: SessionCookieProvider
    private let transcoder: MeetingAudioTranscoder
    private let lockChecker: HeadlessAppLockChecker
    private let protectedDataChecker: ProtectedDataAvailabilityChecker
    private var recorder: AVAudioRecorder?
    private var activeChunkID: UUID?
    private var activeChunkStartedAt: Date?
    private var completedDurationBeforeChunk: TimeInterval = 0
    private var meteringTask: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    private var activeProfileProvider: (() -> ServerProfile?)?
    private var isRollingOver = false

    public init(
        store: MeetingRecorderStore? = nil,
        cookieProvider: SessionCookieProvider = ZeroLoadSessionCookieProvider(),
        transcoder: MeetingAudioTranscoder = AVFoundationMeetingAudioTranscoder(),
        lockChecker: HeadlessAppLockChecker = ClosureHeadlessAppLockChecker {
            AppLockRuntimeTracker.shared.isLockedForHeadlessExecution()
        },
        protectedDataChecker: ProtectedDataAvailabilityChecker = ProtectedDataRuntimeTracker.shared
    ) {
        ProtectedDataRuntimeTracker.shared.syncFromApplication()
        self.store = store ?? MeetingRecorderStore(protectedDataChecker: protectedDataChecker)
        self.cookieProvider = cookieProvider
        self.transcoder = transcoder
        self.lockChecker = lockChecker
        self.protectedDataChecker = protectedDataChecker
        super.init()
        refreshSessionsFromStore()
        installObservers()
    }

    /// Registers the active `ServerProfile` lookup closure used for automatic reconnect uploads.
    public func configureActiveProfileProvider(_ provider: @escaping () -> ServerProfile?) {
        activeProfileProvider = provider
    }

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

    /// Pending recordings detached from a removed or URL-changed server (never silently
    /// deleted; surfaced with Export Audio and explicit user Discard controls).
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
        let granted = await requestMicrophonePermission()
        isRequestingPermission = false
        guard granted else {
            lastErrorMessage = "Microphone access is required to record meetings. Enable it in iOS Settings."
            return
        }

        let leaseResult = AudioSessionManager.shared.acquireMicLease(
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
                isLocked: isLocked
            )
        } catch {
            AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)
            lastErrorMessage = error.localizedDescription
            return
        }

        guard configureBackgroundAudioSessionAndStartRecorder(
            session: begun.session,
            chunk: begun.chunk,
            fileURL: begun.fileURL
        ) else {
            store.discardSession(id: begun.session.id)
            AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)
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
        guard AppLockPolicy.allowsMeetingRecordingStart(isLocked: isLocked) else {
            lastErrorMessage = MeetingRecorderError.appLocked.localizedDescription
            return
        }
        guard isPaused, let session = activeSession else { return }

        let leaseResult = AudioSessionManager.shared.acquireMicLease(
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
            resumed = try store.resumeByUser(sessionID: session.id, isLocked: isLocked)
        } catch {
            AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)
            lastErrorMessage = error.localizedDescription
            return
        }

        guard configureBackgroundAudioSessionAndStartRecorder(
            session: resumed.session,
            chunk: resumed.chunk,
            fileURL: resumed.fileURL
        ) else {
            _ = try? store.discardFailedStartChunk(
                sessionID: resumed.session.id,
                chunkID: resumed.chunk.id,
                fallbackState: isPausedByInterruption ? .pausedByInterruption : .pausedByUser
            )
            AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)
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
        refreshSessionsFromStore()
        startMeteringLoop()
    }

    /// Stops the active recording cleanly, releases the microphone lease, and automatically
    /// begins sequential upload + Notes ingest when unlocked & online.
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
        AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)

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

        ProtectedDataRuntimeTracker.shared.syncFromApplication()
        if let detachedReason = finalized.detachedFromServerReason {
            lastStatusMessage = detachedReason
        } else if autoUpload
            && !isLocked
            && !lockChecker.isLockedForHeadlessExecution()
            && protectedDataChecker.isProtectedDataAvailable() {
            let targetProfile = profile ?? activeProfileProvider?()
            let originMatches = finalized.originSerialized == nil
                || targetProfile?.origin?.serialized.lowercased() == finalized.originSerialized
            if let targetProfile, targetProfile.id == finalized.profileID, originMatches {
                await uploadSession(id: finalized.id, profile: targetProfile, isLocked: isLocked)
            } else {
                lastStatusMessage = "Saved \(finalized.chunks.count) segment\(finalized.chunks.count == 1 ? "" : "s") — switch back to the recording's server to upload."
            }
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
        AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)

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
        ProtectedDataRuntimeTracker.shared.syncFromApplication()
        guard AppLockPolicy.allowsMeetingRecordingUpload(
            isLocked: isLocked || lockChecker.isLockedForHeadlessExecution()
        ) else {
            lastErrorMessage = MeetingRecorderError.appLocked.localizedDescription
            return
        }
        guard protectedDataChecker.isProtectedDataAvailable() else {
            lastStatusMessage = "Device is locked — pending recordings will upload automatically after unlock."
            lastErrorMessage = nil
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
                lastStatusMessage = "Saved transcript\(partNote) to \(result.savedNotePath)\(skippedNote) and cleaned up local audio."
            }
            HapticsManager.shared.trigger(.success, isLocked: isLocked || lockChecker.isLockedForHeadlessExecution())
        } catch MeetingRecorderError.appLocked {
            lastStatusMessage = "Upload paused while PocketAgent is locked — segments remain pending."
            lastErrorMessage = nil
        } catch MeetingRecorderError.protectedDataUnavailable, MeetingRecorderError.fileAccessUnavailable {
            lastStatusMessage = "Device is locked — pending recordings will upload automatically after unlock."
            lastErrorMessage = nil
        } catch {
            lastErrorMessage = error.localizedDescription
            HapticsManager.shared.trigger(.warning, isLocked: isLocked || lockChecker.isLockedForHeadlessExecution())
        }
    }

    public func uploadAllPending(
        for profile: ServerProfile?,
        isLocked: Bool
    ) async {
        ProtectedDataRuntimeTracker.shared.syncFromApplication()
        if protectedDataChecker.isProtectedDataAvailable(), store.reloadIfManifestDeferred() {
            refreshSessionsFromStore()
        }
        guard let profile,
              AppLockPolicy.allowsMeetingRecordingUpload(
                  isLocked: isLocked || lockChecker.isLockedForHeadlessExecution()
              ),
              protectedDataChecker.isProtectedDataAvailable() else {
            return
        }
        let pending = store.pendingUploadSessions(forProfileID: profile.id, origin: profile.origin)
            .sorted { $0.createdAt < $1.createdAt }
        for session in pending {
            guard !lockChecker.isLockedForHeadlessExecution(),
                  protectedDataChecker.isProtectedDataAvailable() else { break }
            await uploadSession(id: session.id, profile: profile, isLocked: isLocked)
        }
    }

    public func discardPendingSession(id sessionID: UUID, isLocked: Bool) {
        guard AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: isLocked) else {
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
            return try store.exportableChunkURLs(forSessionID: sessionID, isLocked: isLocked)
        } catch {
            lastErrorMessage = error.localizedDescription
            return []
        }
    }

    /// Detaches active and pending recordings bound to `profile` when that server is
    /// deleted. Preserves the epic invariant ("meeting audio is kept until confirmed
    /// upload or explicit user discard"): NEVER stops an active recording and NEVER
    /// deletes audio files silently.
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

    /// Detaches active and pending recordings bound to `previous` when that server's
    /// normalized origin changes so audio can never be uploaded to `updated`'s new
    /// origin while staying available for Export Audio or explicit user Discard.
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
                if let updatedSession = store.session(id: session.id),
                   configureBackgroundAudioSessionAndStartRecorder(
                       session: updatedSession,
                       chunk: nextChunk,
                       fileURL: nextURL
                   ) {
                    refreshSessionsFromStore()
                } else {
                    // Drop the unstarted chunk completely (including any header-only stub created
                    // by prepareToRecord) while keeping all already-completed segments intact.
                    _ = try? store.discardFailedStartChunk(
                        sessionID: session.id,
                        chunkID: nextChunk.id,
                        fallbackState: .pausedByUser
                    )
                    AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)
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
        AudioSessionManager.shared.releaseMicLease(for: audioLeaseID)
        lastStatusMessage = message
        refreshSessionsFromStore()

        // Auto-upload only if App Lock is off, OS protected data is available (device unlocked),
        // and the originating server is active; otherwise keep pending until unlock.
        ProtectedDataRuntimeTracker.shared.syncFromApplication()
        let isLocked = lockChecker.isLockedForHeadlessExecution()
        if !isLocked,
           protectedDataChecker.isProtectedDataAvailable(),
           let profile = activeProfileProvider?(),
           profile.id == session.profileID {
            Task { @MainActor [weak self] in
                await self?.uploadSession(id: session.id, profile: profile, isLocked: false)
            }
        }
    }

    // MARK: - AVAudioSession & Interruption Observers

    private func configureBackgroundAudioSessionAndStartRecorder(
        session: MeetingRecordingSession,
        chunk: MeetingAudioChunk,
        fileURL: URL
    ) -> Bool {
        let audioSession = AVAudioSession.sharedInstance()
        do {
            try audioSession.setCategory(
                .playAndRecord,
                mode: .default,
                options: [.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker]
            )
            try audioSession.setActive(true, options: [])
        } catch {
            // Continue attempting to initialize AVAudioRecorder; if audio hardware is
            // unavailable (e.g., simulator without mic), failure surfaces cleanly below.
        }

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
            try? FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.completeUnlessOpen],
                ofItemAtPath: fileURL.path
            )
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

    private func installObservers() {
        let center = NotificationCenter.default

        let interruptionObs = center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            let typeRaw = (notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue
            let optionsRaw = (notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? NSNumber)?.uintValue ?? 0
            Task { @MainActor [weak self] in
                self?.handleAudioInterruption(typeRaw: typeRaw, optionsRaw: optionsRaw)
            }
        }

        let resetObs = center.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleMediaServicesReset()
            }
        }

        let networkObs = center.addObserver(
            forName: NetworkPathObserver.networkDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let payload = notification.userInfo?[NetworkPathObserver.payloadUserInfoKey] as? NetworkChangeEventPayload
            Task { @MainActor [weak self] in
                guard let self, payload?.online == true else { return }
                ProtectedDataRuntimeTracker.shared.syncFromApplication()
                let isLocked = self.lockChecker.isLockedForHeadlessExecution()
                guard AppLockPolicy.allowsMeetingRecordingUpload(isLocked: isLocked),
                      self.protectedDataChecker.isProtectedDataAvailable(),
                      let profile = self.activeProfileProvider?() else {
                    return
                }
                await self.uploadAllPending(for: profile, isLocked: isLocked)
            }
        }

        let protectedUnavailableObs = center.addObserver(
            forName: UIApplication.protectedDataWillBecomeUnavailableNotification,
            object: nil,
            queue: .main
        ) { _ in
            ProtectedDataRuntimeTracker.shared.setAvailable(false)
        }

        let protectedAvailableObs = center.addObserver(
            forName: UIApplication.protectedDataDidBecomeAvailableNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            ProtectedDataRuntimeTracker.shared.setAvailable(true)
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.store.reloadIfManifestDeferred() {
                    self.refreshSessionsFromStore()
                }
                let isLocked = self.lockChecker.isLockedForHeadlessExecution()
                guard AppLockPolicy.allowsMeetingRecordingUpload(isLocked: isLocked),
                      let profile = self.activeProfileProvider?() else {
                    return
                }
                await self.uploadAllPending(for: profile, isLocked: isLocked)
            }
        }

        observers = [interruptionObs, resetObs, networkObs, protectedUnavailableObs, protectedAvailableObs]
    }

    private func handleAudioInterruption(typeRaw: UInt?, optionsRaw: UInt) {
        guard let typeRaw,
              let type = AVAudioSession.InterruptionType(rawValue: typeRaw),
              let session = activeSession else {
            return
        }
        switch type {
        case .began:
            guard isRecording else { return }
            let chunkElapsed = stopCurrentAVRecorderAndMeasureDuration()
            let chunkID = activeChunkID
            activeChunkID = nil
            activeChunkStartedAt = nil
            meteringTask?.cancel()
            meteringTask = nil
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
                lastStatusMessage = "Paused for phone call — previous segments are safely staged."
            }
            refreshSessionsFromStore()

        case .ended:
            guard isPausedByInterruption else { return }
            let options = AVAudioSession.InterruptionOptions(rawValue: optionsRaw)
            let shouldResume = options.contains(.shouldResume)
            guard let outcome = try? store.handleInterruptionEnded(
                sessionID: session.id,
                shouldResume: shouldResume
            ) else {
                return
            }
            switch outcome {
            case .resumed(let nextChunk, let nextURL):
                if let updated = store.session(id: session.id),
                   configureBackgroundAudioSessionAndStartRecorder(
                       session: updated,
                       chunk: nextChunk,
                       fileURL: nextURL
                   ) {
                    completedDurationBeforeChunk = nextChunk.startOffsetSeconds
                    activeChunkIndex = nextChunk.index
                    elapsedChunkSeconds = 0
                    isRecording = true
                    isPaused = false
                    isPausedByInterruption = false
                    lastStatusMessage = "Resumed recording after interruption."
                    startMeteringLoop()
                } else {
                    _ = try? store.discardFailedStartChunk(
                        sessionID: session.id,
                        chunkID: nextChunk.id,
                        fallbackState: .pausedByInterruption
                    )
                    isRecording = false
                    isPaused = true
                    isPausedByInterruption = true
                }
            case .stayedPaused:
                isRecording = false
                isPaused = true
                isPausedByInterruption = true
                lastStatusMessage = "Paused after interruption — tap Resume or Stop & Upload."
            case .stoppedAtCap(let capped):
                handleCapReached(session: capped, message: "Recording limit reached; segments ready to upload.")
            }
            refreshSessionsFromStore()

        @unknown default:
            break
        }
    }

    private func handleMediaServicesReset() {
        guard isRecording else { return }
        performChunkRollover()
    }

    private func refreshSessionsFromStore() {
        ProtectedDataRuntimeTracker.shared.syncFromApplication()
        if protectedDataChecker.isProtectedDataAvailable() {
            _ = store.reloadIfManifestDeferred()
        }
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
            hintsStore: SharedContainerCoordinator.shared.hintsStore,
            protectedDataChecker: protectedDataChecker
        )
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

extension LongFormAudioRecorder: AVAudioRecorderDelegate {
    public nonisolated func audioRecorderDidFinishRecording(
        _ recorder: AVAudioRecorder,
        successfully flag: Bool
    ) {
        Task { @MainActor [weak self] in
            guard let self, self.isRecording, !self.isRollingOver else { return }
            if flag {
                self.performChunkRollover()
            } else {
                // Close chunk safely on unexpected finish rather than discarding prior segments.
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
