import Foundation

/// Safety bounds and audio recording parameters for native Quick Capture voice memos.
public enum VoiceMemoLimits {
    /// Maximum single voice memo duration (15 minutes; ~7.2 MB at 64 kbps AAC).
    public static let maxDurationSeconds: TimeInterval = 15 * 60
    /// Hard raw file size cap kept below the server's 20 MiB `MAX_ATTACHMENT_BYTES`.
    public static let maxBytes: Int = 18 * 1024 * 1024
    public static let sampleRate: Double = 44_100
    public static let channelCount: Int = 1
    public static let bitRate: Int = 64_000
    public static let mimeType = "audio/mp4"
    public static let fileExtension = "m4a"
    public static let stagingSubdirectoryName = "voice-memo-staging"
    public static let orphanAgeSeconds: TimeInterval = 3600
}

public enum VoiceMemoStagingError: Error, Equatable, LocalizedError, Sendable {
    case invalidDirectory
    case fileMissing
    case emptyRecording
    case exceedsSizeLimit(maxBytes: Int)
    case unsafePath

    public var errorDescription: String? {
        switch self {
        case .invalidDirectory:
            return "Could not prepare voice memo staging directory."
        case .fileMissing:
            return "Recorded voice memo file could not be found."
        case .emptyRecording:
            return "Voice memo was empty and was discarded."
        case .exceedsSizeLimit(let maxBytes):
            let mb = max(1, maxBytes / (1024 * 1024))
            return "Voice memo exceeds the \(mb) MB limit and was discarded."
        case .unsafePath:
            return "Refused to access a voice memo outside the staging directory."
        }
    }
}

/// Metadata for a voice memo currently held transiently in the capture staging directory.
///
/// The backing `.m4a` file is deleted immediately after confirmed upload, enqueue
/// into `OfflineCaptureQueueStore`, discard, or App Lock activation.
public struct StagedVoiceMemo: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: UUID
    public let fileURL: URL
    public let fileName: String
    public let durationSeconds: TimeInterval
    public let byteCount: Int
    public let mimeType: String
    public let createdAt: Date

    public init(
        id: UUID,
        fileURL: URL,
        fileName: String,
        durationSeconds: TimeInterval,
        byteCount: Int,
        mimeType: String = VoiceMemoLimits.mimeType,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.fileURL = fileURL
        self.fileName = FilenameSanitizer.sanitize(fileName, fallback: "voice-memo.m4a")
        self.durationSeconds = max(0, durationSeconds)
        self.byteCount = max(0, byteCount)
        self.mimeType = mimeType
        self.createdAt = createdAt
    }
}

/// Pure formatting and metering helpers for voice memos.
public enum VoiceMemoLevelNormalizer {
    /// Normalizes `AVAudioRecorder.averagePower(forChannel:)` dB values (`-160...0`)
    /// into `[0.0...1.0]` for live level meters.
    public static func normalize(averagePowerDecibels db: Float) -> Double {
        guard db.isFinite else { return 0 }
        let floorDb: Double = -60.0
        let clamped = min(0.0, max(floorDb, Double(db)))
        let linear = (clamped - floorDb) / abs(floorDb)
        // Slight power curve makes quiet speech clearly visible without pinning.
        return min(1.0, max(0.0, pow(linear, 1.35)))
    }

    public static func formatDuration(_ seconds: TimeInterval) -> String {
        guard seconds.isFinite, seconds > 0 else { return "0:00" }
        let whole = Int(seconds.rounded(.down))
        let minutes = whole / 60
        let remainder = whole % 60
        return String(format: "%d:%02d", minutes, remainder)
    }

    public static func makeDisplayFileName(at date: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        return "voice-memo-\(formatter.string(from: date)).\(VoiceMemoLimits.fileExtension)"
    }
}

/// Manages transient on-disk `.m4a` files for `VoiceMemoRecorder` inside an isolated
/// staging directory, ensuring strict path containment and immediate cleanup on
/// upload, enqueue, cancel, or stale orphan sweep.
public final class VoiceMemoStagingStore: @unchecked Sendable {
    public let stagingDirectoryURL: URL
    public let maxBytes: Int

    private let lock = NSLock()
    private let fileManager: FileManager
    private var activeStagedURLs: Set<URL> = []

    public init(
        stagingDirectoryURL: URL,
        maxBytes: Int = VoiceMemoLimits.maxBytes,
        fileManager: FileManager = .default
    ) {
        self.stagingDirectoryURL = stagingDirectoryURL.standardizedFileURL
        self.maxBytes = max(1, maxBytes)
        self.fileManager = fileManager
    }

    public convenience init(
        paths: AppGroupPaths,
        maxBytes: Int = VoiceMemoLimits.maxBytes,
        fileManager: FileManager = .default
    ) {
        self.init(
            stagingDirectoryURL: paths.captureQueueDirectoryURL
                .appendingPathComponent(VoiceMemoLimits.stagingSubdirectoryName, isDirectory: true),
            maxBytes: maxBytes,
            fileManager: fileManager
        )
    }

    public var activeStagedFileCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return activeStagedURLs.count
    }

    /// Allocates a unique transient `.m4a` target URL inside `stagingDirectoryURL`.
    public func prepareRecordingTarget(
        now: Date = Date()
    ) throws -> (id: UUID, fileURL: URL, fileName: String) {
        lock.lock()
        defer { lock.unlock() }

        do {
            try MacFileProtection.createProtectedDirectory(at: stagingDirectoryURL, fileManager: fileManager)
        } catch {
            throw VoiceMemoStagingError.invalidDirectory
        }

        let id = UUID()
        let displayFileName = VoiceMemoLevelNormalizer.makeDisplayFileName(at: now)
        let storedName = "\(id.uuidString.lowercased())-\(displayFileName)"
        let fileURL = stagingDirectoryURL.appendingPathComponent(storedName, isDirectory: false).standardizedFileURL
        guard isContainedLocked(fileURL) else {
            throw VoiceMemoStagingError.unsafePath
        }
        activeStagedURLs.insert(fileURL)
        return (id: id, fileURL: fileURL, fileName: displayFileName)
    }

    /// Validates a completed recording's backing file (exists, non-empty, within `maxBytes`).
    /// Deletes invalid/empty/oversized files immediately before throwing.
    public func finalizeRecording(
        id: UUID,
        fileURL: URL,
        fileName: String,
        durationSeconds: TimeInterval,
        now: Date = Date()
    ) throws -> StagedVoiceMemo {
        lock.lock()
        defer { lock.unlock() }

        let standardized = fileURL.standardizedFileURL
        guard isContainedLocked(standardized) else {
            throw VoiceMemoStagingError.unsafePath
        }
        guard fileManager.fileExists(atPath: standardized.path) else {
            activeStagedURLs.remove(standardized)
            throw VoiceMemoStagingError.fileMissing
        }
        let byteCount: Int
        do {
            let attrs = try fileManager.attributesOfItem(atPath: standardized.path)
            byteCount = (attrs[.size] as? NSNumber)?.intValue ?? 0
        } catch {
            removeFileLocked(standardized)
            throw VoiceMemoStagingError.fileMissing
        }

        guard byteCount > 0 else {
            removeFileLocked(standardized)
            throw VoiceMemoStagingError.emptyRecording
        }
        guard byteCount <= maxBytes else {
            removeFileLocked(standardized)
            throw VoiceMemoStagingError.exceedsSizeLimit(maxBytes: maxBytes)
        }

        #if os(iOS)
        try? fileManager.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: standardized.path
        )
        #elseif os(macOS)
        MacFileProtection.protectFile(at: standardized, fileManager: fileManager)
        #endif

        activeStagedURLs.insert(standardized)
        return StagedVoiceMemo(
            id: id,
            fileURL: standardized,
            fileName: fileName,
            durationSeconds: durationSeconds,
            byteCount: byteCount,
            mimeType: VoiceMemoLimits.mimeType,
            createdAt: now
        )
    }

    /// Reads the staged `.m4a` file into a `CaptureAttachmentPayload` for upload or queue staging.
    public func readAttachmentPayload(for memo: StagedVoiceMemo) throws -> CaptureAttachmentPayload {
        lock.lock()
        defer { lock.unlock() }

        let standardized = memo.fileURL.standardizedFileURL
        guard isContainedLocked(standardized) else {
            throw VoiceMemoStagingError.unsafePath
        }
        guard fileManager.fileExists(atPath: standardized.path) else {
            activeStagedURLs.remove(standardized)
            throw VoiceMemoStagingError.fileMissing
        }
        let data: Data
        do {
            data = try Data(contentsOf: standardized)
        } catch {
            throw VoiceMemoStagingError.fileMissing
        }
        guard !data.isEmpty else {
            removeFileLocked(standardized)
            throw VoiceMemoStagingError.emptyRecording
        }
        guard data.count <= maxBytes else {
            removeFileLocked(standardized)
            throw VoiceMemoStagingError.exceedsSizeLimit(maxBytes: maxBytes)
        }
        return CaptureAttachmentPayload(
            fileName: memo.fileName,
            mimeType: memo.mimeType,
            data: data
        )
    }

    /// Deletes a single staged recording immediately (after confirmed upload, enqueue, or cancel).
    public func cleanup(fileURL: URL) {
        lock.lock()
        defer { lock.unlock() }

        let standardized = fileURL.standardizedFileURL
        guard isContainedLocked(standardized) else { return }
        removeFileLocked(standardized)
    }

    public func cleanup(memo: StagedVoiceMemo) {
        cleanup(fileURL: memo.fileURL)
    }

    /// Deletes every active staged recording owned by this store instance.
    public func discardAllActive() {
        lock.lock()
        defer { lock.unlock() }

        let urls = activeStagedURLs
        activeStagedURLs.removeAll()
        for url in urls where isContainedLocked(url) {
            try? fileManager.removeItem(at: url)
        }
    }

    /// Sweeps stale orphaned `.m4a` staging files left behind by crashed sessions.
    @discardableResult
    public func pruneStaleFiles(
        now: Date = Date(),
        maxAgeSeconds: TimeInterval = VoiceMemoLimits.orphanAgeSeconds
    ) -> Int {
        lock.lock()
        defer { lock.unlock() }

        guard let entries = try? fileManager.contentsOfDirectory(
            at: stagingDirectoryURL,
            includingPropertiesForKeys: [.contentModificationDateKey]
        ) else {
            return 0
        }
        let grace = max(0, maxAgeSeconds)
        var removed = 0
        for entry in entries {
            let standardized = entry.standardizedFileURL
            if activeStagedURLs.contains(standardized) { continue }
            guard isContainedLocked(standardized) else { continue }
            if grace > 0 {
                guard let values = try? standardized.resourceValues(forKeys: [.contentModificationDateKey]),
                      let modified = values.contentModificationDate,
                      now.timeIntervalSince(modified) >= grace else {
                    continue
                }
            }
            if (try? fileManager.removeItem(at: standardized)) != nil {
                removed += 1
            }
        }
        return removed
    }

    private func removeFileLocked(_ url: URL) {
        activeStagedURLs.remove(url)
        try? fileManager.removeItem(at: url)
    }

    private func isContainedLocked(_ url: URL) -> Bool {
        let dirPath = stagingDirectoryURL.resolvingSymlinksInPath().standardizedFileURL.path
        let candidateParent = url.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL.path
        guard candidateParent == dirPath else { return false }
        let name = url.lastPathComponent
        return !name.isEmpty && name != "." && name != ".." && !name.contains("/") && !name.contains("\\")
    }
}
