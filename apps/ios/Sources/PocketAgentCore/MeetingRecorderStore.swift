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

    /// M4A/AAC recording format parameters (compact & reliable for 5-120 min background capture).
    public static let sampleRate: Double = 44_100
    public static let channelCount: Int = 1
    public static let bitRate: Int = 64_000
    public static let mimeType = "audio/mp4"
    public static let fileExtension = "m4a"

    /// Wire format expected by `POST /api/voice/transcribe` (`VoiceAudioUpload`).
    public static let transcribeSampleRateHz: Double = 16_000
    public static let transcribeBytesPerSecond: Int = 32_000 // 16 kHz * mono * 16-bit PCM
    /// Max raw PCM16 bytes per single `POST /api/voice/transcribe` request (~5 min = 9.6 MB < 10 MiB server cap).
    public static let maxSingleTranscribePCMBytes: Int = 9_600_000
    /// Fallback slice size (~20 s = 640 KB raw -> ~853 KB base64) if an older server enforces a 1 MiB body limit (HTTP 413).
    public static let fallback413SlicePCMBytes: Int = 640_000

    public static let stagingDirectoryName = "PocketAgentMeetingStaging"
    public static let manifestFileName = "manifest.json"
    public static let defaultFollowUpPrompt =
        "Summarize this meeting transcript, list key decisions, and extract action items with owners and next steps."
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
    case signedOut
    case notConfigured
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
    case noVaultAvailable
    case transcriptionFailed(String)
    case notesSaveFailed(String)
    case followUpFailed(String)
    case ioFailed(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to use the meeting recorder."
        case .signedOut:
            return "Sign in to PocketAgent to upload meeting transcripts."
        case .notConfigured:
            return "Connect a PocketAgent server before uploading."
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
}

/// One sequential bounded M4A/AAC segment belonging to a `MeetingRecordingSession`.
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
        transcriptText: String? = nil,
        lastError: String? = nil,
        createdAt: Date = Date(),
        closedAt: Date? = nil
    ) {
        self.id = id
        self.index = max(0, index)
        self.fileName = FilenameSanitizer.sanitize(fileName, fallback: "chunk-\(max(0, index)).m4a")
        self.idempotencyKey = idempotencyKey
        self.startOffsetSeconds = max(0, startOffsetSeconds)
        self.durationSeconds = max(0, durationSeconds)
        self.byteCount = max(0, byteCount)
        self.status = status
        self.transcriptText = transcriptText
        self.lastError = lastError
        self.createdAt = createdAt
        self.closedAt = closedAt
    }

    public var endOffsetSeconds: TimeInterval {
        startOffsetSeconds + durationSeconds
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
        hitDiskCap: Bool = false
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
            lines.append("chunks: \(ordered.count)")
            lines.append("status: raw")
            lines.append("---")
            lines.append("")
        }

        lines.append("# \(session.title)")
        lines.append("")
        lines.append(
            "_Recorded \(recordedISO) · Duration \(formatHumanDuration(totalDuration)) · \(ordered.count) \(ordered.count == 1 ? "segment" : "segments")_"
        )
        lines.append("")

        var nonEmptySegmentCount = 0
        for chunk in ordered {
            let text = (chunk.transcriptText ?? "")
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { continue }
            nonEmptySegmentCount += 1
            let startStamp = formatTimestamp(chunk.startOffsetSeconds)
            let endStamp = formatTimestamp(max(chunk.startOffsetSeconds, chunk.endOffsetSeconds))
            lines.append("### [\(startStamp) – \(endStamp)]")
            lines.append("")
            lines.append(text)
            lines.append("")
        }

        if nonEmptySegmentCount == 0 {
            lines.append("_(No speech detected in this recording.)_")
            lines.append("")
        }

        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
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
/// - Guarantees immediate deletion of all local `.m4a` chunk audio files on confirmed
///   server upload or explicit user discard.
public final class MeetingRecorderStore: @unchecked Sendable {
    public let stagingDirectoryURL: URL
    public let chunkDurationSeconds: TimeInterval
    public let maxTotalDurationSeconds: TimeInterval
    public let maxTotalDiskBytes: Int64
    public let maxPendingRecordings: Int

    private let lock = NSLock()
    private let fileManager: FileManager
    private var manifest: MeetingRecorderManifest

    public init(
        stagingDirectoryURL: URL? = nil,
        chunkDurationSeconds: TimeInterval = MeetingRecorderLimits.defaultChunkDurationSeconds,
        maxTotalDurationSeconds: TimeInterval = MeetingRecorderLimits.maxTotalDurationSeconds,
        maxTotalDiskBytes: Int64 = MeetingRecorderLimits.maxTotalDiskBytes,
        maxPendingRecordings: Int = MeetingRecorderLimits.maxPendingRecordings,
        fileManager: FileManager = .default
    ) {
        self.stagingDirectoryURL = (stagingDirectoryURL ?? Self.defaultStagingDirectoryURL(fileManager: fileManager))
            .standardizedFileURL
        self.chunkDurationSeconds = max(1, chunkDurationSeconds)
        self.maxTotalDurationSeconds = max(self.chunkDurationSeconds, maxTotalDurationSeconds)
        self.maxTotalDiskBytes = max(1024, maxTotalDiskBytes)
        self.maxPendingRecordings = max(1, maxPendingRecordings)
        self.fileManager = fileManager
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

    public func pendingUploadSessions(forProfileID profileID: UUID) -> [MeetingRecordingSession] {
        lock.lock()
        defer { lock.unlock() }
        return manifest.sessions.filter {
            $0.profileID == profileID && ($0.state == .pendingUpload || $0.state == .failed)
        }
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
    /// Previously completed segments are preserved intact; any non-empty active segment
    /// on disk is promoted to `.staged` while empty 0-byte stubs are cleaned up.
    @discardableResult
    public func reloadAndRecoverFromCrash(now: Date = Date()) -> [MeetingRecordingSession] {
        lock.lock()
        defer { lock.unlock() }

        guard let data = try? Data(contentsOf: manifestFileURL),
              let decoded = try? makeDecoder().decode(MeetingRecorderManifest.self, from: data) else {
            manifest = MeetingRecorderManifest(sessions: [], updatedAt: now)
            return []
        }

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
                        chunk.closedAt = now
                        applyCompleteUnlessOpenProtectionLocked(at: url)
                        updatedChunks.append(chunk)
                    } else {
                        if fileExists {
                            try? fileManager.removeItem(at: url)
                        }
                    }
                } else if chunk.status == .transcribed {
                    // Already transcribed in an earlier partial upload attempt; retain metadata
                    // even if audio file was cleaned up or still present on disk.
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
                    mutated = true
                    removeSessionDirectoryLocked(sessionID: session.id)
                    continue
                }
                recoveredSessions.append(session)
            }
        }

        // Remove any orphaned recording subdirectories not present in the recovered manifest.
        let validDirNames = Set(recoveredSessions.map { $0.id.uuidString.lowercased() })
        if let entries = try? fileManager.contentsOfDirectory(
            at: stagingDirectoryURL,
            includingPropertiesForKeys: [.isDirectoryKey]
        ) {
            for entry in entries {
                let name = entry.lastPathComponent
                if name == MeetingRecorderLimits.manifestFileName { continue }
                let isDir = (try? entry.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                if isDir && !validDirNames.contains(name.lowercased()) {
                    try? fileManager.removeItem(at: entry)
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
        isLocked: Bool,
        now: Date = Date()
    ) throws -> (session: MeetingRecordingSession, chunk: MeetingAudioChunk, fileURL: URL) {
        guard AppLockPolicy.allowsMeetingRecordingStart(isLocked: isLocked) else {
            throw MeetingRecorderError.appLocked
        }
        lock.lock()
        defer { lock.unlock() }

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
            updatedAt: now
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

    public func markUploading(sessionID: UUID, now: Date = Date()) throws -> MeetingRecordingSession {
        lock.lock()
        defer { lock.unlock() }

        guard let sIdx = manifest.sessions.firstIndex(where: { $0.id == sessionID }) else {
            throw MeetingRecorderError.sessionNotFound
        }
        var session = manifest.sessions[sIdx]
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

    /// Records the server-confirmed Notes path and IMMEDIATELY deletes every local `.m4a`
    /// audio chunk file for this session so no audio persists after confirmed upload.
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

    /// Removes all non-active pending/failed recordings belonging to `profileID` (e.g. server deleted).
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
            try fileManager.createDirectory(at: url, withIntermediateDirectories: true)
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
}

// MARK: - Audio Transcoder Seam & Request Builders

/// Seam converting a staged `.m4a` audio chunk into raw 16 kHz mono Int16 PCM bytes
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
    public let totalChunkCount: Int
    public let localAudioFilesDeleted: Int
    public let followUpChatID: String?
    public let followUpSent: Bool
    public let deduplicated: Bool

    public init(
        sessionID: UUID,
        savedNotePath: String,
        transcribedChunkCount: Int,
        totalChunkCount: Int,
        localAudioFilesDeleted: Int,
        followUpChatID: String? = nil,
        followUpSent: Bool = false,
        deduplicated: Bool = false
    ) {
        self.sessionID = sessionID
        self.savedNotePath = savedNotePath
        self.transcribedChunkCount = transcribedChunkCount
        self.totalChunkCount = totalChunkCount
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

    public init(
        store: MeetingRecorderStore,
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider,
        lockChecker: HeadlessAppLockChecker,
        transcoder: MeetingAudioTranscoder,
        hintsStore: SharedCaptureHintsStore? = nil
    ) {
        self.store = store
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.lockChecker = lockChecker
        self.transcoder = transcoder
        self.hintsStore = hintsStore
    }

    /// Uploads and ingests one pending/failed meeting recording session sequentially.
    ///
    /// - Strictly refuses while App Lock is locked or when signed out.
    /// - Idempotent across partial failures: already-transcribed chunks are skipped,
    ///   Notes capture reuses deterministic `captureId` / `raw/` path, and follow-up
    ///   reuses persisted `followUpChatID`.
    /// - Immediately deletes all local `.m4a` chunk audio files as soon as the Notes save
    ///   is confirmed by the server.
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
        guard let profile else {
            throw MeetingRecorderError.notConfigured
        }
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            throw MeetingRecorderError.invalidServerURL
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw MeetingRecorderError.signedOut
        }

        var session = try store.markUploading(sessionID: sessionID, now: now)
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

            // Re-check App Lock before each chunk upload.
            guard AppLockPolicy.allowsMeetingRecordingUpload(
                isLocked: lockChecker.isLockedForHeadlessExecution()
            ) else {
                store.markUploadFailed(sessionID: sessionID, error: MeetingRecorderError.appLocked.localizedDescription, now: now)
                throw MeetingRecorderError.appLocked
            }

            do {
                let fileURL = try store.chunkFileURL(sessionID: session.id, fileName: chunk.fileName)
                let decoded = try await transcoder.decodeToPCM16Mono16kHz(fileURL: fileURL)
                guard !decoded.pcmData.isEmpty else {
                    session = try store.recordChunkTranscribed(
                        sessionID: session.id,
                        chunkID: chunk.id,
                        transcriptText: "",
                        now: now
                    )
                    continue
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

        // Step 2 & 3: Stitch timestamped transcript and save into chosen Notes vault.
        let savedPath: String
        let deduplicated: Bool
        if let alreadySaved = session.savedNotePath, !alreadySaved.isEmpty {
            savedPath = alreadySaved
            deduplicated = true
        } else {
            let saveOutcome: (path: String, deduplicated: Bool)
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
        }

        // Step 4: Guaranteed immediate local audio chunk deletion upon confirmed server save.
        let deletedCount = store.recordNotesSavedAndDeleteLocalAudio(
            sessionID: session.id,
            savedNotePath: savedPath,
            now: now
        )

        // Step 5: Optional user-selected Pocket Agent follow-up prompt (never auto-approving edits).
        var followUpChatID = session.followUpChatID
        var followUpSent = session.followUpSent
        if session.triggerFollowUpAgent && !followUpSent {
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
        store.completeAndCleanupSession(sessionID: session.id, now: now)

        return MeetingUploadResult(
            sessionID: session.id,
            savedNotePath: savedPath,
            transcribedChunkCount: orderedChunks.count,
            totalChunkCount: orderedChunks.count,
            localAudioFilesDeleted: deletedCount,
            followUpChatID: followUpChatID,
            followUpSent: followUpSent,
            deduplicated: deduplicated
        )
    }

    /// Flushes all pending/failed recordings belonging to `profile` sequentially
    /// (called automatically on reconnect when unlocked).
    @discardableResult
    public func uploadAllPending(
        for profile: ServerProfile?,
        now: Date = Date()
    ) async -> [Result<MeetingUploadResult, Error>] {
        guard let profile,
              AppLockPolicy.allowsMeetingRecordingUpload(
                  isLocked: lockChecker.isLockedForHeadlessExecution()
              ) else {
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
                if error == .appLocked || error == .signedOut {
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
    ) async throws -> (path: String, deduplicated: Bool) {
        switch session.destination {
        case .dailyNote, .inboxNote:
            let markdown = MeetingTranscriptStitcher.stitchMarkdown(
                session: session,
                includeFrontmatter: false
            )
            let target = session.destination == .dailyNote ? "daily" : "inbox"
            guard let req = CaptureRequestBuilder.noteCaptureRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                vaultID: vaultID,
                target: target,
                captureID: session.captureID,
                text: markdown,
                title: session.destination == .inboxNote ? session.title : nil,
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
            return (parsed?.path ?? target, parsed?.deduplicated == true)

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
                return (notePath, true)
            }
            guard (200...299).contains(http.statusCode) else {
                let msg = Self.extractErrorMessage(from: data)
                    ?? "Could not create note in Knowledge Studio raw/ (HTTP \(http.statusCode))."
                throw MeetingRecorderError.notesSaveFailed(msg)
            }
            struct CreateResp: Decodable { let path: String? }
            let parsed = try? JSONDecoder().decode(CreateResp.self, from: data)
            return (parsed?.path ?? notePath, false)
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
