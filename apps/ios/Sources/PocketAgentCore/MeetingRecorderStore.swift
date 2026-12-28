import Foundation

// MARK: - Limits & Configuration

/// Safety bounds and encoding settings for PA-363 crash-safe long-form meeting
/// and lecture recording.
///
/// Privacy & safety invariants:
/// - Meeting audio lives strictly in app-private staging (`isExcludedFromBackup = true`,
///   `FileProtectionType.completeUnlessOpen` on iOS) — never in App Group, iCloud,
///   Spotlight, or logs.
/// - Local audio chunk files are deleted immediately once server upload & Notes save
///   are confirmed, or upon explicit user discard.
/// - Never auto-approves edits or tool calls when triggering optional Pocket Agent
///   follow-up summaries.
public enum MeetingRecorderLimits {
    /// Default sequential chunk duration (5 minutes = 300 s; ~2.4 MB AAC at 64 kbps,
    /// and 9.6 MB decoded 16 kHz mono PCM16 — safely under server's 10 MiB `MAX_VOICE_AUDIO_BYTES`).
    public static let defaultChunkDurationSeconds: TimeInterval = 5 * 60
    /// Hard total duration cap per recording session (120 minutes = 7,200 s).
    public static let maxTotalDurationSeconds: TimeInterval = 120 * 60
    /// Bounded total on-disk staging budget across all pending recordings (128 MiB).
    public static let maxTotalDiskBytes: Int64 = 128 * 1024 * 1024
    /// Maximum byte size permitted for a single audio chunk file (20 MiB).
    public static let maxSingleChunkBytes: Int64 = 20 * 1024 * 1024
    /// Maximum simultaneous pending/failed recordings kept in staging.
    public static let maxPendingRecordings: Int = 24
    /// Maximum title length (Unicode scalars).
    public static let maxTitleScalars: Int = 120
    /// Maximum follow-up prompt length (Unicode scalars).
    public static let maxFollowUpPromptScalars: Int = 600
    /// Maximum continuity tail forwarded as `prompt` to `POST /api/voice/transcribe`
    /// (well under the server's 500-char cap).
    public static let maxContinuityPromptChars: Int = 240

    /// Truncation-tolerant AAC-in-CAF recording parameters (unlike MP4/M4A whose `moov`
    /// atom is only written on clean stop, Apple's Core Audio Format writes its header upfront
    /// so segments interrupted by OS kill or battery drop remain decodable up to the last
    /// flushed AAC packet; legacy `.m4a` chunks are still decoded and cleaned up seamlessly).
    public static let sampleRate: Double = 44_100
    public static let channelCount: Int = 1
    public static let bitRate: Int = 64_000
    public static let mimeType = "audio/x-caf"
    public static let fileExtension = "caf"

    /// Wire format expected by `POST /api/voice/transcribe` (`VoiceAudioUpload`).
    public static let transcribeSampleRateHz: Double = 16_000
    public static let transcribeBytesPerSecond: Int = 32_000 // 16 kHz * mono * 16-bit PCM
    /// Max raw PCM16 bytes per single `POST /api/voice/transcribe` request (~5 min = 9.6 MB < 10 MiB server cap).
    public static let maxSingleTranscribePCMBytes: Int = 9_600_000
    /// Fallback slice size (~20 s = 640 KB raw -> ~853 KB base64) if an older server enforces a 1 MiB body limit (HTTP 413).
    public static let fallback413SlicePCMBytes: Int = 640_000

    /// Maximum UTF-16 code units per `POST /api/notes/vaults/:id/capture` request
    /// (safely below server `LIMITS.maxInputChars = 128 * 1024 = 131_072` JS characters).
    public static let maxCapturePartUTF16Length: Int = 120_000
    /// Maximum title characters accepted by `NoteCaptureRequest.title`.
    public static let maxCaptureTitleChars: Int = 120

    public static let stagingDirectoryName = "PocketAgentMeetingStaging"
    public static let manifestFileName = "manifest.json"
    public static let corruptManifestPrefix = "manifest.corrupt-"
    public static let defaultFollowUpPrompt =
        "Summarize this meeting transcript, list key decisions, and extract action items with owners and next steps."
}

/// Pure Foundation classifier distinguishing genuine header-only empty audio containers
/// (e.g. a CAF/M4A file created by `prepareToRecord()` with zero audio frames) from
/// larger files that hold real audio payload bytes and must be treated as corrupt if
/// they report zero frames or fail to decode.
public enum MeetingEmptySegmentClassifier {
    /// Maximum on-disk byte size for a genuine header-only CAF/M4A segment (32 KiB).
    ///
    /// On iOS CoreAudio, an AAC-in-CAF file opened for writing with zero recorded audio frames
    /// occupies 28,672 bytes (28 KiB: `caff` + `desc` + `kuki` + `pakt` + pre-allocated `free`
    /// padding + empty `data` chunk). Setting the ceiling to 32,768 bytes (28 KiB + 4 KiB
    /// margin) accommodates real header-only files while ensuring damaged/truncated segments
    /// holding real audio payload (> 32 KiB) are never misclassified as empty and silently
    /// omitted or deleted.
    public static let maxHeaderOnlyFileBytes: Int64 = 32 * 1024

    /// Returns `true` only when `fileSizeBytes` is non-negative and within the header-only
    /// byte ceiling (`0 ... maxHeaderOnlyFileBytes`). Any larger file that reports zero
    /// frames or decodes to zero PCM must be treated as `.corruptAudioSegment`.
    public static func isHeaderOnly(fileSizeBytes: Int64) -> Bool {
        fileSizeBytes >= 0 && fileSizeBytes <= maxHeaderOnlyFileBytes
    }
}

// MARK: - Domain Types

/// Target inside the chosen Notes vault where the stitched transcript lands.
public enum MeetingNotesDestination: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case dailyNote = "daily"
    case inboxNote = "inbox"
    case knowledgeRaw = "knowledge-raw"

    public var displayName: String {
        switch self {
        case .dailyNote: return "Daily Note"
        case .inboxNote: return "Notes Inbox"
        case .knowledgeRaw: return "Knowledge Studio (raw/)"
        }
    }

    public var systemImage: String {
        switch self {
        case .dailyNote: return "calendar"
        case .inboxNote: return "tray.and.arrow.down"
        case .knowledgeRaw: return "books.vertical"
        }
    }
}

/// Per-chunk lifecycle state persisted atomically in the staging manifest.
public enum MeetingChunkStatus: String, Codable, Equatable, Hashable, Sendable {
    /// Currently open and being written by the recorder.
    case recording
    /// Closed cleanly on disk and ready for transcription upload.
    case staged
    /// Confirmed transcribed by `POST /api/voice/transcribe` (skipped on retry).
    case transcribed
    /// Audio file was truncated or corrupt after a crash and could not be decoded;
    /// replaced with a clear placeholder in the stitched transcript so good chunks still ingest.
    case unrecoverable
    /// File opened cleanly as a valid audio container but contained zero decodable audio frames
    /// (e.g. a header-only segment). Omitted neutrally from the stitched transcript and deleted
    /// only together with the rest of the session after a confirmed Notes ingest.
    case empty
    /// Last transcription attempt failed (retried idempotently on next upload).
    case failed
}

/// Overall lifecycle state of a crash-safe meeting recording session.
public enum MeetingRecordingState: String, Codable, Equatable, Hashable, Sendable {
    case recording
    case pausedByInterruption = "paused_interruption"
    case pausedByUser = "paused_user"
    case pendingUpload = "pending_upload"
    case uploading
    case failed
    case completed

    public var isActiveSession: Bool {
        switch self {
        case .recording, .pausedByInterruption, .pausedByUser:
            return true
        case .pendingUpload, .uploading, .failed, .completed:
            return false
        }
    }
}

/// Typed errors thrown by `MeetingRecorderStore` and `MeetingRecorderUploader`.
public enum MeetingRecorderError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case protectedDataUnavailable
    case signedOut
    case notConfigured
    case serverProfileMismatch
    case invalidServerURL
    case crossOriginRedirectRefused
    case alreadyRecording
    case sessionNotFound
    case chunkNotFound
    case invalidState(String)
    case durationCapReached(maxMinutes: Int)
    case diskBudgetExceeded(maxMegabytes: Int)
    case maxPendingRecordingsReached(maxCount: Int)
    case unsafePath
    case emptyAudio
    case emptyAudioSegment
    case fileAccessUnavailable(String)
    case corruptAudioSegment(String)
    case noDecodableAudio
    case noVaultAvailable
    case transcriptionFailed(String)
    case notesSaveFailed(String)
    case followUpFailed(String)
    case ioFailed(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to use the meeting recorder."
        case .protectedDataUnavailable:
            return "Unlock iPhone or iPad to read and upload protected meeting recordings."
        case .signedOut:
            return "Sign in to PocketAgent to upload meeting transcripts."
        case .notConfigured:
            return "Connect a PocketAgent server before uploading."
        case .serverProfileMismatch:
            return "This recording belongs to a different server. Switch to its original server to upload."
        case .invalidServerURL:
            return "The configured server URL is invalid."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .alreadyRecording:
            return "Another meeting recording is already active."
        case .sessionNotFound:
            return "Meeting recording could not be found."
        case .chunkNotFound:
            return "Audio segment could not be found."
        case .invalidState(let message):
            return message
        case .durationCapReached(let maxMinutes):
            return "Reached the \(maxMinutes)-minute recording limit. Saved all completed segments."
        case .diskBudgetExceeded(let maxMegabytes):
            return "Reached the \(maxMegabytes) MB local recording budget. Upload or delete pending recordings to free space."
        case .maxPendingRecordingsReached(let maxCount):
            return "Maximum of \(maxCount) pending recordings reached. Upload or delete an older recording first."
        case .unsafePath:
            return "Refused access outside the meeting staging directory."
        case .emptyAudio:
            return "Recording contained no audio data."
        case .emptyAudioSegment:
            return "Audio segment contained no recorded audio frames."
        case .fileAccessUnavailable(let msg):
            return msg.isEmpty ? "Audio segment is temporarily inaccessible while the device is locked — will retry after unlock." : msg
        case .corruptAudioSegment(let msg):
            return msg.isEmpty ? "Audio segment was corrupted and could not be decoded." : msg
        case .noDecodableAudio:
            return "No audio segments could be decoded. Export the audio or delete this pending recording."
        case .noVaultAvailable:
            return "Select a Notes vault before uploading."
        case .transcriptionFailed(let msg):
            return msg.isEmpty ? "Audio transcription failed." : msg
        case .notesSaveFailed(let msg):
            return msg.isEmpty ? "Could not save transcript to Notes." : msg
        case .followUpFailed(let msg):
            return msg.isEmpty ? "Saved transcript, but follow-up agent prompt failed." : msg
        case .ioFailed(let msg):
            return msg.isEmpty ? "Local staging storage error." : msg
        }
    }

    /// Returns `true` when `error` (or an underlying error in its chain) represents a
    /// retryable file-open / permission / iOS Data Protection failure rather than
    /// malformed audio content.
    public static func isRetryableFileAccessError(_ error: Error) -> Bool {
        if let recorderError = error as? MeetingRecorderError {
            switch recorderError {
            case .protectedDataUnavailable, .fileAccessUnavailable:
                return true
            default:
                return false
            }
        }
        var current: NSError? = error as NSError
        var depth = 0
        while let nsError = current, depth < 6 {
            depth += 1
            switch nsError.domain {
            case NSCocoaErrorDomain:
                if nsError.code == NSFileReadNoPermissionError
                    || nsError.code == NSFileWriteNoPermissionError
                    || nsError.code == NSFileLockingError
                    || nsError.code == NSFileReadUnknownError {
                    return true
                }
            case NSPOSIXErrorDomain:
                // EPERM (1), EINTR (4), EACCES (13), EBUSY (16), EAGAIN (35)
                if nsError.code == 1
                    || nsError.code == 4
                    || nsError.code == 13
                    || nsError.code == 16
                    || nsError.code == 35 {
                    return true
                }
            case NSOSStatusErrorDomain:
                // permErr (-54), afpAccessDenied (-5000), errSecInteractionNotAllowed (-25308),
                // kAudioFilePermissionsError ('prm?' = 0x70726D3F = 1886547263),
                // kAudioFileNotOpenError ('opn?' = 0x6F706E3F = 1869627199)
                if nsError.code == -54
                    || nsError.code == -5000
                    || nsError.code == -25308
                    || nsError.code == 1_886_547_263
                    || nsError.code == 1_869_627_199 {
                    return true
                }
            default:
                break
            }
            current = nsError.userInfo[NSUnderlyingErrorKey] as? NSError
        }
        return false
    }
}

/// Foundation-only seam reporting whether OS Data Protection (`completeUnlessOpen`)
/// files are currently readable (wired to `UIApplication.shared.isProtectedDataAvailable` on iOS).
public protocol ProtectedDataAvailabilityChecker: Sendable {
    func isProtectedDataAvailable() -> Bool
}

public struct StaticProtectedDataAvailabilityChecker: ProtectedDataAvailabilityChecker, Sendable {
    public let available: Bool

    public init(available: Bool) {
        self.available = available
    }

    public func isProtectedDataAvailable() -> Bool { available }
}

public struct ClosureProtectedDataAvailabilityChecker: ProtectedDataAvailabilityChecker, Sendable {
    private let evaluator: @Sendable () -> Bool

    public init(_ evaluator: @escaping @Sendable () -> Bool) {
        self.evaluator = evaluator
    }

    public func isProtectedDataAvailable() -> Bool { evaluator() }
}

/// One sequential bounded audio segment belonging to a `MeetingRecordingSession`.
public struct MeetingAudioChunk: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: UUID
    public let index: Int
    public let fileName: String
    /// Stable client idempotency key sent on `POST /api/voice/transcribe` (`Idempotency-Key` header).
    public let idempotencyKey: String
    /// Cumulative start time from the beginning of the meeting (seconds).
    public let startOffsetSeconds: TimeInterval
    public var durationSeconds: TimeInterval
    public var byteCount: Int64
    public var status: MeetingChunkStatus
    /// True when this segment was still `.recording` during an OS kill / battery drop and
    /// recovered on relaunch without a clean `AVAudioRecorder.stop()`.
    public var recoveredFromCrash: Bool
    /// Transient transcribed text stored only until confirmed Notes save or discard.
    public var transcriptText: String?
    public var lastError: String?
    public let createdAt: Date
    public var closedAt: Date?

    public init(
        id: UUID = UUID(),
        index: Int,
        fileName: String,
        idempotencyKey: String,
        startOffsetSeconds: TimeInterval,
        durationSeconds: TimeInterval = 0,
        byteCount: Int64 = 0,
        status: MeetingChunkStatus = .recording,
        recoveredFromCrash: Bool = false,
        transcriptText: String? = nil,
        lastError: String? = nil,
        createdAt: Date = Date(),
        closedAt: Date? = nil
    ) {
        self.id = id
        self.index = max(0, index)
        self.fileName = FilenameSanitizer.sanitize(
            fileName,
            fallback: "chunk-\(max(0, index)).\(MeetingRecorderLimits.fileExtension)"
        )
        self.idempotencyKey = idempotencyKey
        self.startOffsetSeconds = max(0, startOffsetSeconds)
        self.durationSeconds = max(0, durationSeconds)
        self.byteCount = max(0, byteCount)
        self.status = status
        self.recoveredFromCrash = recoveredFromCrash
        self.transcriptText = transcriptText
        self.lastError = lastError
        self.createdAt = createdAt
        self.closedAt = closedAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, index, fileName, idempotencyKey, startOffsetSeconds, durationSeconds
        case byteCount, status, recoveredFromCrash, transcriptText, lastError, createdAt, closedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(UUID.self, forKey: .id)
        self.index = try c.decode(Int.self, forKey: .index)
        self.fileName = try c.decode(String.self, forKey: .fileName)
        self.idempotencyKey = try c.decode(String.self, forKey: .idempotencyKey)
        self.startOffsetSeconds = try c.decode(TimeInterval.self, forKey: .startOffsetSeconds)
        self.durationSeconds = try c.decode(TimeInterval.self, forKey: .durationSeconds)
        self.byteCount = try c.decode(Int64.self, forKey: .byteCount)
        self.status = try c.decode(MeetingChunkStatus.self, forKey: .status)
        self.recoveredFromCrash = try c.decodeIfPresent(Bool.self, forKey: .recoveredFromCrash) ?? false
        self.transcriptText = try c.decodeIfPresent(String.self, forKey: .transcriptText)
        self.lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
        self.createdAt = try c.decode(Date.self, forKey: .createdAt)
        self.closedAt = try c.decodeIfPresent(Date.self, forKey: .closedAt)
    }

    public var endOffsetSeconds: TimeInterval {
        startOffsetSeconds + durationSeconds
    }

    /// Human-readable stitched-transcript placeholder inserted when a crash-corrupted
    /// segment cannot be decoded, allowing all remaining good chunks to ingest cleanly.
    public var unrecoverablePlaceholder: String {
        "[audio segment \(index + 1) unrecoverable]"
    }
}

/// Persistent manifest record for one crash-safe meeting or lecture recording.
public struct MeetingRecordingSession: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: UUID
    public let profileID: UUID
    public var hostID: String?
    public var vaultID: String?
    public var vaultName: String?
    public var title: String
    public var destination: MeetingNotesDestination
    /// Opt-in follow-up prompt ("Summarize & extract action items") sent to the vault's
    /// Pocket Agent after transcript ingest. Never auto-approves edits.
    public var triggerFollowUpAgent: Bool
    public var followUpWorkspaceID: String?
    public var followUpPrompt: String
    /// Deterministic client idempotency key forwarded to `POST /api/notes/vaults/:id/capture`.
    public let captureID: String
    /// Deterministic vault-relative path when saving into Knowledge Studio `raw/`.
    public var plannedRawNotePath: String?
    public var savedNotePath: String?
    /// Number of ordered `/capture` parts already confirmed saved during a multi-part upload.
    public var savedCapturePartCount: Int
    public var followUpChatID: String?
    public var followUpSent: Bool
    public var state: MeetingRecordingState
    public var chunks: [MeetingAudioChunk]
    public let createdAt: Date
    public var updatedAt: Date
    public var endedAt: Date?
    public var lastError: String?
    public var interruptionCount: Int
    public var hitDurationCap: Bool
    public var hitDiskCap: Bool
    /// Normalized origin (`scheme://host[:port]`) where this recording was started,
    /// preventing uploads to a different origin if the profile's URL is later edited.
    public var originSerialized: String?
    /// Non-secret display label of the server where this recording was started.
    public var serverLabel: String?
    /// Non-nil when the originating server was removed or changed to a different origin.
    /// Audio segments remain intact on disk until explicit user Export/Discard; automatic
    /// and manual uploads to mismatched servers are strictly refused.
    public var detachedFromServerReason: String?

    public init(
        id: UUID = UUID(),
        profileID: UUID,
        hostID: String? = nil,
        vaultID: String? = nil,
        vaultName: String? = nil,
        title: String,
        destination: MeetingNotesDestination = .inboxNote,
        triggerFollowUpAgent: Bool = false,
        followUpWorkspaceID: String? = nil,
        followUpPrompt: String = MeetingRecorderLimits.defaultFollowUpPrompt,
        captureID: String? = nil,
        plannedRawNotePath: String? = nil,
        savedNotePath: String? = nil,
        savedCapturePartCount: Int = 0,
        followUpChatID: String? = nil,
        followUpSent: Bool = false,
        state: MeetingRecordingState = .recording,
        chunks: [MeetingAudioChunk] = [],
        createdAt: Date = Date(),
        updatedAt: Date? = nil,
        endedAt: Date? = nil,
        lastError: String? = nil,
        interruptionCount: Int = 0,
        hitDurationCap: Bool = false,
        hitDiskCap: Bool = false,
        originSerialized: String? = nil,
        serverLabel: String? = nil,
        detachedFromServerReason: String? = nil
    ) {
        self.id = id
        self.profileID = profileID
        self.hostID = Self.cleanOptionalID(hostID)
        self.vaultID = Self.cleanOptionalID(vaultID)
        self.vaultName = Self.cleanOptionalLabel(vaultName)
        self.title = Self.sanitizeTitle(title, fallbackDate: createdAt)
        self.destination = destination
        self.triggerFollowUpAgent = triggerFollowUpAgent
        self.followUpWorkspaceID = Self.cleanOptionalID(followUpWorkspaceID)
        let cleanPrompt = Self.sanitizeFollowUpPrompt(followUpPrompt)
        self.followUpPrompt = cleanPrompt.isEmpty ? MeetingRecorderLimits.defaultFollowUpPrompt : cleanPrompt
        let cleanCapture = captureID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.captureID = cleanCapture.isEmpty ? "meeting-\(id.uuidString.lowercased())" : cleanCapture
        self.plannedRawNotePath = plannedRawNotePath
        self.savedNotePath = savedNotePath
        self.savedCapturePartCount = max(0, savedCapturePartCount)
        self.followUpChatID = followUpChatID
        self.followUpSent = followUpSent
        self.state = state
        self.chunks = chunks.sorted { $0.index < $1.index }
        self.createdAt = createdAt
        self.updatedAt = updatedAt ?? createdAt
        self.endedAt = endedAt
        self.lastError = lastError
        self.interruptionCount = max(0, interruptionCount)
        self.hitDurationCap = hitDurationCap
        self.hitDiskCap = hitDiskCap
        self.originSerialized = originSerialized?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self.serverLabel = Self.cleanOptionalLabel(serverLabel)
        self.detachedFromServerReason = detachedFromServerReason
    }

    private enum CodingKeys: String, CodingKey {
        case id, profileID, hostID, vaultID, vaultName, title, destination
        case triggerFollowUpAgent, followUpWorkspaceID, followUpPrompt
        case captureID, plannedRawNotePath, savedNotePath, savedCapturePartCount
        case followUpChatID, followUpSent, state, chunks, createdAt, updatedAt
        case endedAt, lastError, interruptionCount, hitDurationCap, hitDiskCap
        case originSerialized, serverLabel, detachedFromServerReason
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(UUID.self, forKey: .id)
        self.profileID = try c.decode(UUID.self, forKey: .profileID)
        self.hostID = try c.decodeIfPresent(String.self, forKey: .hostID)
        self.vaultID = try c.decodeIfPresent(String.self, forKey: .vaultID)
        self.vaultName = try c.decodeIfPresent(String.self, forKey: .vaultName)
        self.title = try c.decode(String.self, forKey: .title)
        self.destination = try c.decode(MeetingNotesDestination.self, forKey: .destination)
        self.triggerFollowUpAgent = try c.decode(Bool.self, forKey: .triggerFollowUpAgent)
        self.followUpWorkspaceID = try c.decodeIfPresent(String.self, forKey: .followUpWorkspaceID)
        self.followUpPrompt = try c.decode(String.self, forKey: .followUpPrompt)
        self.captureID = try c.decode(String.self, forKey: .captureID)
        self.plannedRawNotePath = try c.decodeIfPresent(String.self, forKey: .plannedRawNotePath)
        self.savedNotePath = try c.decodeIfPresent(String.self, forKey: .savedNotePath)
        self.savedCapturePartCount = try c.decodeIfPresent(Int.self, forKey: .savedCapturePartCount) ?? 0
        self.followUpChatID = try c.decodeIfPresent(String.self, forKey: .followUpChatID)
        self.followUpSent = try c.decode(Bool.self, forKey: .followUpSent)
        self.state = try c.decode(MeetingRecordingState.self, forKey: .state)
        self.chunks = try c.decode([MeetingAudioChunk].self, forKey: .chunks).sorted { $0.index < $1.index }
        self.createdAt = try c.decode(Date.self, forKey: .createdAt)
        self.updatedAt = try c.decode(Date.self, forKey: .updatedAt)
        self.endedAt = try c.decodeIfPresent(Date.self, forKey: .endedAt)
        self.lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
        self.interruptionCount = try c.decode(Int.self, forKey: .interruptionCount)
        self.hitDurationCap = try c.decode(Bool.self, forKey: .hitDurationCap)
        self.hitDiskCap = try c.decode(Bool.self, forKey: .hitDiskCap)
        self.originSerialized = try c.decodeIfPresent(String.self, forKey: .originSerialized)?.lowercased()
        self.serverLabel = try c.decodeIfPresent(String.self, forKey: .serverLabel)
        self.detachedFromServerReason = try c.decodeIfPresent(String.self, forKey: .detachedFromServerReason)
    }

    public var isDetachedFromServer: Bool {
        detachedFromServerReason != nil
    }

    public var totalDurationSeconds: TimeInterval {
        chunks.reduce(0) { $0 + max(0, $1.durationSeconds) }
    }

    public var totalByteCount: Int64 {
        chunks.reduce(0) { $0 + max(0, $1.byteCount) }
    }

    public var transcribedChunkCount: Int {
        chunks.filter { $0.status == .transcribed }.count
    }

    public var unrecoverableChunkCount: Int {
        chunks.filter { $0.status == .unrecoverable }.count
    }

    public var emptyChunkCount: Int {
        chunks.filter { $0.status == .empty }.count
    }

    public var activeRecordingChunk: MeetingAudioChunk? {
        chunks.last(where: { $0.status == .recording })
    }

    public var canUpload: Bool {
        (state == .pendingUpload || state == .failed) && !chunks.isEmpty
    }

    public static func sanitizeTitle(_ raw: String, fallbackDate: Date = Date()) -> String {
        let stripped = raw
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .filter { !$0.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) }
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if !stripped.isEmpty {
            return String(stripped.unicodeScalars.prefix(MeetingRecorderLimits.maxTitleScalars))
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH:mm"
        return "Meeting \(formatter.string(from: fallbackDate))"
    }

    public static func sanitizeFollowUpPrompt(_ raw: String) -> String {
        let cleaned = raw
            .replacingOccurrences(of: "\0", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return String(cleaned.unicodeScalars.prefix(MeetingRecorderLimits.maxFollowUpPromptScalars))
    }

    private static func cleanOptionalID(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func cleanOptionalLabel(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let cleaned = raw
            .filter { !$0.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) }
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? nil : String(cleaned.unicodeScalars.prefix(120))
    }
}

/// Outcome returned when rolling over from the current chunk to the next segment.
public enum MeetingRolloverOutcome: Equatable, Sendable {
    case continued(nextChunk: MeetingAudioChunk, nextFileURL: URL)
    case stoppedAtDurationCap(session: MeetingRecordingSession)
    case stoppedAtDiskCap(session: MeetingRecordingSession)
}

/// Outcome returned when handling an OS audio-session interruption end.
public enum MeetingInterruptionEndOutcome: Equatable, Sendable {
    case resumed(nextChunk: MeetingAudioChunk, nextFileURL: URL)
    case stayedPaused(session: MeetingRecordingSession)
    case stoppedAtCap(session: MeetingRecordingSession)
}

/// Root atomic manifest JSON stored at `<stagingDirectoryURL>/manifest.json`.
public struct MeetingRecorderManifest: Codable, Equatable, Sendable {
    public static let currentVersion = 1

    public let version: Int
    public var sessions: [MeetingRecordingSession]
    public var updatedAt: Date

    public init(
        sessions: [MeetingRecordingSession] = [],
        updatedAt: Date = Date()
    ) {
        self.version = Self.currentVersion
        self.sessions = sessions
        self.updatedAt = updatedAt
    }
}

// MARK: - Transcript Stitching & Formatting

/// One ordered chunk of a stitched transcript sized strictly within the server's
/// `POST /api/notes/vaults/:id/capture` `128 Ki` character (`maxInputChars`) cap.
public struct MeetingCapturePart: Equatable, Hashable, Sendable {
    public let partIndex: Int
    public let totalParts: Int
    public let captureID: String
    public let title: String
    public let text: String

    public init(
        partIndex: Int,
        totalParts: Int,
        captureID: String,
        title: String,
        text: String
    ) {
        self.partIndex = partIndex
        self.totalParts = totalParts
        self.captureID = captureID
        self.title = title
        self.text = text
    }
}

/// Pure Foundation formatter stitching chronologically transcribed chunks into
/// clean timestamped Markdown for Daily Note, Inbox, or Knowledge Studio `raw/`.
public enum MeetingTranscriptStitcher {
    /// Formats an elapsed offset as `MM:SS` (under 1 hour) or `H:MM:SS` (1 hour+).
    public static func formatTimestamp(_ seconds: TimeInterval) -> String {
        guard seconds.isFinite, seconds > 0 else { return "00:00" }
        let whole = Int(seconds.rounded(.down))
        let hours = whole / 3600
        let minutes = (whole % 3600) / 60
        let secs = whole % 60
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, secs)
        }
        return String(format: "%02d:%02d", minutes, secs)
    }

    /// Formats a human-readable duration such as `12m 34s` or `1h 05m`.
    public static func formatHumanDuration(_ seconds: TimeInterval) -> String {
        guard seconds.isFinite, seconds > 0 else { return "0s" }
        let whole = Int(seconds.rounded(.down))
        let hours = whole / 3600
        let minutes = (whole % 3600) / 60
        let secs = whole % 60
        if hours > 0 {
            return String(format: "%dh %02dm", hours, minutes)
        }
        if minutes > 0 {
            return String(format: "%dm %02ds", minutes, secs)
        }
        return "\(secs)s"
    }

    /// Stitches all chronologically ordered chunks into a timestamped Markdown document.
    public static func stitchMarkdown(
        session: MeetingRecordingSession,
        includeFrontmatter: Bool = false
    ) -> String {
        let ordered = session.chunks.sorted { $0.index < $1.index }
        let nonEmptyChunks = ordered.filter { $0.status != .empty }
        let displayChunkCount = nonEmptyChunks.isEmpty ? ordered.count : nonEmptyChunks.count
        let totalDuration = session.totalDurationSeconds
        let isoFormatter = ISO8601DateFormatter()
        isoFormatter.formatOptions = [.withInternetDateTime]
        let recordedISO = isoFormatter.string(from: session.createdAt)

        var lines: [String] = []

        if includeFrontmatter {
            let escapedTitle = session.title
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\"", with: "\\\"")
            lines.append("---")
            lines.append("title: \"\(escapedTitle)\"")
            lines.append("source: meeting-recorder")
            lines.append("recorded_at: \(recordedISO)")
            lines.append("duration_seconds: \(Int(totalDuration.rounded()))")
            lines.append("chunks: \(displayChunkCount)")
            lines.append("status: raw")
            lines.append("---")
            lines.append("")
        }

        lines.append("# \(session.title)")
        lines.append("")
        lines.append(
            "_Recorded \(recordedISO) · Duration \(formatHumanDuration(totalDuration)) · \(displayChunkCount) \(displayChunkCount == 1 ? "segment" : "segments")_"
        )
        lines.append("")

        var nonEmptySegmentCount = 0
        for chunk in ordered {
            if chunk.status == .empty {
                continue
            }
            let rawText: String
            if chunk.status == .unrecoverable {
                rawText = chunk.unrecoverablePlaceholder
            } else {
                rawText = (chunk.transcriptText ?? "")
                    .replacingOccurrences(of: "\r\n", with: "\n")
                    .replacingOccurrences(of: "\r", with: "\n")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
            }
            guard !rawText.isEmpty else { continue }
            nonEmptySegmentCount += 1
            let startStamp = formatTimestamp(chunk.startOffsetSeconds)
            let endStamp = formatTimestamp(max(chunk.startOffsetSeconds, chunk.endOffsetSeconds))
            lines.append("### [\(startStamp) – \(endStamp)]")
            lines.append("")
            lines.append(rawText)
            lines.append("")
        }

        if nonEmptySegmentCount == 0 {
            lines.append("_(No speech detected in this recording.)_")
            lines.append("")
        }

        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
    }

    /// Splits a stitched Markdown transcript into ordered parts that each fit strictly
    /// within `maxUTF16Length` UTF-16 code units (matching JavaScript `string.length`
    /// validated by `NoteCaptureRequest.text.max(128 * 1024)`).
    ///
    /// - Single-part transcripts return `[MeetingCapturePart]` with `partIndex == 1`,
    ///   `totalParts == 1`, `captureID == baseCaptureID`, and unchanged `title` / `text`.
    /// - Multi-part transcripts emit deterministic per-part `captureID`s
    ///   (`"<baseCaptureID>-part-<i>-of-<n>"`), bounded titles (`<= 120` chars with
    ///   `"(part i/n)"`), and `"(part i/n)"` headings without splitting inside surrogate
    ///   pairs or grapheme clusters.
    public static func splitMarkdownForCapture(
        markdown: String,
        title: String,
        baseCaptureID: String,
        maxUTF16Length: Int = MeetingRecorderLimits.maxCapturePartUTF16Length
    ) -> [MeetingCapturePart] {
        let safeCap = max(256, maxUTF16Length)
        let boundedTitle = formatPartTitle(base: title, partIndex: nil, totalParts: 1)
        if markdown.utf16.count <= safeCap {
            return [
                MeetingCapturePart(
                    partIndex: 1,
                    totalParts: 1,
                    captureID: baseCaptureID,
                    title: boundedTitle,
                    text: markdown
                )
            ]
        }

        // Strip a leading `# <title>` line so each part carries a clean `# <title> (part i/n)` header.
        let bodySource: String
        let expectedHeading = "# \(title)\n"
        if markdown.hasPrefix(expectedHeading) {
            bodySource = String(markdown.dropFirst(expectedHeading.count))
                .trimmingCharacters(in: .newlines)
        } else {
            bodySource = markdown.trimmingCharacters(in: .newlines)
        }

        // Reserve enough UTF-16 room for the worst-case `# <title> (part i/n)\n\n` heading
        // (matching `formatPartTitle`'s UTF-16 cap) + trailing newline so zero body text is lost.
        let worstCaseHeading = "# \(formatPartTitle(base: title, partIndex: 9999, totalParts: 9999))\n\n"
        let headerReserve = min(safeCap / 2, worstCaseHeading.utf16.count + 2)
        let bodyBudget = max(64, safeCap - headerReserve)
        let bodyChunks = splitTextByUTF16Budget(bodySource, maxUTF16: bodyBudget)
        let total = max(1, bodyChunks.count)

        return bodyChunks.enumerated().map { idx, chunkBody in
            let partNumber = idx + 1
            let partTitle = formatPartTitle(base: title, partIndex: partNumber, totalParts: total)
            let heading = "# \(partTitle)\n\n"
            let remaining = max(16, safeCap - heading.utf16.count - 1)
            let fittedBody = truncateByUTF16(chunkBody, maxUTF16: remaining)
            let fullText = "\(heading)\(fittedBody)\n"
            let idSuffix = "-part-\(partNumber)-of-\(total)"
            let baseIDBudget = max(1, 128 - idSuffix.count)
            let trimmedBaseID = String(baseCaptureID.prefix(baseIDBudget))
            let partCaptureID = "\(trimmedBaseID)\(idSuffix)"
            return MeetingCapturePart(
                partIndex: partNumber,
                totalParts: total,
                captureID: partCaptureID,
                title: partTitle,
                text: fullText
            )
        }
    }

    private static func formatPartTitle(base: String, partIndex: Int?, totalParts: Int) -> String {
        let maxUTF16 = MeetingRecorderLimits.maxCaptureTitleChars
        guard let partIndex, totalParts > 1 else {
            return truncateByUTF16(base, maxUTF16: maxUTF16)
        }
        let suffix = " (part \(partIndex)/\(totalParts))"
        let baseLimit = max(1, maxUTF16 - suffix.utf16.count)
        let trimmedBase = truncateByUTF16(base, maxUTF16: baseLimit)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(trimmedBase.isEmpty ? "Meeting" : trimmedBase)\(suffix)"
    }

    private static func splitTextByUTF16Budget(_ text: String, maxUTF16: Int) -> [String] {
        guard !text.isEmpty else { return [""] }
        let blocks = text.components(separatedBy: "\n\n")
        var parts: [String] = []
        var current = ""

        func flushCurrent() {
            let trimmed = current.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                parts.append(trimmed)
            }
            current = ""
        }

        for rawBlock in blocks {
            let block = rawBlock.trimmingCharacters(in: .newlines)
            guard !block.isEmpty else { continue }

            if block.utf16.count <= maxUTF16 {
                let candidate = current.isEmpty ? block : "\(current)\n\n\(block)"
                if candidate.utf16.count <= maxUTF16 {
                    current = candidate
                } else {
                    flushCurrent()
                    current = block
                }
            } else {
                flushCurrent()
                // Oversized single block: split by lines, then by word/character boundaries.
                let subLines = block.components(separatedBy: "\n")
                for line in subLines {
                    if line.utf16.count <= maxUTF16 {
                        let candidate = current.isEmpty ? line : "\(current)\n\(line)"
                        if candidate.utf16.count <= maxUTF16 {
                            current = candidate
                        } else {
                            flushCurrent()
                            current = line
                        }
                    } else {
                        flushCurrent()
                        for slice in sliceOversizedLine(line, maxUTF16: maxUTF16) {
                            parts.append(slice)
                        }
                    }
                }
                flushCurrent()
            }
        }
        flushCurrent()
        return parts.isEmpty ? [truncateByUTF16(text, maxUTF16: maxUTF16)] : parts
    }

    private static func sliceOversizedLine(_ line: String, maxUTF16: Int) -> [String] {
        var result: [String] = []
        var sliceStart = line.startIndex

        while sliceStart < line.endIndex {
            var cursor = sliceStart
            var used = 0
            var lastWhitespace: String.Index?

            while cursor < line.endIndex {
                let next = line.index(after: cursor)
                let charLen = line[cursor..<next].utf16.count
                if used + charLen > maxUTF16 {
                    break
                }
                used += charLen
                if line[cursor].isWhitespace {
                    lastWhitespace = cursor
                }
                cursor = next
            }

            if cursor == sliceStart {
                // Single grapheme larger than budget (defensive): advance by one Character.
                cursor = line.index(after: sliceStart)
            } else if cursor < line.endIndex, let ws = lastWhitespace, ws > sliceStart {
                cursor = ws
            }

            let segment = String(line[sliceStart..<cursor]).trimmingCharacters(in: .whitespaces)
            if !segment.isEmpty {
                result.append(segment)
            }
            sliceStart = cursor
            while sliceStart < line.endIndex && line[sliceStart].isWhitespace {
                sliceStart = line.index(after: sliceStart)
            }
        }
        return result
    }

    private static func truncateByUTF16(_ text: String, maxUTF16: Int) -> String {
        guard text.utf16.count > maxUTF16 else { return text }
        var used = 0
        var end = text.startIndex
        while end < text.endIndex {
            let next = text.index(after: end)
            let len = text[end..<next].utf16.count
            if used + len > maxUTF16 { break }
            used += len
            end = next
        }
        return String(text[..<end])
    }

    /// Builds a deterministic, path-safe Knowledge Studio `raw/` Markdown path for a recording.
    public static func buildKnowledgeRawNotePath(
        title: String,
        sessionID: UUID,
        rawFolder: String = "raw",
        date: Date = Date()
    ) -> String {
        let safeFolder = sanitizeRawFolder(rawFolder)
        let dateFormatter = DateFormatter()
        dateFormatter.locale = Locale(identifier: "en_US_POSIX")
        dateFormatter.timeZone = TimeZone(secondsFromGMT: 0)
        dateFormatter.dateFormat = "yyyy-MM-dd"
        let datePrefix = dateFormatter.string(from: date)

        let slug = slugify(title)
        let shortID = String(sessionID.uuidString.lowercased().prefix(8))
        let fileName = "\(datePrefix)-meeting-\(slug)-\(shortID).md"
        return safeFolder.isEmpty ? fileName : "\(safeFolder)/\(fileName)"
    }

    /// Extracts a bounded continuity prompt (`<= 240` chars) from the tail of the previous
    /// chunk's transcript to improve cross-boundary Whisper/STT accuracy.
    public static func buildContinuityPrompt(
        previousTranscript: String?,
        title: String
    ) -> String? {
        let cleanPrev = (previousTranscript ?? "")
            .replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let combined: String
        if !cleanPrev.isEmpty {
            let tailCount = min(cleanPrev.count, MeetingRecorderLimits.maxContinuityPromptChars)
            combined = String(cleanPrev.suffix(tailCount)).trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
            combined = cleanTitle.isEmpty ? "" : String(cleanTitle.prefix(120))
        }
        guard !combined.isEmpty else { return nil }
        return String(combined.prefix(MeetingRecorderLimits.maxContinuityPromptChars))
    }

    /// Builds the optional user-selected follow-up prompt sent to the vault's Pocket Agent
    /// (never auto-approving edits).
    public static func buildFollowUpPrompt(
        session: MeetingRecordingSession,
        savedNotePath: String
    ) -> String {
        let cleanInstruction = MeetingRecordingSession.sanitizeFollowUpPrompt(session.followUpPrompt)
        let instruction = cleanInstruction.isEmpty
            ? MeetingRecorderLimits.defaultFollowUpPrompt
            : cleanInstruction
        return """
        A meeting transcript ("\(session.title)") was saved to `\(savedNotePath)`.

        \(instruction)
        """
    }

    private static func sanitizeRawFolder(_ raw: String) -> String {
        let replaced = raw
            .replacingOccurrences(of: "\\", with: "/")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/ ").union(.whitespacesAndNewlines))
        guard !replaced.isEmpty else { return "raw" }
        let segments = replaced.split(separator: "/").map(String.init)
        guard !segments.isEmpty,
              segments.allSatisfy({ seg in
                  !seg.isEmpty
                      && seg != "."
                      && seg != ".."
                      && seg.lowercased() != ".obsidian"
                      && seg.lowercased() != ".git"
                      && seg.rangeOfCharacter(from: .controlCharacters) == nil
              }) else {
            return "raw"
        }
        return segments.joined(separator: "/")
    }

    private static func slugify(_ raw: String) -> String {
        let lowered = raw.lowercased()
        var out = ""
        var lastWasDash = false
        for scalar in lowered.unicodeScalars {
            let v = scalar.value
            let isAlnum = (v >= 0x30 && v <= 0x39) || (v >= 0x61 && v <= 0x7A)
            if isAlnum {
                out.unicodeScalars.append(scalar)
                lastWasDash = false
            } else if !lastWasDash && !out.isEmpty {
                out.append("-")
                lastWasDash = true
            }
            if out.count >= 40 { break }
        }
        let trimmed = out.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return trimmed.isEmpty ? "recording" : trimmed
    }
}

// MARK: - Crash-Safe App-Private Staging Store

/// Crash-safe staging store for long-form background Meeting & Lecture audio recordings.
///
/// Key guarantees:
/// - Lives strictly in app-private Application Support (`isExcludedFromBackup = true`,
///   `FileProtectionType.completeUnlessOpen` on iOS) so background recording continues
///   safely across screen lock while never leaking into App Group, iCloud, or Spotlight.
/// - Writes `manifest.json` atomically BEFORE starting each segment and on every
///   rollover, interruption pause/resume, upload progress step, and cleanup so an OS kill,
///   battery drop, or phone call never loses previously recorded segments.
/// - Enforces bounded total duration (default 120 min) and disk budget (default 128 MiB).
/// - Guarantees immediate deletion of all local audio chunk files on confirmed
///   server upload or explicit user discard.
public final class MeetingRecorderStore: @unchecked Sendable {
    public let stagingDirectoryURL: URL
    public let chunkDurationSeconds: TimeInterval
    public let maxTotalDurationSeconds: TimeInterval
    public let maxTotalDiskBytes: Int64
    public let maxPendingRecordings: Int
    public let protectedDataChecker: ProtectedDataAvailabilityChecker

    private let lock = NSLock()
    private let fileManager: FileManager
    private let manifestDataReader: @Sendable (URL) throws -> Data
    private var manifest: MeetingRecorderManifest
    private var quarantinedFileName: String?
    private var manifestReadDeferred: Bool = false

    public var lastManifestQuarantineFileName: String? {
        lock.lock()
        defer { lock.unlock() }
        return quarantinedFileName
    }

    /// True when `manifest.json` existed on disk during launch/reload but could not be read
    /// (for example because iOS protected data was unavailable while locked). The manifest is
    /// preserved untouched and reloaded automatically once protected data becomes available.
    public var isManifestReadDeferred: Bool {
        lock.lock()
        defer { lock.unlock() }
        return manifestReadDeferred
    }

    public func quarantinedManifestURLs() -> [URL] {
        lock.lock()
        defer { lock.unlock() }
        return quarantinedManifestURLsLocked()
    }

    public init(
        stagingDirectoryURL: URL? = nil,
        chunkDurationSeconds: TimeInterval = MeetingRecorderLimits.defaultChunkDurationSeconds,
        maxTotalDurationSeconds: TimeInterval = MeetingRecorderLimits.maxTotalDurationSeconds,
        maxTotalDiskBytes: Int64 = MeetingRecorderLimits.maxTotalDiskBytes,
        maxPendingRecordings: Int = MeetingRecorderLimits.maxPendingRecordings,
        fileManager: FileManager = .default,
        protectedDataChecker: ProtectedDataAvailabilityChecker = StaticProtectedDataAvailabilityChecker(available: true),
        manifestDataReader: (@Sendable (URL) throws -> Data)? = nil
    ) {
        self.stagingDirectoryURL = (stagingDirectoryURL ?? Self.defaultStagingDirectoryURL(fileManager: fileManager))
            .standardizedFileURL
        self.chunkDurationSeconds = max(1, chunkDurationSeconds)
        self.maxTotalDurationSeconds = max(self.chunkDurationSeconds, maxTotalDurationSeconds)
        self.maxTotalDiskBytes = max(1024, maxTotalDiskBytes)
        self.maxPendingRecordings = max(1, maxPendingRecordings)
        self.fileManager = fileManager
        self.protectedDataChecker = protectedDataChecker
        self.manifestDataReader = manifestDataReader ?? { try Data(contentsOf: $0) }
        self.manifest = MeetingRecorderManifest()
        _ = reloadAndRecoverFromCrash()
    }

    public static func defaultStagingDirectoryURL(fileManager: FileManager = .default) -> URL {
        if let appSupport = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            return appSupport.appendingPathComponent(MeetingRecorderLimits.stagingDirectoryName, isDirectory: true)
        }
        return fileManager.temporaryDirectory.appendingPathComponent(
            MeetingRecorderLimits.stagingDirectoryName,
            isDirectory: true
        )
    }

    public var manifestFileURL: URL {
        stagingDirectoryURL.appendingPathComponent(MeetingRecorderLimits.manifestFileName, isDirectory: false)
    }

    // MARK: - Queries

    public func allSessions() -> [MeetingRecordingSession] {
        lock.lock()
        defer { lock.unlock() }
        return manifest.sessions
    }

    public func sessions(forProfileID profileID: UUID) -> [MeetingRecordingSession] {
        lock.lock()
        defer { lock.unlock() }
        return manifest.sessions.filter { $0.profileID == profileID }
    }

    public func session(id: UUID) -> MeetingRecordingSession? {
        lock.lock()
        defer { lock.unlock() }
        return manifest.sessions.first { $0.id == id }
    }

    public func activeSession() -> MeetingRecordingSession? {
        lock.lock()
        defer { lock.unlock() }
        return manifest.sessions.first { $0.state.isActiveSession }
    }

    public func pendingUploadSessions(
        forProfileID profileID: UUID,
        origin: Origin? = nil
    ) -> [MeetingRecordingSession] {
        lock.lock()
        defer { lock.unlock() }
        let expectedOrigin = origin?.serialized.lowercased()
        return manifest.sessions.filter { session in
            guard session.profileID == profileID,
                  !session.isDetachedFromServer,
                  session.state == .pendingUpload || session.state == .failed else {
                return false
            }
            if let expectedOrigin,
               let boundOrigin = session.originSerialized,
               boundOrigin != expectedOrigin {
                return false
            }
            return true
        }
    }

    public func detachedSessions() -> [MeetingRecordingSession] {
        lock.lock()
        defer { lock.unlock() }
        return manifest.sessions.filter { $0.isDetachedFromServer && !$0.state.isActiveSession }
    }

    public func totalStagedDiskBytes() -> Int64 {
        lock.lock()
        defer { lock.unlock() }
        return computeTotalDiskBytesLocked()
    }

    /// Returns the validated, contained file URL for a specific chunk.
    public func chunkFileURL(sessionID: UUID, fileName: String) throws -> URL {
        lock.lock()
        defer { lock.unlock() }
        return try chunkFileURLLocked(sessionID: sessionID, fileName: fileName)
    }

    /// Returns all existing on-disk audio chunk file URLs in chronological order for
    /// explicit user audio export. Strictly refused while App Lock is active.
    public func exportableChunkURLs(
        forSessionID sessionID: UUID,
        isLocked: Bool
    ) throws -> [URL] {
        guard AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: isLocked) else {
            throw MeetingRecorderError.appLocked
        }
        lock.lock()
        defer { lock.unlock() }
        guard let session = manifest.sessions.first(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var urls: [URL] = []
        for chunk in session.chunks.sorted(by: { $0.index < $1.index }) {
            let url = try chunkFileURLLocked(sessionID: sessionID, fileName: chunk.fileName)
            if fileManager.fileExists(atPath: url.path) {
                urls.append(url)
            }
        }
        return urls
    }

    // MARK: - Crash Recovery

    /// Reloads `manifest.json` from disk and recovers any in-flight `.recording`,
    /// `.paused*`, or `.uploading` sessions left behind by an OS kill or battery drop.
    ///
    /// - If protected data is unavailable or `manifest.json` cannot be READ (e.g., background
    ///   launch while device is passcode-locked), the manifest is NOT quarantined or modified,
    ///   the orphan directory sweep is skipped, and `isManifestReadDeferred` is set to `true`
    ///   so `reloadIfManifestDeferred()` reloads it cleanly once protected data becomes available.
    /// - Only when readable `manifest.json` bytes fail JSON DECODING is the file quarantined to
    ///   `manifest.corrupt-<epochMs>-<shortUUID>.json` (skipping the orphan directory sweep on
    ///   that and subsequent launches while any quarantined manifest exists).
    /// - Previously completed segments are preserved intact; any non-empty active segment
    ///   on disk is promoted to `.staged` with `recoveredFromCrash = true` while empty
    ///   0-byte stubs are cleaned up.
    @discardableResult
    public func reloadAndRecoverFromCrash(now: Date = Date()) -> [MeetingRecordingSession] {
        lock.lock()
        defer { lock.unlock() }
        return reloadAndRecoverFromCrashLocked(now: now)
    }

    /// Retries loading a previously deferred manifest once protected data becomes available.
    /// Returns `true` when a deferred manifest was successfully reloaded.
    @discardableResult
    public func reloadIfManifestDeferred(now: Date = Date()) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard manifestReadDeferred else { return false }
        _ = reloadAndRecoverFromCrashLocked(now: now)
        return !manifestReadDeferred
    }

    private func reloadAndRecoverFromCrashLocked(now: Date) -> [MeetingRecordingSession] {
        if !protectedDataChecker.isProtectedDataAvailable()
            && (fileManager.fileExists(atPath: manifestFileURL.path)
                || fileManager.fileExists(atPath: stagingDirectoryURL.path)) {
            manifestReadDeferred = true
            return manifest.sessions
        }

        guard fileManager.fileExists(atPath: manifestFileURL.path) else {
            manifestReadDeferred = false
            manifest = MeetingRecorderManifest(sessions: [], updatedAt: now)
            return []
        }

        let data: Data
        do {
            data = try manifestDataReader(manifestFileURL)
        } catch {
            // Read failure (protected data unavailable / permission denied / transient I/O):
            // NEVER quarantine or overwrite manifest.json, and NEVER run the orphan sweep.
            manifestReadDeferred = true
            return manifest.sessions
        }

        let decoded: MeetingRecorderManifest
        do {
            decoded = try makeDecoder().decode(MeetingRecorderManifest.self, from: data)
        } catch {
            // Readable manifest bytes failed JSON decoding -> genuinely corrupt manifest.
            // Quarantine it and skip orphan directory sweeps on this and subsequent launches.
            quarantinedFileName = quarantineCorruptManifestLocked(now: now)
            manifestReadDeferred = false
            manifest = MeetingRecorderManifest(sessions: [], updatedAt: now)
            return []
        }
        manifestReadDeferred = false

        var recoveredSessions: [MeetingRecordingSession] = []
        var mutated = false

        for var session in decoded.sessions {
            var updatedChunks: [MeetingAudioChunk] = []
            for var chunk in session.chunks.sorted(by: { $0.index < $1.index }) {
                guard let url = try? chunkFileURLLocked(sessionID: session.id, fileName: chunk.fileName) else {
                    mutated = true
                    continue
                }
                let fileExists = fileManager.fileExists(atPath: url.path)
                let diskBytes = fileExists ? fileSizeLocked(at: url) : 0

                if chunk.status == .recording {
                    mutated = true
                    if fileExists && diskBytes > 0 {
                        chunk.byteCount = diskBytes
                        if chunk.durationSeconds <= 0 {
                            // Conservative estimate from 64 kbps AAC if crash happened before close.
                            let estimated = Double(diskBytes) / Double(max(1, MeetingRecorderLimits.bitRate / 8))
                            chunk.durationSeconds = max(1, min(chunkDurationSeconds, estimated))
                        }
                        chunk.status = .staged
                        chunk.recoveredFromCrash = true
                        chunk.closedAt = now
                        applyCompleteUnlessOpenProtectionLocked(at: url)
                        updatedChunks.append(chunk)
                    } else {
                        if fileExists {
                            try? fileManager.removeItem(at: url)
                        }
                    }
                } else if chunk.status == .transcribed || chunk.status == .unrecoverable || chunk.status == .empty {
                    // Already transcribed, empty, or marked unrecoverable in an earlier attempt; retain
                    // metadata even if audio file was cleaned up or still present on disk.
                    if fileExists {
                        chunk.byteCount = diskBytes
                    }
                    updatedChunks.append(chunk)
                } else {
                    if fileExists && diskBytes > 0 {
                        chunk.byteCount = diskBytes
                        updatedChunks.append(chunk)
                    } else {
                        mutated = true
                        if fileExists {
                            try? fileManager.removeItem(at: url)
                        }
                    }
                }
            }

            session.chunks = updatedChunks

            switch session.state {
            case .recording, .pausedByInterruption, .pausedByUser:
                mutated = true
                if session.chunks.isEmpty {
                    removeSessionDirectoryLocked(sessionID: session.id)
                    continue
                }
                session.state = .pendingUpload
                session.endedAt = session.endedAt ?? now
                session.updatedAt = now
                recoveredSessions.append(session)

            case .uploading:
                mutated = true
                if session.chunks.isEmpty {
                    removeSessionDirectoryLocked(sessionID: session.id)
                    continue
                }
                session.state = .pendingUpload
                session.updatedAt = now
                recoveredSessions.append(session)

            case .completed:
                mutated = true
                removeSessionDirectoryLocked(sessionID: session.id)

            case .pendingUpload, .failed:
                if session.chunks.isEmpty {
                    removeSessionDirectoryLocked(sessionID: session.id)
                    mutated = true
                    continue
                }
                recoveredSessions.append(session)
            }
        }

        // Remove orphaned recording subdirectories ONLY when no quarantined corrupt manifests
        // exist on disk (so older recordings from an earlier corrupt manifest are never swept).
        if quarantinedManifestURLsLocked().isEmpty {
            let validDirNames = Set(recoveredSessions.map { $0.id.uuidString.lowercased() })
            if let entries = try? fileManager.contentsOfDirectory(
                at: stagingDirectoryURL,
                includingPropertiesForKeys: [.isDirectoryKey]
            ) {
                for entry in entries {
                    let name = entry.lastPathComponent
                    if name == MeetingRecorderLimits.manifestFileName
                        || name.hasPrefix(MeetingRecorderLimits.corruptManifestPrefix) {
                        continue
                    }
                    let isDir = (try? entry.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                    if isDir && !validDirNames.contains(name.lowercased()) {
                        try? fileManager.removeItem(at: entry)
                    }
                }
            }
        }

        manifest = MeetingRecorderManifest(sessions: recoveredSessions, updatedAt: now)
        if mutated {
            try? persistManifestLocked(now: now)
        }
        return recoveredSessions
    }

    // MARK: - Recording Lifecycle

    /// Begins a new crash-safe meeting recording session and allocates its initial chunk (index 0).
    /// Strictly refused while App Lock is active.
    public func beginSession(
        profileID: UUID,
        hostID: String? = nil,
        vaultID: String? = nil,
        vaultName: String? = nil,
        title: String = "",
        destination: MeetingNotesDestination = .inboxNote,
        triggerFollowUpAgent: Bool = false,
        followUpWorkspaceID: String? = nil,
        followUpPrompt: String = MeetingRecorderLimits.defaultFollowUpPrompt,
        originSerialized: String? = nil,
        serverLabel: String? = nil,
        isLocked: Bool,
        now: Date = Date()
    ) throws -> (session: MeetingRecordingSession, chunk: MeetingAudioChunk, fileURL: URL) {
        guard AppLockPolicy.allowsMeetingRecordingStart(isLocked: isLocked) else {
            throw MeetingRecorderError.appLocked
        }
        lock.lock()
        defer { lock.unlock() }

        if manifestReadDeferred {
            _ = reloadAndRecoverFromCrashLocked(now: now)
            if manifestReadDeferred {
                throw MeetingRecorderError.protectedDataUnavailable
            }
        }

        if manifest.sessions.contains(where: { $0.state.isActiveSession }) {
            throw MeetingRecorderError.alreadyRecording
        }
        if manifest.sessions.count >= maxPendingRecordings {
            throw MeetingRecorderError.maxPendingRecordingsReached(maxCount: maxPendingRecordings)
        }
        let currentDisk = computeTotalDiskBytesLocked()
        if currentDisk >= maxTotalDiskBytes {
            throw MeetingRecorderError.diskBudgetExceeded(
                maxMegabytes: max(1, Int(maxTotalDiskBytes / (1024 * 1024)))
            )
        }

        try ensureStagingDirectoryLocked()

        let sessionID = UUID()
        let sessionDir = try sessionDirectoryURLLocked(sessionID: sessionID)
        try createProtectedDirectoryLocked(at: sessionDir)

        let chunk = makeChunk(sessionID: sessionID, index: 0, startOffsetSeconds: 0, now: now)
        let chunkURL = try chunkFileURLLocked(sessionID: sessionID, fileName: chunk.fileName)

        let session = MeetingRecordingSession(
            id: sessionID,
            profileID: profileID,
            hostID: hostID,
            vaultID: vaultID,
            vaultName: vaultName,
            title: title,
            destination: destination,
            triggerFollowUpAgent: triggerFollowUpAgent,
            followUpWorkspaceID: followUpWorkspaceID,
            followUpPrompt: followUpPrompt,
            state: .recording,
            chunks: [chunk],
            createdAt: now,
            updatedAt: now,
            originSerialized: originSerialized,
            serverLabel: serverLabel
        )

        manifest.sessions.insert(session, at: 0)
        try persistManifestLocked(now: now)
        return (session, chunk, chunkURL)
    }

    /// Updates editable metadata (title, vault, destination, follow-up trigger) on an existing session.
    public func updateSessionOptions(
        sessionID: UUID,
        title: String? = nil,
        hostID: String?? = nil,
        vaultID: String?? = nil,
        vaultName: String?? = nil,
        destination: MeetingNotesDestination? = nil,
        triggerFollowUpAgent: Bool? = nil,
        followUpWorkspaceID: String?? = nil,
        followUpPrompt: String? = nil,
        isLocked: Bool,
        now: Date = Date()
    ) throws -> MeetingRecordingSession {
        guard AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: isLocked) else {
            throw MeetingRecorderError.appLocked
        }
        lock.lock()
        defer { lock.unlock() }

        guard let idx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var session = manifest.sessions[idx]
        if let title {
            session.title = MeetingRecordingSession.sanitizeTitle(title, fallbackDate: session.createdAt)
        }
        if let hostID { session.hostID = hostID }
        if let vaultID { session.vaultID = vaultID }
        if let vaultName { session.vaultName = vaultName }
        if let destination { session.destination = destination }
        if let triggerFollowUpAgent { session.triggerFollowUpAgent = triggerFollowUpAgent }
        if let followUpWorkspaceID { session.followUpWorkspaceID = followUpWorkspaceID }
        if let followUpPrompt {
            let clean = MeetingRecordingSession.sanitizeFollowUpPrompt(followUpPrompt)
            session.followUpPrompt = clean.isEmpty ? MeetingRecorderLimits.defaultFollowUpPrompt : clean
        }
        session.updatedAt = now
        manifest.sessions[idx] = session
        try persistManifestLocked(now: now)
        return session
    }

    /// Closes the active chunk and atomically allocates the next sequential chunk, or stops
    /// cleanly at `.pendingUpload` if `maxTotalDurationSeconds` or `maxTotalDiskBytes` was hit.
    ///
    /// Safe to run while screen/App Lock is locked for an already-running background recording.
    public func rolloverActiveChunk(
        sessionID: UUID,
        chunkID: UUID,
        durationSeconds: TimeInterval,
        now: Date = Date()
    ) throws -> MeetingRolloverOutcome {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var session = manifest.sessions[sIdx]
        guard session.state == .recording else {
            throw MeetingRecorderError.invalidState("Cannot roll over chunk while session is \(session.state.rawValue).")
        }

        try finalizeChunkLocked(
            in: &session,
            chunkID: chunkID,
            durationSeconds: durationSeconds,
            now: now
        )

        let totalDuration = session.totalDurationSeconds
        if totalDuration >= maxTotalDurationSeconds {
            session.hitDurationCap = true
            session.state = .pendingUpload
            session.endedAt = now
            session.updatedAt = now
            manifest.sessions[sIdx] = session
            try persistManifestLocked(now: now)
            return .stoppedAtDurationCap(session: session)
        }

        manifest.sessions[sIdx] = session
        let totalDisk = computeTotalDiskBytesLocked()
        if totalDisk >= maxTotalDiskBytes {
            session.hitDiskCap = true
            session.state = .pendingUpload
            session.endedAt = now
            session.updatedAt = now
            manifest.sessions[sIdx] = session
            try persistManifestLocked(now: now)
            return .stoppedAtDiskCap(session: session)
        }

        let nextIndex = (session.chunks.map(\.index).max() ?? -1) + 1
        let nextOffset = session.totalDurationSeconds
        let nextChunk = makeChunk(
            sessionID: session.id,
            index: nextIndex,
            startOffsetSeconds: nextOffset,
            now: now
        )
        let nextURL = try chunkFileURLLocked(sessionID: session.id, fileName: nextChunk.fileName)
        session.chunks.append(nextChunk)
        session.updatedAt = now
        manifest.sessions[sIdx] = session
        try persistManifestLocked(now: now)
        return .continued(nextChunk: nextChunk, nextFileURL: nextURL)
    }

    // MARK: - Interruption & Pause/Resume State Transitions

    /// Handles `AVAudioSession.InterruptionType.began` (e.g., incoming phone call).
    /// Safely closes the currently recording chunk without losing any prior segments.
    public func handleInterruptionBegan(
        sessionID: UUID,
        activeChunkID: UUID?,
        elapsedChunkSeconds: TimeInterval,
        now: Date = Date()
    ) throws -> MeetingRecordingSession {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var session = manifest.sessions[sIdx]
        guard session.state == .recording else {
            return session
        }

        if let activeChunkID {
            try finalizeChunkLocked(
                in: &session,
                chunkID: activeChunkID,
                durationSeconds: elapsedChunkSeconds,
                now: now
            )
        }

        session.state = .pausedByInterruption
        session.interruptionCount += 1
        session.updatedAt = now
        manifest.sessions[sIdx] = session
        try persistManifestLocked(now: now)
        return session
    }

    /// Handles `AVAudioSession.InterruptionType.ended`.
    /// If `shouldResume == true` and caps allow, transitions back to `.recording` and allocates
    /// the next sequential chunk; otherwise remains safely paused in `.pausedByInterruption`.
    public func handleInterruptionEnded(
        sessionID: UUID,
        shouldResume: Bool,
        now: Date = Date()
    ) throws -> MeetingInterruptionEndOutcome {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var session = manifest.sessions[sIdx]
        guard session.state == .pausedByInterruption else {
            return .stayedPaused(session: session)
        }

        guard shouldResume else {
            session.updatedAt = now
            manifest.sessions[sIdx] = session
            try persistManifestLocked(now: now)
            return .stayedPaused(session: session)
        }

        if session.totalDurationSeconds >= maxTotalDurationSeconds {
            session.hitDurationCap = true
            session.state = .pendingUpload
            session.endedAt = now
            session.updatedAt = now
            manifest.sessions[sIdx] = session
            try persistManifestLocked(now: now)
            return .stoppedAtCap(session: session)
        }

        if computeTotalDiskBytesLocked() >= maxTotalDiskBytes {
            session.hitDiskCap = true
            session.state = .pendingUpload
            session.endedAt = now
            session.updatedAt = now
            manifest.sessions[sIdx] = session
            try persistManifestLocked(now: now)
            return .stoppedAtCap(session: session)
        }

        let nextIndex = (session.chunks.map(\.index).max() ?? -1) + 1
        let nextChunk = makeChunk(
            sessionID: session.id,
            index: nextIndex,
            startOffsetSeconds: session.totalDurationSeconds,
            now: now
        )
        let nextURL = try chunkFileURLLocked(sessionID: session.id, fileName: nextChunk.fileName)
        session.chunks.append(nextChunk)
        session.state = .recording
        session.updatedAt = now
        manifest.sessions[sIdx] = session
        try persistManifestLocked(now: now)
        return .resumed(nextChunk: nextChunk, nextFileURL: nextURL)
    }

    /// Explicit user pause (closes current chunk cleanly so prior audio is safe on disk).
    public func pauseByUser(
        sessionID: UUID,
        activeChunkID: UUID?,
        elapsedChunkSeconds: TimeInterval,
        now: Date = Date()
    ) throws -> MeetingRecordingSession {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var session = manifest.sessions[sIdx]
        guard session.state == .recording else { return session }

        if let activeChunkID {
            try finalizeChunkLocked(
                in: &session,
                chunkID: activeChunkID,
                durationSeconds: elapsedChunkSeconds,
                now: now
            )
        }
        session.state = .pausedByUser
        session.updatedAt = now
        manifest.sessions[sIdx] = session
        try persistManifestLocked(now: now)
        return session
    }

    /// Drops an unstarted chunk whose audio recorder failed to start (e.g. `prepareToRecord()`
    /// wrote a header-only file before `record()` returned `false`), unconditionally deleting
    /// the unstarted file and removing the chunk entry from the manifest before returning the
    /// session cleanly to `fallbackState` (`.pausedByUser` or `.pausedByInterruption`).
    @discardableResult
    public func discardFailedStartChunk(
        sessionID: UUID,
        chunkID: UUID,
        fallbackState: MeetingRecordingState = .pausedByUser,
        now: Date = Date()
    ) throws -> MeetingRecordingSession {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var session = manifest.sessions[sIdx]
        if let cIdx = session.chunks.firstIndex(where: { $0.id == chunkID }) {
            let chunk = session.chunks[cIdx]
            if let fileURL = try? chunkFileURLLocked(sessionID: session.id, fileName: chunk.fileName),
               fileManager.fileExists(atPath: fileURL.path) {
                try? fileManager.removeItem(at: fileURL)
            }
            session.chunks.remove(at: cIdx)
        }
        session.state = fallbackState
        session.updatedAt = now
        manifest.sessions[sIdx] = session
        try persistManifestLocked(now: now)
        return session
    }

    /// Explicit user resume from `.pausedByUser` or `.pausedByInterruption`.
    public func resumeByUser(
        sessionID: UUID,
        isLocked: Bool,
        now: Date = Date()
    ) throws -> (session: MeetingRecordingSession, chunk: MeetingAudioChunk, fileURL: URL) {
        guard AppLockPolicy.allowsMeetingRecordingStart(isLocked: isLocked) else {
            throw MeetingRecorderError.appLocked
        }
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var session = manifest.sessions[sIdx]
        guard session.state == .pausedByUser || session.state == .pausedByInterruption else {
            throw MeetingRecorderError.invalidState("Recording is not paused.")
        }
        if session.totalDurationSeconds >= maxTotalDurationSeconds {
            throw MeetingRecorderError.durationCapReached(maxMinutes: Int(maxTotalDurationSeconds / 60))
        }
        if computeTotalDiskBytesLocked() >= maxTotalDiskBytes {
            throw MeetingRecorderError.diskBudgetExceeded(
                maxMegabytes: max(1, Int(maxTotalDiskBytes / (1024 * 1024)))
            )
        }

        let nextIndex = (session.chunks.map(\.index).max() ?? -1) + 1
        let nextChunk = makeChunk(
            sessionID: session.id,
            index: nextIndex,
            startOffsetSeconds: session.totalDurationSeconds,
            now: now
        )
        let nextURL = try chunkFileURLLocked(sessionID: session.id, fileName: nextChunk.fileName)
        session.chunks.append(nextChunk)
        session.state = .recording
        session.updatedAt = now
        manifest.sessions[sIdx] = session
        try persistManifestLocked(now: now)
        return (session, nextChunk, nextURL)
    }

    /// Stops an active recording session and transitions it to `.pendingUpload` (or removes it
    /// cleanly if no non-empty audio was captured).
    public func stopSession(
        sessionID: UUID,
        activeChunkID: UUID?,
        elapsedChunkSeconds: TimeInterval,
        now: Date = Date()
    ) throws -> MeetingRecordingSession? {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var session = manifest.sessions[sIdx]
        if let activeChunkID {
            try finalizeChunkLocked(
                in: &session,
                chunkID: activeChunkID,
                durationSeconds: elapsedChunkSeconds,
                now: now
            )
        }
        // Clean up any leftover `.recording` chunks.
        session.chunks.removeAll { $0.status == .recording }

        if session.chunks.isEmpty {
            manifest.sessions.remove(at: sIdx)
            removeSessionDirectoryLocked(sessionID: session.id)
            try persistManifestLocked(now: now)
            return nil
        }

        session.state = .pendingUpload
        session.endedAt = now
        session.updatedAt = now
        session.lastError = nil
        manifest.sessions[sIdx] = session
        try persistManifestLocked(now: now)
        return session
    }

    // MARK: - Upload Progress & Guaranteed Local Audio Cleanup

    public func markUploading(
        sessionID: UUID,
        expectedProfileID: UUID? = nil,
        now: Date = Date()
    ) throws -> MeetingRecordingSession {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var session = manifest.sessions[sIdx]
        if let expectedProfileID, session.profileID != expectedProfileID {
            throw MeetingRecorderError.serverProfileMismatch
        }
        guard session.state == .pendingUpload || session.state == .failed else {
            throw MeetingRecorderError.invalidState("Recording is currently \(session.state.rawValue).")
        }
        session.state = .uploading
        session.lastError = nil
        session.updatedAt = now
        manifest.sessions[sIdx] = session
        try persistManifestLocked(now: now)
        return session
    }

    /// Returns an in-flight upload cleanly to `.pendingUpload` when App Lock engages
    /// mid-upload, preserving all already-transcribed chunks and partial capture parts.
    public func markPausedForLock(sessionID: UUID, now: Date = Date()) {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        if manifest.sessions[sIdx].state == .uploading {
            manifest.sessions[sIdx].state = .pendingUpload
            manifest.sessions[sIdx].lastError = nil
            manifest.sessions[sIdx].updatedAt = now
            try? persistManifestLocked(now: now)
        }
    }

    public func recordChunkTranscribed(
        sessionID: UUID,
        chunkID: UUID,
        transcriptText: String,
        now: Date = Date()
    ) throws -> MeetingRecordingSession {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }),
              let cIdx = manifest.sessions[sIdx].chunks.firstIndex(where: { $0.id == chunkID }) else {
            throw MeetingRecorderError.chunkNotFound
        }
        manifest.sessions[sIdx].chunks[cIdx].status = .transcribed
        manifest.sessions[sIdx].chunks[cIdx].transcriptText = transcriptText
        manifest.sessions[sIdx].chunks[cIdx].lastError = nil
        manifest.sessions[sIdx].updatedAt = now
        try persistManifestLocked(now: now)
        return manifest.sessions[sIdx]
    }

    /// Marks an undecodable crash-recovered chunk `.unrecoverable` and records its
    /// placeholder (`"[audio segment N unrecoverable]"`).
    ///
    /// Does NOT delete the local chunk file prematurely: if the rest of the session has
    /// decodable audio and saves cleanly to Notes, `recordNotesSavedAndDeleteLocalAudio`
    /// deletes every chunk file (including `.unrecoverable` ones); if NO chunk in the
    /// session decodes, all local audio stays intact so the user can export or discard it.
    public func recordChunkUnrecoverable(
        sessionID: UUID,
        chunkID: UUID,
        error: String,
        now: Date = Date()
    ) throws -> MeetingRecordingSession {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }),
              let cIdx = manifest.sessions[sIdx].chunks.firstIndex(where: { $0.id == chunkID }) else {
            throw MeetingRecorderError.chunkNotFound
        }
        let chunk = manifest.sessions[sIdx].chunks[cIdx]
        manifest.sessions[sIdx].chunks[cIdx].status = .unrecoverable
        manifest.sessions[sIdx].chunks[cIdx].transcriptText = chunk.unrecoverablePlaceholder
        manifest.sessions[sIdx].chunks[cIdx].lastError = error
        manifest.sessions[sIdx].updatedAt = now
        try persistManifestLocked(now: now)
        return manifest.sessions[sIdx]
    }

    /// Marks a chunk whose container opened cleanly with zero decodable audio frames as `.empty`.
    ///
    /// Does NOT delete the local file early: if at least one other chunk decodes and saves to
    /// Notes, `recordNotesSavedAndDeleteLocalAudio` deletes all chunk files together (including
    /// `.empty` ones); if NO chunk in the session decodes, all files remain intact on disk.
    public func recordChunkEmpty(
        sessionID: UUID,
        chunkID: UUID,
        now: Date = Date()
    ) throws -> MeetingRecordingSession {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }),
              let cIdx = manifest.sessions[sIdx].chunks.firstIndex(where: { $0.id == chunkID }) else {
            throw MeetingRecorderError.chunkNotFound
        }
        manifest.sessions[sIdx].chunks[cIdx].status = .empty
        manifest.sessions[sIdx].chunks[cIdx].transcriptText = nil
        manifest.sessions[sIdx].chunks[cIdx].lastError = nil
        manifest.sessions[sIdx].updatedAt = now
        try persistManifestLocked(now: now)
        return manifest.sessions[sIdx]
    }

    public func recordCapturePartSaved(
        sessionID: UUID,
        completedPartCount: Int,
        now: Date = Date()
    ) {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        manifest.sessions[sIdx].savedCapturePartCount = max(
            manifest.sessions[sIdx].savedCapturePartCount,
            completedPartCount
        )
        manifest.sessions[sIdx].updatedAt = now
        try? persistManifestLocked(now: now)
    }

    public func recordChunkFailed(
        sessionID: UUID,
        chunkID: UUID,
        error: String,
        now: Date = Date()
    ) {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        if let cIdx = manifest.sessions[sIdx].chunks.firstIndex(where: { $0.id == chunkID }) {
            manifest.sessions[sIdx].chunks[cIdx].status = .failed
            manifest.sessions[sIdx].chunks[cIdx].lastError = error
        }
        manifest.sessions[sIdx].state = .failed
        manifest.sessions[sIdx].lastError = error
        manifest.sessions[sIdx].updatedAt = now
        try? persistManifestLocked(now: now)
    }

    public func recordPlannedRawNotePath(
        sessionID: UUID,
        path: String,
        now: Date = Date()
    ) {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        manifest.sessions[sIdx].plannedRawNotePath = path
        manifest.sessions[sIdx].updatedAt = now
        try? persistManifestLocked(now: now)
    }

    /// Records the server-confirmed Notes path and IMMEDIATELY deletes every local audio
    /// chunk file (`.caf` or legacy `.m4a`) for this session so no audio persists after confirmed upload.
    @discardableResult
    public func recordNotesSavedAndDeleteLocalAudio(
        sessionID: UUID,
        savedNotePath: String,
        now: Date = Date()
    ) -> Int {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else { return 0 }
        var deletedFiles = 0
        for chunk in manifest.sessions[sIdx].chunks {
            if let url = try? chunkFileURLLocked(sessionID: sessionID, fileName: chunk.fileName),
               fileManager.fileExists(atPath: url.path) {
                if (try? fileManager.removeItem(at: url)) != nil {
                    deletedFiles += 1
                }
            }
        }
        for i in manifest.sessions[sIdx].chunks.indices {
            manifest.sessions[sIdx].chunks[i].byteCount = 0
        }
        manifest.sessions[sIdx].savedNotePath = savedNotePath
        manifest.sessions[sIdx].updatedAt = now
        try? persistManifestLocked(now: now)
        return deletedFiles
    }

    public func recordFollowUpChatID(
        sessionID: UUID,
        chatID: String,
        now: Date = Date()
    ) {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        manifest.sessions[sIdx].followUpChatID = chatID
        manifest.sessions[sIdx].updatedAt = now
        try? persistManifestLocked(now: now)
    }

    public func markUploadFailed(
        sessionID: UUID,
        error: String,
        now: Date = Date()
    ) {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        manifest.sessions[sIdx].state = .failed
        manifest.sessions[sIdx].lastError = error
        manifest.sessions[sIdx].updatedAt = now
        try? persistManifestLocked(now: now)
    }

    /// Removes a fully uploaded session from the manifest and deletes its entire staging directory
    /// (ensuring zero audio files and zero transient transcript text remain on disk).
    public func completeAndCleanupSession(sessionID: UUID, now: Date = Date()) {
        lock.lock()
        defer { lock.unlock() }

        manifest.sessions.removeAll { $0.id == sessionID }
        removeSessionDirectoryLocked(sessionID: sessionID)
        try? persistManifestLocked(now: now)
    }

    /// Explicitly discards a recording session, immediately deleting every local audio chunk file
    /// and removing its manifest entry.
    @discardableResult
    public func discardSession(id sessionID: UUID, now: Date = Date()) -> Bool {
        lock.lock()
        defer { lock.unlock() }

        let existed = manifest.sessions.contains { $0.id == sessionID }
        manifest.sessions.removeAll { $0.id == sessionID }
        removeSessionDirectoryLocked(sessionID: sessionID)
        try? persistManifestLocked(now: now)
        return existed
    }

    /// Detaches all non-completed recordings (both active and pending/failed) bound to
    /// `profileID` when the server's origin changes or the server is deleted.
    ///
    /// Data-safety invariant ("meeting audio is kept until confirmed upload or explicit
    /// user discard"): NEVER stops an active recording and NEVER deletes any audio files.
    /// Detached recordings refuse upload to any mismatched server/origin and remain visible
    /// in the UI with Export Audio and explicit user Discard controls.
    @discardableResult
    public func detachSessionsFromServer(
        forProfileID profileID: UUID,
        previousProfileName: String,
        previousOrigin: Origin?,
        reason: String,
        now: Date = Date()
    ) -> Int {
        lock.lock()
        defer { lock.unlock() }

        var detachedCount = 0
        for idx in manifest.sessions.indices where manifest.sessions[idx].profileID == profileID && manifest.sessions[idx].state != .completed && !manifest.sessions[idx].isDetachedFromServer {
            if manifest.sessions[idx].originSerialized == nil {
                manifest.sessions[idx].originSerialized = previousOrigin?.serialized.lowercased()
            }
            if manifest.sessions[idx].serverLabel == nil {
                manifest.sessions[idx].serverLabel = previousProfileName
            }
            manifest.sessions[idx].detachedFromServerReason = reason
            manifest.sessions[idx].lastError = reason
            manifest.sessions[idx].updatedAt = now
            detachedCount += 1
        }
        if detachedCount > 0 {
            try? persistManifestLocked(now: now)
        }
        return detachedCount
    }

    /// Removes all non-active pending/failed recordings belonging to `profileID`.
    public func discardNonActiveSessions(forProfileID profileID: UUID, now: Date = Date()) {
        lock.lock()
        defer { lock.unlock() }

        let toRemove = manifest.sessions.filter { $0.profileID == profileID && !$0.state.isActiveSession }
        guard !toRemove.isEmpty else { return }
        let removeIDs = Set(toRemove.map(\.id))
        manifest.sessions.removeAll { removeIDs.contains($0.id) }
        for id in removeIDs {
            removeSessionDirectoryLocked(sessionID: id)
        }
        try? persistManifestLocked(now: now)
    }

    // MARK: - Private Helpers

    private func makeChunk(
        sessionID: UUID,
        index: Int,
        startOffsetSeconds: TimeInterval,
        now: Date
    ) -> MeetingAudioChunk {
        let padded = String(format: "%04d", index)
        let fileName = "chunk-\(padded).\(MeetingRecorderLimits.fileExtension)"
        let key = "meeting-\(sessionID.uuidString.lowercased())-chunk-\(index)"
        return MeetingAudioChunk(
            index: index,
            fileName: fileName,
            idempotencyKey: key,
            startOffsetSeconds: startOffsetSeconds,
            durationSeconds: 0,
            byteCount: 0,
            status: .recording,
            createdAt: now
        )
    }

    private func finalizeChunkLocked(
        in session: inout MeetingRecordingSession,
        chunkID: UUID,
        durationSeconds: TimeInterval,
        now: Date
    ) throws {
        guard let cIdx = session.chunks.firstIndex(where: { $0.id == chunkID }) else { return }
        let chunk = session.chunks[cIdx]
        let fileURL = try chunkFileURLLocked(sessionID: session.id, fileName: chunk.fileName)
        let exists = fileManager.fileExists(atPath: fileURL.path)
        let size = exists ? fileSizeLocked(at: fileURL) : 0

        if !exists || size <= 0 {
            if exists {
                try? fileManager.removeItem(at: fileURL)
            }
            session.chunks.remove(at: cIdx)
            return
        }

        if size > MeetingRecorderLimits.maxSingleChunkBytes {
            // Keep bounded size check defensive; never drop a valid segment silently if slightly over,
            // only guard runaway files.
            session.chunks[cIdx].byteCount = size
        } else {
            session.chunks[cIdx].byteCount = size
        }
        session.chunks[cIdx].durationSeconds = max(0.1, durationSeconds)
        session.chunks[cIdx].status = .staged
        session.chunks[cIdx].closedAt = now
        applyCompleteUnlessOpenProtectionLocked(at: fileURL)
    }

    private func ensureStagingDirectoryLocked() throws {
        try createProtectedDirectoryLocked(at: stagingDirectoryURL)
    }

    private func createProtectedDirectoryLocked(at url: URL) throws {
        do {
            try MacFileProtection.createProtectedDirectory(at: url, fileManager: fileManager)
            var mutableURL = url
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? mutableURL.setResourceValues(values)
            applyCompleteUnlessOpenProtectionLocked(at: url)
        } catch {
            throw MeetingRecorderError.ioFailed(error.localizedDescription)
        }
    }

    private func applyCompleteUnlessOpenProtectionLocked(at url: URL) {
        #if os(iOS)
        try? fileManager.setAttributes(
            [.protectionKey: FileProtectionType.completeUnlessOpen],
            ofItemAtPath: url.path
        )
        #elseif os(macOS)
        MacFileProtection.protectItem(at: url, fileManager: fileManager)
        #endif
    }

    private func sessionDirectoryURLLocked(sessionID: UUID) throws -> URL {
        let dir = stagingDirectoryURL
            .appendingPathComponent(sessionID.uuidString.lowercased(), isDirectory: true)
            .standardizedFileURL
        guard isContainedLocked(dir, inside: stagingDirectoryURL) else {
            throw MeetingRecorderError.unsafePath
        }
        return dir
    }

    private func chunkFileURLLocked(sessionID: UUID, fileName: String) throws -> URL {
        let safeName = FilenameSanitizer.sanitize(fileName, fallback: "")
        guard !safeName.isEmpty,
              !safeName.contains("/"),
              !safeName.contains("\\"),
              safeName != ".",
              safeName != ".." else {
            throw MeetingRecorderError.unsafePath
        }
        let sessionDir = try sessionDirectoryURLLocked(sessionID: sessionID)
        let candidate = sessionDir.appendingPathComponent(safeName, isDirectory: false).standardizedFileURL
        guard isContainedLocked(candidate, inside: sessionDir) else {
            throw MeetingRecorderError.unsafePath
        }
        return candidate
    }

    private func isContainedLocked(_ candidate: URL, inside parent: URL) -> Bool {
        // Resolve symlinks on the existing parent directory (`deletingLastPathComponent()`)
        // so non-existent child files/dirs under `/var/...` -> `/private/var/...` on Darwin
        // match `parent.resolvingSymlinksInPath()` reliably.
        let resolvedParent = parent.resolvingSymlinksInPath().standardizedFileURL.path
        let candidateParent = candidate.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL.path
        let name = candidate.lastPathComponent
        guard !name.isEmpty,
              name != ".",
              name != "..",
              !name.contains("/"),
              !name.contains("\\") else {
            return false
        }
        if candidateParent == resolvedParent {
            return true
        }
        let prefix = resolvedParent.hasSuffix("/") ? resolvedParent : "\(resolvedParent)/"
        return candidateParent.hasPrefix(prefix)
    }

    private func removeSessionDirectoryLocked(sessionID: UUID) {
        if let dir = try? sessionDirectoryURLLocked(sessionID: sessionID) {
            try? fileManager.removeItem(at: dir)
        }
    }

    private func fileSizeLocked(at url: URL) -> Int64 {
        guard let attrs = try? fileManager.attributesOfItem(atPath: url.path),
              let number = attrs[.size] as? NSNumber else {
            return 0
        }
        return max(0, number.int64Value)
    }

    private func computeTotalDiskBytesLocked() -> Int64 {
        var total: Int64 = 0
        for session in manifest.sessions {
            for chunk in session.chunks {
                if let url = try? chunkFileURLLocked(sessionID: session.id, fileName: chunk.fileName),
                   fileManager.fileExists(atPath: url.path) {
                    total += fileSizeLocked(at: url)
                } else {
                    total += max(0, chunk.byteCount)
                }
            }
        }
        return total
    }

    private func persistManifestLocked(now: Date) throws {
        if manifestReadDeferred {
            throw MeetingRecorderError.protectedDataUnavailable
        }
        try ensureStagingDirectoryLocked()
        manifest.updatedAt = now
        let data = try makeEncoder().encode(manifest)
        #if os(iOS)
        let options: Data.WritingOptions = [.atomic, .completeFileProtectionUnlessOpen]
        #else
        let options: Data.WritingOptions = [.atomic]
        #endif
        do {
            try data.write(to: manifestFileURL, options: options)
            MacFileProtection.protectFile(at: manifestFileURL, fileManager: fileManager)
            var url = manifestFileURL
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? url.setResourceValues(values)
        } catch {
            throw MeetingRecorderError.ioFailed(error.localizedDescription)
        }
    }

    private func makeEncoder() -> JSONEncoder {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        encoder.dateEncodingStrategy = .secondsSince1970
        return encoder
    }

    private func makeDecoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        return decoder
    }

    private func quarantineCorruptManifestLocked(now: Date) -> String? {
        guard fileManager.fileExists(atPath: manifestFileURL.path) else { return nil }
        let epochMs = Int64((now.timeIntervalSince1970 * 1000.0).rounded())
        let shortID = String(UUID().uuidString.lowercased().prefix(8))
        let name = "\(MeetingRecorderLimits.corruptManifestPrefix)\(epochMs)-\(shortID).json"
        let dest = stagingDirectoryURL.appendingPathComponent(name, isDirectory: false)
        do {
            try fileManager.moveItem(at: manifestFileURL, to: dest)
            var mutableDest = dest
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? mutableDest.setResourceValues(values)
            applyCompleteUnlessOpenProtectionLocked(at: dest)
            return name
        } catch {
            return nil
        }
    }

    private func quarantinedManifestURLsLocked() -> [URL] {
        guard let entries = try? fileManager.contentsOfDirectory(
            at: stagingDirectoryURL,
            includingPropertiesForKeys: nil
        ) else {
            return []
        }
        return entries
            .filter { $0.lastPathComponent.hasPrefix(MeetingRecorderLimits.corruptManifestPrefix) }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
    }
}

// MARK: - Audio Transcoder Seam & Request Builders

/// Seam converting a staged audio chunk (`.caf` or legacy `.m4a`) into raw 16 kHz mono Int16 PCM bytes
/// expected by `POST /api/voice/transcribe` (`VoiceAudioUpload`).
public protocol MeetingAudioTranscoder: Sendable {
    func decodeToPCM16Mono16kHz(fileURL: URL) async throws -> (pcmData: Data, durationMs: Int)
}

/// Pure request builders for meeting chunk transcription, Notes vault ingest, and
/// optional vault Pocket Agent follow-up prompts.
public enum MeetingRecorderRequestBuilder {
    public static func transcribeChunkRequest(
        baseURLString: String,
        hostID: String?,
        pcmData: Data,
        durationMs: Int,
        idempotencyKey: String,
        continuityPrompt: String?,
        cookieHeader: String
    ) -> URLRequest? {
        struct AudioPayload: Encodable {
            let data: String
            let durationMs: Int
        }
        struct Body: Encodable {
            let audio: AudioPayload
            let target: String
            let prompt: String?
        }
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(CaptureRequestBuilder.hostPrefix(for: hostID))/api/voice/transcribe") else {
            return nil
        }
        let body = Body(
            audio: AudioPayload(data: pcmData.base64EncodedString(), durationMs: max(0, durationMs)),
            target: "note",
            prompt: continuityPrompt
        )
        guard let encoded = try? JSONEncoder().encode(body) else { return nil }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 120)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        req.httpBody = encoded
        return req
    }

    public static func vaultConfigRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(
                  string: "\(normalized)\(CaptureRequestBuilder.hostPrefix(for: hostID))/api/notes/vaults/\(encodePathSegment(vaultID))/config"
              ) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    public static func createNoteRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        path: String,
        content: String,
        cookieHeader: String
    ) -> URLRequest? {
        struct Body: Encodable {
            let path: String
            let content: String
        }
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(
                  string: "\(normalized)\(CaptureRequestBuilder.hostPrefix(for: hostID))/api/notes/vaults/\(encodePathSegment(vaultID))/note"
              ),
              let encoded = try? JSONEncoder().encode(Body(path: path, content: content)) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }

    public static func createVaultPlannerChatRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        workspaceID: String?,
        title: String,
        cookieHeader: String
    ) -> URLRequest? {
        struct Body: Encodable {
            let workspaceId: String?
            let docWorkspaceId: String
            let title: String
        }
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(
                  string: "\(normalized)\(CaptureRequestBuilder.hostPrefix(for: hostID))/api/planner/chats"
              ),
              let encoded = try? JSONEncoder().encode(
                  Body(workspaceId: workspaceID, docWorkspaceId: vaultID, title: String(title.prefix(200)))
              ) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }

    private static func encodePathSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#%")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}

// MARK: - Sequential Upload & Notes Auto-Ingest Pipeline

/// Confirmed result of uploading a meeting recording and ingesting its transcript into Notes.
public struct MeetingUploadResult: Equatable, Sendable {
    public let sessionID: UUID
    public let savedNotePath: String
    public let transcribedChunkCount: Int
    public let unrecoverableChunkCount: Int
    public let emptyChunkCount: Int
    public let totalChunkCount: Int
    public let savedPartCount: Int
    public let localAudioFilesDeleted: Int
    public let followUpChatID: String?
    public let followUpSent: Bool
    public let deduplicated: Bool

    public init(
        sessionID: UUID,
        savedNotePath: String,
        transcribedChunkCount: Int,
        unrecoverableChunkCount: Int = 0,
        emptyChunkCount: Int = 0,
        totalChunkCount: Int,
        savedPartCount: Int = 1,
        localAudioFilesDeleted: Int,
        followUpChatID: String? = nil,
        followUpSent: Bool = false,
        deduplicated: Bool = false
    ) {
        self.sessionID = sessionID
        self.savedNotePath = savedNotePath
        self.transcribedChunkCount = transcribedChunkCount
        self.unrecoverableChunkCount = unrecoverableChunkCount
        self.emptyChunkCount = emptyChunkCount
        self.totalChunkCount = totalChunkCount
        self.savedPartCount = max(1, savedPartCount)
        self.localAudioFilesDeleted = localAudioFilesDeleted
        self.followUpChatID = followUpChatID
        self.followUpSent = followUpSent
        self.deduplicated = deduplicated
    }
}

/// Coordinates sequential chronological chunk transcription (`POST /api/voice/transcribe`),
/// timestamped transcript stitching, Notes vault ingest (`capture` or Knowledge Studio `raw/`),
/// guaranteed local audio deletion on confirmed upload, and optional non-auto-approving
/// Pocket Agent follow-up prompt.
public struct MeetingRecorderUploader: Sendable {
    public let store: MeetingRecorderStore
    public let transport: HeadlessHTTPTransport
    public let cookieProvider: SessionCookieProvider
    public let lockChecker: HeadlessAppLockChecker
    public let transcoder: MeetingAudioTranscoder
    public let hintsStore: SharedCaptureHintsStore?
    public let maxCapturePartUTF16Length: Int
    public let protectedDataChecker: ProtectedDataAvailabilityChecker

    public init(
        store: MeetingRecorderStore,
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider,
        lockChecker: HeadlessAppLockChecker,
        transcoder: MeetingAudioTranscoder,
        hintsStore: SharedCaptureHintsStore? = nil,
        maxCapturePartUTF16Length: Int = MeetingRecorderLimits.maxCapturePartUTF16Length,
        protectedDataChecker: ProtectedDataAvailabilityChecker? = nil
    ) {
        self.store = store
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.lockChecker = lockChecker
        self.transcoder = transcoder
        self.hintsStore = hintsStore
        self.maxCapturePartUTF16Length = max(256, maxCapturePartUTF16Length)
        self.protectedDataChecker = protectedDataChecker ?? store.protectedDataChecker
    }

    /// Uploads and ingests one pending/failed meeting recording session sequentially.
    ///
    /// - Strictly refuses uploading a session while App Lock is active (`appLocked`) or while
    ///   OS protected data is unavailable (`protectedDataUnavailable`, e.g., passcode-locked
    ///   device with `completeUnlessOpen` audio files).
    /// - Strictly refuses uploading a session to a mismatched server profile (`serverProfileMismatch`),
    ///   leaving the session untouched and pending for its original server.
    /// - Re-evaluates both `lockChecker` and `protectedDataChecker` dynamically before every
    ///   chunk, sub-slice, Notes ingest part, and optional follow-up prompt; locking mid-upload
    ///   stops immediately and leaves the recording cleanly `.pendingUpload` with prior progress preserved.
    /// - Treats file-open / permission / protected-data errors as retryable (keeping all audio and
    ///   returning to `.pendingUpload`). Never auto-deletes audio for non-crash-recovered chunks
    ///   (`recoveredFromCrash == false`). For crash-recovered chunks that fail decoding due to
    ///   confirmed content corruption (`corruptAudioSegment`), inserts `"[audio segment N unrecoverable]"`
    ///   and ingests remaining good chunks — refusing to save a placeholder-only note or delete audio
    ///   when zero chunks decoded (`noDecodableAudio`).
    /// - Splits very long Daily Note / Inbox transcripts (> 128 Ki chars) into ordered parts
    ///   with deterministic `captureId`s and `"(part i/n)"` headings.
    /// - Immediately deletes all local chunk audio files ONLY after the Notes save is confirmed.
    public func upload(
        sessionID: UUID,
        profile: ServerProfile?,
        now: Date = Date(),
        onProgress: (@Sendable (Int, Int) -> Void)? = nil
    ) async throws -> MeetingUploadResult {
        guard AppLockPolicy.allowsMeetingRecordingUpload(
            isLocked: lockChecker.isLockedForHeadlessExecution()
        ) else {
            throw MeetingRecorderError.appLocked
        }
        guard protectedDataChecker.isProtectedDataAvailable() else {
            throw MeetingRecorderError.protectedDataUnavailable
        }
        guard let profile else {
            throw MeetingRecorderError.notConfigured
        }
        guard let existingSession = store.session(id: sessionID) else {
            throw MeetingRecorderError.sessionNotFound
        }
        guard existingSession.profileID == profile.id,
              !existingSession.isDetachedFromServer else {
            // Never leak meeting audio recorded for Server A (or a removed/URL-changed
            // server) to Server B; keep audio intact until explicit Export or Discard.
            throw MeetingRecorderError.serverProfileMismatch
        }
        if let boundOrigin = existingSession.originSerialized,
           let targetOrigin = profile.origin?.serialized.lowercased(),
           boundOrigin != targetOrigin {
            throw MeetingRecorderError.serverProfileMismatch
        }
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            throw MeetingRecorderError.invalidServerURL
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw MeetingRecorderError.signedOut
        }

        // Re-check App Lock & protected data right after async cookie lookup before claiming `.uploading`.
        guard AppLockPolicy.allowsMeetingRecordingUpload(
            isLocked: lockChecker.isLockedForHeadlessExecution()
        ) else {
            throw MeetingRecorderError.appLocked
        }
        guard protectedDataChecker.isProtectedDataAvailable() else {
            throw MeetingRecorderError.protectedDataUnavailable
        }

        var session = try store.markUploading(
            sessionID: sessionID,
            expectedProfileID: profile.id,
            now: now
        )
        let orderedChunks = session.chunks.sorted { $0.index < $1.index }
        guard !orderedChunks.isEmpty else {
            store.markUploadFailed(sessionID: sessionID, error: MeetingRecorderError.emptyAudio.localizedDescription, now: now)
            throw MeetingRecorderError.emptyAudio
        }

        let effectiveHostID = profile.kind == .hub
            ? (session.hostID ?? hintsStore?.load(forProfileID: profile.id)?.lastHostID
                ?? hintsStore?.load(forProfileID: profile.id)?.hosts.first(where: { $0.enabled && $0.isDefault })?.id
                ?? hintsStore?.load(forProfileID: profile.id)?.hosts.first(where: \.enabled)?.id)
            : nil

        // Resolve vault before transcribing so we fail fast if no vault is configured.
        let effectiveVaultID = await resolveVaultID(
            session: session,
            profile: profile,
            hostID: effectiveHostID,
            originGuard: originGuard,
            cookieHeader: cookieHeader
        )
        guard let effectiveVaultID else {
            store.markUploadFailed(sessionID: sessionID, error: MeetingRecorderError.noVaultAvailable.localizedDescription, now: now)
            throw MeetingRecorderError.noVaultAvailable
        }

        var deletedAudioFilesCount = 0

        // Step 1: Sequential chronological chunk transcription (idempotent across retries).
        var previousTranscript: String?
        for (position, chunk) in orderedChunks.enumerated() {
            onProgress?(position, orderedChunks.count)

            if chunk.status == .transcribed {
                if let existingText = chunk.transcriptText, !existingText.isEmpty {
                    previousTranscript = existingText
                }
                continue
            }
            if chunk.status == .unrecoverable || chunk.status == .empty {
                // Already marked unrecoverable or empty on a prior attempt.
                continue
            }

            // Re-check App Lock & protected data dynamically before every chunk transcode & upload.
            guard AppLockPolicy.allowsMeetingRecordingUpload(
                isLocked: lockChecker.isLockedForHeadlessExecution()
            ) else {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.appLocked
            }
            guard protectedDataChecker.isProtectedDataAvailable() else {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.protectedDataUnavailable
            }

            let fileURL: URL
            do {
                fileURL = try store.chunkFileURL(sessionID: session.id, fileName: chunk.fileName)
            } catch let error as MeetingRecorderError {
                store.recordChunkFailed(sessionID: session.id, chunkID: chunk.id, error: error.localizedDescription, now: now)
                throw error
            }

            let effectiveFileSizeBytes: Int64 = {
                if let attrs = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
                   let size = attrs[.size] as? NSNumber {
                    return max(0, size.int64Value)
                }
                return max(0, chunk.byteCount)
            }()

            let decoded: (pcmData: Data, durationMs: Int)
            do {
                decoded = try await transcoder.decodeToPCM16Mono16kHz(fileURL: fileURL)
            } catch MeetingRecorderError.protectedDataUnavailable {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.protectedDataUnavailable
            } catch MeetingRecorderError.fileAccessUnavailable(let detail) {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.fileAccessUnavailable(detail)
            } catch let error where MeetingRecorderError.isRetryableFileAccessError(error) {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.fileAccessUnavailable(error.localizedDescription)
            } catch MeetingRecorderError.emptyAudioSegment {
                guard protectedDataChecker.isProtectedDataAvailable() else {
                    store.markPausedForLock(sessionID: session.id, now: now)
                    throw MeetingRecorderError.protectedDataUnavailable
                }
                if MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: effectiveFileSizeBytes) {
                    // Genuine header-only segment (<= 32 KiB, zero audio frames): omit neutrally
                    // without deleting the file early so it is cleaned up only with the rest of
                    // the session after a successful Notes ingest.
                    session = try store.recordChunkEmpty(
                        sessionID: session.id,
                        chunkID: chunk.id,
                        now: now
                    )
                    continue
                }
                // Larger file (> 32 KiB) reporting zero frames is NOT header-only — treat as
                // corrupt so non-crash chunks fail and keep audio while crash-recovered chunks
                // emit the visible unrecoverable placeholder.
                let detail = "Audio segment reported zero decodable frames despite \(effectiveFileSizeBytes) bytes on disk."
                if chunk.recoveredFromCrash {
                    session = try store.recordChunkUnrecoverable(
                        sessionID: session.id,
                        chunkID: chunk.id,
                        error: detail,
                        now: now
                    )
                    continue
                }
                let err = MeetingRecorderError.corruptAudioSegment(detail)
                store.recordChunkFailed(
                    sessionID: session.id,
                    chunkID: chunk.id,
                    error: err.localizedDescription,
                    now: now
                )
                throw err
            } catch MeetingRecorderError.corruptAudioSegment(let detail) {
                guard protectedDataChecker.isProtectedDataAvailable() else {
                    store.markPausedForLock(sessionID: session.id, now: now)
                    throw MeetingRecorderError.protectedDataUnavailable
                }
                if chunk.recoveredFromCrash {
                    // Crash-interrupted segment failed decoding with confirmed content corruption:
                    // mark `.unrecoverable` (deferring file cleanup until Notes save succeeds for
                    // at least one good chunk) and continue with remaining segments.
                    session = try store.recordChunkUnrecoverable(
                        sessionID: session.id,
                        chunkID: chunk.id,
                        error: detail,
                        now: now
                    )
                    continue
                }
                // Never auto-delete or skip audio for a cleanly closed (non-crash-recovered) chunk.
                let err = MeetingRecorderError.corruptAudioSegment(detail)
                store.recordChunkFailed(
                    sessionID: session.id,
                    chunkID: chunk.id,
                    error: err.localizedDescription,
                    now: now
                )
                throw err
            } catch {
                guard protectedDataChecker.isProtectedDataAvailable() else {
                    store.markPausedForLock(sessionID: session.id, now: now)
                    throw MeetingRecorderError.protectedDataUnavailable
                }
                // Non-corruption decode error (even on crash-recovered chunks): keep audio intact
                // and fail cleanly rather than marking unrecoverable.
                let wrapped = MeetingRecorderError.transcriptionFailed(error.localizedDescription)
                store.recordChunkFailed(
                    sessionID: session.id,
                    chunkID: chunk.id,
                    error: wrapped.localizedDescription,
                    now: now
                )
                throw wrapped
            }

            // Re-check App Lock & protected data after local transcoding before sending audio over the network.
            guard AppLockPolicy.allowsMeetingRecordingUpload(
                isLocked: lockChecker.isLockedForHeadlessExecution()
            ) else {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.appLocked
            }
            guard protectedDataChecker.isProtectedDataAvailable() else {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.protectedDataUnavailable
            }

            do {
                guard !decoded.pcmData.isEmpty else {
                    if MeetingEmptySegmentClassifier.isHeaderOnly(fileSizeBytes: effectiveFileSizeBytes) {
                        // Small header-only file decoded to zero frames: omit neutrally
                        // (never deleting the file early).
                        session = try store.recordChunkEmpty(
                            sessionID: session.id,
                            chunkID: chunk.id,
                            now: now
                        )
                        continue
                    }
                    let detail = "Audio segment produced zero PCM frames despite \(effectiveFileSizeBytes) bytes on disk."
                    if chunk.recoveredFromCrash {
                        session = try store.recordChunkUnrecoverable(
                            sessionID: session.id,
                            chunkID: chunk.id,
                            error: detail,
                            now: now
                        )
                        continue
                    }
                    let err = MeetingRecorderError.corruptAudioSegment(detail)
                    store.recordChunkFailed(
                        sessionID: session.id,
                        chunkID: chunk.id,
                        error: err.localizedDescription,
                        now: now
                    )
                    throw err
                }

                let continuityPrompt = MeetingTranscriptStitcher.buildContinuityPrompt(
                    previousTranscript: previousTranscript,
                    title: session.title
                )
                let text = try await transcribePCMData(
                    decoded.pcmData,
                    durationMs: decoded.durationMs,
                    baseIdempotencyKey: chunk.idempotencyKey,
                    continuityPrompt: continuityPrompt,
                    baseURLString: profile.urlString,
                    hostID: effectiveHostID,
                    originGuard: originGuard,
                    cookieHeader: cookieHeader
                )
                session = try store.recordChunkTranscribed(
                    sessionID: session.id,
                    chunkID: chunk.id,
                    transcriptText: text,
                    now: now
                )
                if !text.isEmpty {
                    previousTranscript = text
                }
            } catch MeetingRecorderError.appLocked {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.appLocked
            } catch MeetingRecorderError.protectedDataUnavailable {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.protectedDataUnavailable
            } catch let error as MeetingRecorderError {
                store.recordChunkFailed(
                    sessionID: session.id,
                    chunkID: chunk.id,
                    error: error.localizedDescription,
                    now: now
                )
                throw error
            } catch {
                let wrapped = MeetingRecorderError.transcriptionFailed(error.localizedDescription)
                store.recordChunkFailed(
                    sessionID: session.id,
                    chunkID: chunk.id,
                    error: wrapped.localizedDescription,
                    now: now
                )
                throw wrapped
            }
        }
        onProgress?(orderedChunks.count, orderedChunks.count)

        // Never save a placeholder-only note or delete audio when zero chunks actually decoded.
        guard session.transcribedChunkCount > 0 else {
            let err = MeetingRecorderError.noDecodableAudio
            store.markUploadFailed(sessionID: session.id, error: err.localizedDescription, now: now)
            throw err
        }

        // Re-check App Lock & protected data right before Notes ingest!
        guard AppLockPolicy.allowsMeetingRecordingUpload(
            isLocked: lockChecker.isLockedForHeadlessExecution()
        ) else {
            store.markPausedForLock(sessionID: session.id, now: now)
            throw MeetingRecorderError.appLocked
        }
        guard protectedDataChecker.isProtectedDataAvailable() else {
            store.markPausedForLock(sessionID: session.id, now: now)
            throw MeetingRecorderError.protectedDataUnavailable
        }

        // Step 2 & 3: Stitch timestamped transcript and save into chosen Notes vault.
        let savedPath: String
        let deduplicated: Bool
        let savedPartCount: Int
        if let alreadySaved = session.savedNotePath, !alreadySaved.isEmpty {
            savedPath = alreadySaved
            deduplicated = true
            savedPartCount = max(1, session.savedCapturePartCount)
        } else {
            let saveOutcome: (path: String, deduplicated: Bool, partCount: Int)
            do {
                saveOutcome = try await saveTranscriptToNotes(
                    session: session,
                    profile: profile,
                    hostID: effectiveHostID,
                    vaultID: effectiveVaultID,
                    originGuard: originGuard,
                    cookieHeader: cookieHeader,
                    now: now
                )
            } catch MeetingRecorderError.appLocked {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.appLocked
            } catch MeetingRecorderError.protectedDataUnavailable {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.protectedDataUnavailable
            } catch let error as MeetingRecorderError {
                store.markUploadFailed(sessionID: session.id, error: error.localizedDescription, now: now)
                throw error
            } catch {
                let wrapped = MeetingRecorderError.notesSaveFailed(error.localizedDescription)
                store.markUploadFailed(sessionID: session.id, error: wrapped.localizedDescription, now: now)
                throw wrapped
            }
            savedPath = saveOutcome.path
            deduplicated = saveOutcome.deduplicated
            savedPartCount = saveOutcome.partCount
        }

        // Step 4: Guaranteed immediate local audio chunk deletion upon confirmed server save
        // (deletes every chunk file in the session, including any `.unrecoverable` crash-recovered chunks).
        deletedAudioFilesCount += store.recordNotesSavedAndDeleteLocalAudio(
            sessionID: session.id,
            savedNotePath: savedPath,
            now: now
        )

        // Step 5: Optional user-selected Pocket Agent follow-up prompt (never auto-approving edits).
        var followUpChatID = session.followUpChatID
        var followUpSent = session.followUpSent
        if session.triggerFollowUpAgent && !followUpSent {
            guard AppLockPolicy.allowsMeetingRecordingUpload(
                isLocked: lockChecker.isLockedForHeadlessExecution()
            ) else {
                // Notes ingest is already confirmed and local audio is already deleted;
                // pause cleanly so follow-up runs after unlock without leaking anything while locked.
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.appLocked
            }
            guard protectedDataChecker.isProtectedDataAvailable() else {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.protectedDataUnavailable
            }
            do {
                followUpChatID = try await sendFollowUpPrompt(
                    session: session,
                    savedNotePath: savedPath,
                    profile: profile,
                    hostID: effectiveHostID,
                    vaultID: effectiveVaultID,
                    originGuard: originGuard,
                    cookieHeader: cookieHeader,
                    now: now
                )
                followUpSent = true
            } catch MeetingRecorderError.appLocked {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.appLocked
            } catch MeetingRecorderError.protectedDataUnavailable {
                store.markPausedForLock(sessionID: session.id, now: now)
                throw MeetingRecorderError.protectedDataUnavailable
            } catch let error as MeetingRecorderError {
                // Local audio chunks are already deleted because Notes ingest succeeded.
                store.markUploadFailed(sessionID: session.id, error: error.localizedDescription, now: now)
                throw error
            } catch {
                let wrapped = MeetingRecorderError.followUpFailed(error.localizedDescription)
                store.markUploadFailed(sessionID: session.id, error: wrapped.localizedDescription, now: now)
                throw wrapped
            }
        }

        // Step 6: Remove completed session folder & manifest entry completely.
        let finalTranscribed = session.transcribedChunkCount
        let finalUnrecoverable = session.unrecoverableChunkCount
        let finalEmpty = session.emptyChunkCount
        store.completeAndCleanupSession(sessionID: session.id, now: now)

        return MeetingUploadResult(
            sessionID: session.id,
            savedNotePath: savedPath,
            transcribedChunkCount: finalTranscribed,
            unrecoverableChunkCount: finalUnrecoverable,
            emptyChunkCount: finalEmpty,
            totalChunkCount: orderedChunks.count,
            savedPartCount: savedPartCount,
            localAudioFilesDeleted: deletedAudioFilesCount,
            followUpChatID: followUpChatID,
            followUpSent: followUpSent,
            deduplicated: deduplicated
        )
    }

    /// Flushes all pending/failed recordings belonging to `profile` sequentially
    /// (called automatically on reconnect or protected-data availability when unlocked).
    @discardableResult
    public func uploadAllPending(
        for profile: ServerProfile?,
        now: Date = Date()
    ) async -> [Result<MeetingUploadResult, Error>] {
        guard let profile,
              AppLockPolicy.allowsMeetingRecordingUpload(
                  isLocked: lockChecker.isLockedForHeadlessExecution()
              ),
              protectedDataChecker.isProtectedDataAvailable() else {
            return []
        }
        let pending = store.pendingUploadSessions(forProfileID: profile.id)
            .sorted { $0.createdAt < $1.createdAt }
        var results: [Result<MeetingUploadResult, Error>] = []
        for session in pending {
            do {
                let outcome = try await upload(sessionID: session.id, profile: profile, now: now)
                results.append(.success(outcome))
            } catch let error as MeetingRecorderError {
                results.append(.failure(error))
                if error == .appLocked || error == .protectedDataUnavailable || error == .signedOut {
                    break
                }
            } catch {
                results.append(.failure(error))
            }
        }
        return results
    }

    // MARK: - Private Pipeline Steps

    private func transcribePCMData(
        _ pcmData: Data,
        durationMs: Int,
        baseIdempotencyKey: String,
        continuityPrompt: String?,
        baseURLString: String,
        hostID: String?,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async throws -> String {
        if pcmData.count <= MeetingRecorderLimits.maxSingleTranscribePCMBytes {
            do {
                return try await sendSingleTranscribe(
                    pcmData: pcmData,
                    durationMs: durationMs,
                    idempotencyKey: baseIdempotencyKey,
                    continuityPrompt: continuityPrompt,
                    baseURLString: baseURLString,
                    hostID: hostID,
                    originGuard: originGuard,
                    cookieHeader: cookieHeader
                )
            } catch TranscribeInternalError.payloadTooLarge {
                // Backward-compatibility fallback for servers still enforcing a 1 MiB JSON body limit.
                return try await transcribeInSlices(
                    pcmData: pcmData,
                    sliceBytes: MeetingRecorderLimits.fallback413SlicePCMBytes,
                    baseIdempotencyKey: baseIdempotencyKey,
                    initialContinuityPrompt: continuityPrompt,
                    baseURLString: baseURLString,
                    hostID: hostID,
                    originGuard: originGuard,
                    cookieHeader: cookieHeader
                )
            }
        }

        return try await transcribeInSlices(
            pcmData: pcmData,
            sliceBytes: MeetingRecorderLimits.maxSingleTranscribePCMBytes,
            baseIdempotencyKey: baseIdempotencyKey,
            initialContinuityPrompt: continuityPrompt,
            baseURLString: baseURLString,
            hostID: hostID,
            originGuard: originGuard,
            cookieHeader: cookieHeader
        )
    }

    private func transcribeInSlices(
        pcmData: Data,
        sliceBytes: Int,
        baseIdempotencyKey: String,
        initialContinuityPrompt: String?,
        baseURLString: String,
        hostID: String?,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async throws -> String {
        // Align slice size to 2-byte PCM16 sample boundary.
        let alignedSlice = max(32_000, (sliceBytes / 2) * 2)
        var offset = 0
        var partIndex = 0
        var parts: [String] = []
        var prompt = initialContinuityPrompt

        while offset < pcmData.count {
            guard AppLockPolicy.allowsMeetingRecordingUpload(
                isLocked: lockChecker.isLockedForHeadlessExecution()
            ) else {
                throw MeetingRecorderError.appLocked
            }
            guard protectedDataChecker.isProtectedDataAvailable() else {
                throw MeetingRecorderError.protectedDataUnavailable
            }
            let end = min(pcmData.count, offset + alignedSlice)
            let slice = pcmData.subdata(in: offset..<end)
            let sliceDurationMs = max(1, (slice.count * 1000) / MeetingRecorderLimits.transcribeBytesPerSecond)
            let text = try await sendSingleTranscribe(
                pcmData: slice,
                durationMs: sliceDurationMs,
                idempotencyKey: "\(baseIdempotencyKey)-p\(partIndex)",
                continuityPrompt: prompt,
                baseURLString: baseURLString,
                hostID: hostID,
                originGuard: originGuard,
                cookieHeader: cookieHeader
            )
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                parts.append(trimmed)
                prompt = MeetingTranscriptStitcher.buildContinuityPrompt(
                    previousTranscript: trimmed,
                    title: ""
                )
            }
            offset = end
            partIndex += 1
        }
        return parts.joined(separator: " ")
    }

    private enum TranscribeInternalError: Error {
        case payloadTooLarge
    }

    private func sendSingleTranscribe(
        pcmData: Data,
        durationMs: Int,
        idempotencyKey: String,
        continuityPrompt: String?,
        baseURLString: String,
        hostID: String?,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async throws -> String {
        guard let req = MeetingRecorderRequestBuilder.transcribeChunkRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            pcmData: pcmData,
            durationMs: durationMs,
            idempotencyKey: idempotencyKey,
            continuityPrompt: continuityPrompt,
            cookieHeader: cookieHeader
        ) else {
            throw MeetingRecorderError.invalidServerURL
        }

        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: req, originGuard: originGuard)
        } catch let error as HeadlessClientError {
            throw mapHeadlessError(error)
        } catch {
            throw MeetingRecorderError.transcriptionFailed(error.localizedDescription)
        }

        if http.statusCode == 401 || http.statusCode == 403 {
            throw MeetingRecorderError.signedOut
        }
        if http.statusCode == 413 {
            throw TranscribeInternalError.payloadTooLarge
        }
        guard (200...299).contains(http.statusCode) else {
            let msg = Self.extractErrorMessage(from: data)
                ?? "Transcription failed (HTTP \(http.statusCode))."
            throw MeetingRecorderError.transcriptionFailed(msg)
        }
        struct TranscribeResp: Decodable { let text: String }
        guard let parsed = try? JSONDecoder().decode(TranscribeResp.self, from: data) else {
            throw MeetingRecorderError.transcriptionFailed("Unexpected transcription response.")
        }
        return parsed.text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func saveTranscriptToNotes(
        session: MeetingRecordingSession,
        profile: ServerProfile,
        hostID: String?,
        vaultID: String,
        originGuard: OriginGuard,
        cookieHeader: String,
        now: Date
    ) async throws -> (path: String, deduplicated: Bool, partCount: Int) {
        switch session.destination {
        case .dailyNote, .inboxNote:
            let markdown = MeetingTranscriptStitcher.stitchMarkdown(
                session: session,
                includeFrontmatter: false
            )
            let parts = MeetingTranscriptStitcher.splitMarkdownForCapture(
                markdown: markdown,
                title: session.title,
                baseCaptureID: session.captureID,
                maxUTF16Length: maxCapturePartUTF16Length
            )
            let target = session.destination == .dailyNote ? "daily" : "inbox"
            var resolvedPath = target
            var allDeduplicated = true

            for part in parts {
                if part.partIndex <= session.savedCapturePartCount {
                    continue
                }
                guard AppLockPolicy.allowsMeetingRecordingUpload(
                    isLocked: lockChecker.isLockedForHeadlessExecution()
                ) else {
                    throw MeetingRecorderError.appLocked
                }
                guard protectedDataChecker.isProtectedDataAvailable() else {
                    throw MeetingRecorderError.protectedDataUnavailable
                }

                guard let req = CaptureRequestBuilder.noteCaptureRequest(
                    baseURLString: profile.urlString,
                    hostID: hostID,
                    vaultID: vaultID,
                    target: target,
                    captureID: part.captureID,
                    text: part.text,
                    title: session.destination == .inboxNote ? part.title : nil,
                    attachmentIDs: [],
                    cookieHeader: cookieHeader
                ) else {
                    throw MeetingRecorderError.invalidServerURL
                }
                let (data, http): (Data, HTTPURLResponse)
                do {
                    (data, http) = try await transport.data(for: req, originGuard: originGuard)
                } catch let error as HeadlessClientError {
                    throw mapHeadlessError(error)
                } catch {
                    throw MeetingRecorderError.notesSaveFailed(error.localizedDescription)
                }
                if http.statusCode == 401 || http.statusCode == 403 {
                    throw MeetingRecorderError.signedOut
                }
                guard (200...299).contains(http.statusCode) else {
                    let msg = Self.extractErrorMessage(from: data)
                        ?? "Could not save transcript to Notes (HTTP \(http.statusCode))."
                    throw MeetingRecorderError.notesSaveFailed(msg)
                }
                struct CaptureResp: Decodable {
                    let path: String?
                    let deduplicated: Bool?
                }
                let parsed = try? JSONDecoder().decode(CaptureResp.self, from: data)
                if let returnedPath = parsed?.path, !returnedPath.isEmpty {
                    if part.partIndex == 1 || resolvedPath == target {
                        resolvedPath = returnedPath
                    }
                }
                if parsed?.deduplicated != true {
                    allDeduplicated = false
                }
                store.recordCapturePartSaved(
                    sessionID: session.id,
                    completedPartCount: part.partIndex,
                    now: now
                )
            }
            return (resolvedPath, allDeduplicated, parts.count)

        case .knowledgeRaw:
            let notePath: String
            if let planned = session.plannedRawNotePath, !planned.isEmpty {
                notePath = planned
            } else {
                let rawFolder = await fetchKnowledgeRawFolder(
                    baseURLString: profile.urlString,
                    hostID: hostID,
                    vaultID: vaultID,
                    originGuard: originGuard,
                    cookieHeader: cookieHeader
                )
                let built = MeetingTranscriptStitcher.buildKnowledgeRawNotePath(
                    title: session.title,
                    sessionID: session.id,
                    rawFolder: rawFolder,
                    date: session.createdAt
                )
                store.recordPlannedRawNotePath(sessionID: session.id, path: built, now: now)
                notePath = built
            }

            guard AppLockPolicy.allowsMeetingRecordingUpload(
                isLocked: lockChecker.isLockedForHeadlessExecution()
            ) else {
                throw MeetingRecorderError.appLocked
            }
            guard protectedDataChecker.isProtectedDataAvailable() else {
                throw MeetingRecorderError.protectedDataUnavailable
            }

            let markdown = MeetingTranscriptStitcher.stitchMarkdown(
                session: session,
                includeFrontmatter: true
            )
            guard let req = MeetingRecorderRequestBuilder.createNoteRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                vaultID: vaultID,
                path: notePath,
                content: markdown,
                cookieHeader: cookieHeader
            ) else {
                throw MeetingRecorderError.invalidServerURL
            }

            let (data, http): (Data, HTTPURLResponse)
            do {
                (data, http) = try await transport.data(for: req, originGuard: originGuard)
            } catch let error as HeadlessClientError {
                throw mapHeadlessError(error)
            } catch {
                throw MeetingRecorderError.notesSaveFailed(error.localizedDescription)
            }
            if http.statusCode == 401 || http.statusCode == 403 {
                throw MeetingRecorderError.signedOut
            }
            // Idempotent retry: our deterministic `plannedRawNotePath` already landed on a prior attempt.
            if http.statusCode == 409 {
                return (notePath, true, 1)
            }
            guard (200...299).contains(http.statusCode) else {
                let msg = Self.extractErrorMessage(from: data)
                    ?? "Could not create note in Knowledge Studio raw/ (HTTP \(http.statusCode))."
                throw MeetingRecorderError.notesSaveFailed(msg)
            }
            struct CreateResp: Decodable { let path: String? }
            let parsed = try? JSONDecoder().decode(CreateResp.self, from: data)
            return (parsed?.path ?? notePath, false, 1)
        }
    }

    private func sendFollowUpPrompt(
        session: MeetingRecordingSession,
        savedNotePath: String,
        profile: ServerProfile,
        hostID: String?,
        vaultID: String,
        originGuard: OriginGuard,
        cookieHeader: String,
        now: Date
    ) async throws -> String {
        let chatID: String
        if let existing = session.followUpChatID, !existing.isEmpty {
            chatID = existing
        } else {
            guard let createReq = MeetingRecorderRequestBuilder.createVaultPlannerChatRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                vaultID: vaultID,
                workspaceID: session.followUpWorkspaceID,
                title: "Meeting: \(session.title)",
                cookieHeader: cookieHeader
            ) else {
                throw MeetingRecorderError.invalidServerURL
            }
            let (createData, createHTTP): (Data, HTTPURLResponse)
            do {
                (createData, createHTTP) = try await transport.data(for: createReq, originGuard: originGuard)
            } catch let error as HeadlessClientError {
                throw mapHeadlessError(error)
            } catch {
                throw MeetingRecorderError.followUpFailed(error.localizedDescription)
            }
            if createHTTP.statusCode == 401 || createHTTP.statusCode == 403 {
                throw MeetingRecorderError.signedOut
            }
            guard (200...299).contains(createHTTP.statusCode) else {
                let msg = Self.extractErrorMessage(from: createData)
                    ?? "Could not create Pocket Agent chat (HTTP \(createHTTP.statusCode))."
                throw MeetingRecorderError.followUpFailed(msg)
            }
            struct ChatResp: Decodable { let id: String }
            guard let created = try? JSONDecoder().decode(ChatResp.self, from: createData) else {
                throw MeetingRecorderError.followUpFailed("Unexpected chat creation response.")
            }
            chatID = created.id
            store.recordFollowUpChatID(sessionID: session.id, chatID: chatID, now: now)
        }

        guard AppLockPolicy.allowsMeetingRecordingUpload(
            isLocked: lockChecker.isLockedForHeadlessExecution()
        ) else {
            throw MeetingRecorderError.appLocked
        }
        guard protectedDataChecker.isProtectedDataAvailable() else {
            throw MeetingRecorderError.protectedDataUnavailable
        }

        let prompt = MeetingTranscriptStitcher.buildFollowUpPrompt(
            session: session,
            savedNotePath: savedNotePath
        )
        guard let msgReq = CaptureRequestBuilder.sendPlannerMessageRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            chatID: chatID,
            content: prompt,
            attachmentIDs: [],
            cookieHeader: cookieHeader
        ) else {
            throw MeetingRecorderError.invalidServerURL
        }

        // Kick off the Pocket Agent turn via SSE and stop reading immediately on first frame —
        // NEVER auto-approving any tool calls or edits requested by the agent.
        let http: HTTPURLResponse
        do {
            http = try await transport.streamSSE(
                for: msgReq,
                originGuard: originGuard,
                maxBytes: 64 * 1024
            ) { _ in
                false
            }
        } catch let error as HeadlessClientError {
            throw mapHeadlessError(error)
        } catch {
            throw MeetingRecorderError.followUpFailed(error.localizedDescription)
        }

        if http.statusCode == 401 || http.statusCode == 403 {
            throw MeetingRecorderError.signedOut
        }
        guard (200...299).contains(http.statusCode) else {
            throw MeetingRecorderError.followUpFailed("Pocket Agent rejected follow-up prompt (HTTP \(http.statusCode)).")
        }
        return chatID
    }

    private func fetchKnowledgeRawFolder(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async -> String {
        guard let req = MeetingRecorderRequestBuilder.vaultConfigRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookieHeader
        ),
              let (data, http) = try? await transport.data(for: req, originGuard: originGuard),
              (200...299).contains(http.statusCode) else {
            return "raw"
        }
        struct VaultConfigResp: Decodable {
            struct ConfigBody: Decodable {
                struct Knowledge: Decodable {
                    struct Folders: Decodable { let raw: String? }
                    let folders: Folders?
                }
                let knowledge: Knowledge?
            }
            let config: ConfigBody?
        }
        return (try? JSONDecoder().decode(VaultConfigResp.self, from: data))?.config?.knowledge?.folders?.raw ?? "raw"
    }

    private func resolveVaultID(
        session: MeetingRecordingSession,
        profile: ServerProfile,
        hostID: String?,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async -> String? {
        if let explicit = session.vaultID, !explicit.isEmpty {
            return explicit
        }
        let cached = hintsStore?.load(forProfileID: profile.id)
        let vaultsForHost = cached?.vaults(forHostID: hostID) ?? []
        if let lastVault = cached?.lastVaultID,
           vaultsForHost.contains(where: { $0.id == lastVault }) {
            return lastVault
        }
        if let firstCached = vaultsForHost.first?.id {
            return firstCached
        }
        guard let req = CaptureRequestBuilder.listVaultsRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            cookieHeader: cookieHeader
        ),
              let (data, http) = try? await transport.data(for: req, originGuard: originGuard),
              (200...299).contains(http.statusCode) else {
            return nil
        }
        struct VaultsEnv: Decodable { let vaults: [SharedVaultHint] }
        return (try? JSONDecoder().decode(VaultsEnv.self, from: data))?.vaults.first?.id
    }

    private func mapHeadlessError(_ error: HeadlessClientError) -> MeetingRecorderError {
        switch error {
        case .appLocked: return .appLocked
        case .signedOut: return .signedOut
        case .notConfigured: return .notConfigured
        case .invalidServerURL: return .invalidServerURL
        case .crossOriginRedirectRefused: return .crossOriginRedirectRefused
        default: return .transcriptionFailed(error.localizedDescription)
        }
    }

    private static func extractErrorMessage(from data: Data) -> String? {
        struct ErrorEnv: Decodable {
            struct Inner: Decodable { let message: String? }
            let error: Inner?
        }
        guard let parsed = try? JSONDecoder().decode(ErrorEnv.self, from: data),
              let msg = parsed.error?.message?.trimmingCharacters(in: .whitespacesAndNewlines),
              !msg.isEmpty else {
            return nil
        }
        return msg
    }
}
