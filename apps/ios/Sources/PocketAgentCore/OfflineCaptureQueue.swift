import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

/// Staged file entry belonging to a queued offline capture inside `capture-queue/attachments/`.
/// Deleted immediately once the capture succeeds or is discarded.
public struct QueuedCaptureAttachment: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: UUID
    public let originalFileName: String
    public let storedFileName: String
    public let mimeType: String
    public let byteCount: Int
    /// Server-minted `att_...` ID once uploaded via `POST /api/attachments`, reused across
    /// retries so an interrupted capture does not re-upload the same file.
    public var uploadedAttachmentID: String?

    public init(
        id: UUID = UUID(),
        originalFileName: String,
        storedFileName: String,
        mimeType: String,
        byteCount: Int,
        uploadedAttachmentID: String? = nil
    ) {
        self.id = id
        self.originalFileName = FilenameSanitizer.sanitize(originalFileName, fallback: "attachment")
        self.storedFileName = storedFileName
        self.mimeType = mimeType
        self.byteCount = max(0, byteCount)
        self.uploadedAttachmentID = uploadedAttachmentID
    }
}

/// Binary attachment payload supplied when enqueueing or sending a capture.
public struct CaptureAttachmentPayload: Equatable, Sendable {
    public let fileName: String
    public let mimeType: String
    public let data: Data
    public let uploadedAttachmentID: String?

    public init(
        fileName: String,
        mimeType: String,
        data: Data,
        uploadedAttachmentID: String? = nil
    ) {
        self.fileName = FilenameSanitizer.sanitize(fileName, fallback: "attachment")
        self.mimeType = mimeType.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "application/octet-stream"
            : mimeType
        self.data = data
        self.uploadedAttachmentID = uploadedAttachmentID
    }
}

public enum QueuedCaptureStatus: String, Codable, Equatable, Hashable, Sendable {
    case pending
    case uploading
    case failedRetryable = "failed_retryable"
    case failedPermanent = "failed_permanent"
}

/// Partial delivery progress recorded during a send attempt so retries stay idempotent
/// (reusing already-uploaded attachment IDs and already-created Pocket Agent chat IDs).
public struct CaptureDeliveryProgress: Equatable, Sendable {
    public var uploadedAttachmentIDs: [Int: String]
    public var resolvedPlannerChatID: String?
    /// Set when the server rejects previously staged attachment IDs as expired/missing so
    /// the next retry re-uploads from the retained local attachment files.
    public var clearStagedAttachmentIDs: Bool

    public init(
        uploadedAttachmentIDs: [Int: String] = [:],
        resolvedPlannerChatID: String? = nil,
        clearStagedAttachmentIDs: Bool = false
    ) {
        self.uploadedAttachmentIDs = uploadedAttachmentIDs
        self.resolvedPlannerChatID = resolvedPlannerChatID
        self.clearStagedAttachmentIDs = clearStagedAttachmentIDs
    }

    public var isEmpty: Bool {
        uploadedAttachmentIDs.isEmpty && resolvedPlannerChatID == nil && !clearStagedAttachmentIDs
    }
}

/// Input draft used to create a `QueuedCaptureItem`.
public struct CaptureDraft: Equatable, Sendable {
    public let id: UUID
    public let captureID: String
    public let profileID: UUID
    public let hostID: String?
    public let vaultID: String?
    public let plannerChatID: String?
    public let destination: CaptureDestination
    public let urlString: String?
    public let text: String
    public let title: String?
    public let attachments: [CaptureAttachmentPayload]
    public let originSerialized: String?
    public let serverLabel: String?

    public init(
        id: UUID = UUID(),
        captureID: String? = nil,
        profileID: UUID,
        hostID: String? = nil,
        vaultID: String? = nil,
        plannerChatID: String? = nil,
        destination: CaptureDestination,
        urlString: String? = nil,
        text: String = "",
        title: String? = nil,
        attachments: [CaptureAttachmentPayload] = [],
        originSerialized: String? = nil,
        serverLabel: String? = nil
    ) {
        self.id = id
        let trimmedCaptureID = captureID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.captureID = trimmedCaptureID.isEmpty ? "ios-\(id.uuidString.lowercased())" : trimmedCaptureID
        self.profileID = profileID
        self.hostID = hostID?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true ? nil : hostID
        self.vaultID = vaultID?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true ? nil : vaultID
        self.plannerChatID = plannerChatID?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true ? nil : plannerChatID
        self.destination = destination
        self.urlString = urlString.flatMap(SharePayloadExtractor.sanitizeHTTPURL)
        self.text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.title = SharePayloadExtractor.normalizeTitle(title)
        self.attachments = attachments
        self.originSerialized = originSerialized?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanServerLabel = serverLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.serverLabel = cleanServerLabel?.isEmpty == true ? nil : cleanServerLabel
    }
}

/// Persistent offline capture entry stored inside the shared App Group container.
public struct QueuedCaptureItem: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: UUID
    /// Stable client idempotency key forwarded to `POST /api/notes/vaults/:id/capture`.
    /// Persisted explicitly so retries after a dropped response reuse the exact same key.
    public let captureID: String
    public let dedupKey: String
    public let profileID: UUID
    public let hostID: String?
    public let vaultID: String?
    public var plannerChatID: String?
    public let destination: CaptureDestination
    public let urlString: String?
    public let text: String
    public let title: String?
    public var attachments: [QueuedCaptureAttachment]
    public let createdAt: Date
    public var updatedAt: Date
    /// Server-side / transient failure count (counts toward `maxAttempts`).
    /// Offline / connectivity failures do NOT increment this counter.
    public var attemptCount: Int
    /// Consecutive connectivity-failure count used purely for exponential backoff while offline.
    public var connectivityFailureCount: Int
    public let maxAttempts: Int
    public var nextRetryAt: Date?
    public var lastError: String?
    public var status: QueuedCaptureStatus
    /// Serialized origin (`scheme://host[:port]`) the capture was authored for,
    /// ensuring an origin edit on `profileID` can never send this capture to a different origin.
    public var originSerialized: String?
    /// Non-secret server display label captured when enqueued or detached.
    public var serverLabel: String?
    /// Non-nil when the originating server was removed or changed to a different origin.
    /// Detached items are NEVER silently deleted and NEVER flushed to a different origin;
    /// they remain visible for explicit user Discard.
    public var detachedFromServerReason: String?

    public init(
        id: UUID = UUID(),
        captureID: String? = nil,
        dedupKey: String,
        profileID: UUID,
        hostID: String? = nil,
        vaultID: String? = nil,
        plannerChatID: String? = nil,
        destination: CaptureDestination,
        urlString: String? = nil,
        text: String = "",
        title: String? = nil,
        attachments: [QueuedCaptureAttachment] = [],
        createdAt: Date = Date(),
        updatedAt: Date? = nil,
        attemptCount: Int = 0,
        connectivityFailureCount: Int = 0,
        maxAttempts: Int = CaptureRetryPolicy.default.maxAttempts,
        nextRetryAt: Date? = nil,
        lastError: String? = nil,
        status: QueuedCaptureStatus = .pending,
        originSerialized: String? = nil,
        serverLabel: String? = nil,
        detachedFromServerReason: String? = nil
    ) {
        self.id = id
        let trimmedCaptureID = captureID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.captureID = trimmedCaptureID.isEmpty ? "ios-\(id.uuidString.lowercased())" : trimmedCaptureID
        self.dedupKey = dedupKey
        self.profileID = profileID
        self.hostID = hostID
        self.vaultID = vaultID
        self.plannerChatID = plannerChatID
        self.destination = destination
        self.urlString = urlString
        self.text = text
        self.title = title
        self.attachments = attachments
        self.createdAt = createdAt
        self.updatedAt = updatedAt ?? createdAt
        self.attemptCount = max(0, attemptCount)
        self.connectivityFailureCount = max(0, connectivityFailureCount)
        self.maxAttempts = max(1, maxAttempts)
        self.nextRetryAt = nextRetryAt
        self.lastError = lastError
        self.status = status
        self.originSerialized = originSerialized?.lowercased()
        self.serverLabel = serverLabel
        self.detachedFromServerReason = detachedFromServerReason
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case captureID
        case dedupKey
        case profileID
        case hostID
        case vaultID
        case plannerChatID
        case destination
        case urlString
        case text
        case title
        case attachments
        case createdAt
        case updatedAt
        case attemptCount
        case connectivityFailureCount
        case maxAttempts
        case nextRetryAt
        case lastError
        case status
        case originSerialized
        case serverLabel
        case detachedFromServerReason
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let id = try c.decode(UUID.self, forKey: .id)
        self.id = id
        self.captureID = try c.decodeIfPresent(String.self, forKey: .captureID) ?? "ios-\(id.uuidString.lowercased())"
        self.dedupKey = try c.decode(String.self, forKey: .dedupKey)
        self.profileID = try c.decode(UUID.self, forKey: .profileID)
        self.hostID = try c.decodeIfPresent(String.self, forKey: .hostID)
        self.vaultID = try c.decodeIfPresent(String.self, forKey: .vaultID)
        self.plannerChatID = try c.decodeIfPresent(String.self, forKey: .plannerChatID)
        self.destination = try c.decode(CaptureDestination.self, forKey: .destination)
        self.urlString = try c.decodeIfPresent(String.self, forKey: .urlString)
        self.text = try c.decode(String.self, forKey: .text)
        self.title = try c.decodeIfPresent(String.self, forKey: .title)
        self.attachments = try c.decode([QueuedCaptureAttachment].self, forKey: .attachments)
        self.createdAt = try c.decode(Date.self, forKey: .createdAt)
        self.updatedAt = try c.decode(Date.self, forKey: .updatedAt)
        self.attemptCount = try c.decode(Int.self, forKey: .attemptCount)
        self.connectivityFailureCount = try c.decodeIfPresent(Int.self, forKey: .connectivityFailureCount) ?? 0
        self.maxAttempts = try c.decode(Int.self, forKey: .maxAttempts)
        self.nextRetryAt = try c.decodeIfPresent(Date.self, forKey: .nextRetryAt)
        self.lastError = try c.decodeIfPresent(String.self, forKey: .lastError)
        self.status = try c.decode(QueuedCaptureStatus.self, forKey: .status)
        self.originSerialized = try c.decodeIfPresent(String.self, forKey: .originSerialized)?.lowercased()
        self.serverLabel = try c.decodeIfPresent(String.self, forKey: .serverLabel)
        self.detachedFromServerReason = try c.decodeIfPresent(String.self, forKey: .detachedFromServerReason)
    }

    public var isDetachedFromServer: Bool {
        detachedFromServerReason != nil
    }

    public var totalAttachmentBytes: Int {
        attachments.reduce(0) { $0 + $1.byteCount }
    }

    public func isDue(at now: Date) -> Bool {
        guard !isDetachedFromServer else { return false }
        switch status {
        case .pending, .failedRetryable:
            guard let nextRetryAt else { return true }
            return nextRetryAt <= now
        case .uploading, .failedPermanent:
            return false
        }
    }
}

/// Deterministic exponential backoff and retry cap for offline captures.
public struct CaptureRetryPolicy: Equatable, Sendable {
    public static let `default` = CaptureRetryPolicy()

    public let maxAttempts: Int
    public let baseDelaySeconds: TimeInterval
    public let maxDelaySeconds: TimeInterval
    public let dedupWindowSeconds: TimeInterval
    public let orphanGracePeriodSeconds: TimeInterval

    public init(
        maxAttempts: Int = 5,
        baseDelaySeconds: TimeInterval = 15,
        maxDelaySeconds: TimeInterval = 3600,
        dedupWindowSeconds: TimeInterval = 600,
        orphanGracePeriodSeconds: TimeInterval = 300
    ) {
        self.maxAttempts = max(1, maxAttempts)
        self.baseDelaySeconds = max(1, baseDelaySeconds)
        self.maxDelaySeconds = max(baseDelaySeconds, maxDelaySeconds)
        self.dedupWindowSeconds = max(0, dedupWindowSeconds)
        self.orphanGracePeriodSeconds = max(0, orphanGracePeriodSeconds)
    }

    /// Delay before the next retry after `attemptCount` failures (1-based).
    public func delay(afterAttempt attemptCount: Int) -> TimeInterval {
        let exponent = max(0, min(attemptCount - 1, 20))
        let raw = baseDelaySeconds * pow(2.0, Double(exponent))
        return min(maxDelaySeconds, raw)
    }
}

/// Error surfaced when `queue.json` cannot be read or decoded (never silently treated as empty).
public enum CaptureQueueIndexError: Error, Equatable, LocalizedError, Sendable {
    case corruptIndex(quarantinedFileName: String?)
    case unreadable(String)

    public var errorDescription: String? {
        switch self {
        case .corruptIndex(let name):
            if let name {
                return "Offline capture queue was corrupted and moved to \(name)."
            }
            return "Offline capture queue could not be decoded."
        case .unreadable(let msg):
            return "Could not read offline capture queue: \(msg)"
        }
    }
}

/// Queue capacity and per-item rejection reasons.
public enum CaptureQueueRejectionReason: Error, Equatable, LocalizedError, Sendable {
    case emptyContent
    case missingURLForClip
    case missingVaultForNotes
    case attachmentsUnsupportedByDestination(CaptureDestination)
    case queueFull(maxItems: Int)
    case storageQuotaExceeded(maxBytes: Int)
    case attachmentTooLarge(fileName: String, maxBytes: Int)
    case tooManyAttachments(maxCount: Int)
    case corruptIndex(quarantinedFileName: String?)
    case persistenceFailed(String)

    public var errorDescription: String? {
        switch self {
        case .emptyContent:
            return "Nothing to save."
        case .missingURLForClip:
            return "Notes Clip requires a valid http:// or https:// URL."
        case .missingVaultForNotes:
            return "Select a Notes vault before saving."
        case .attachmentsUnsupportedByDestination(let destination):
            return "\(destination.displayName) can't include attachments — remove them or pick Daily Note, Inbox, or Pocket Agent."
        case .queueFull(let maxItems):
            return "Offline capture queue is full (\(maxItems) items). Open PocketAgent to sync."
        case .storageQuotaExceeded:
            return "Offline capture storage limit reached. Open PocketAgent to sync pending items."
        case .attachmentTooLarge(let name, let maxBytes):
            return "\"\(name)\" exceeds the \(max(1, maxBytes / (1024 * 1024))) MB limit."
        case .tooManyAttachments(let maxCount):
            return "At most \(maxCount) attachments can be queued per capture."
        case .corruptIndex:
            return "The offline queue index was corrupted and quarantined. Please try saving again."
        case .persistenceFailed(let msg):
            return "Could not save offline capture: \(msg)"
        }
    }
}

public enum EnqueueCaptureResult: Equatable, Sendable {
    case enqueued(QueuedCaptureItem)
    case deduplicated(QueuedCaptureItem)
    case rejected(CaptureQueueRejectionReason)
}

/// Outcome of attempting to deliver one capture item to the server/Hub.
public enum CaptureDeliveryResult: Equatable, Sendable {
    case succeeded
    case deduplicated
    /// Network/connectivity failure (offline, timeout, cannot connect, DNS failure).
    /// Applies backoff and preserves progress, but does NOT count toward `maxAttempts`.
    case connectivityFailure(String, progress: CaptureDeliveryProgress = .init())
    /// Server-side / transient failure (e.g. HTTP 408/409/429/5xx). Counts toward `maxAttempts`.
    case retryable(String, progress: CaptureDeliveryProgress = .init())
    case needsAuth(progress: CaptureDeliveryProgress = .init())
    case permanentFailure(String)
}

public struct CaptureFlushReport: Equatable, Sendable {
    public let attempted: Int
    public let succeeded: Int
    public let deduplicated: Int
    public let retryScheduled: Int
    public let permanentFailed: Int
    public let pausedForAuth: Bool
    public let pausedForOffline: Bool
    public let remainingPending: Int

    public init(
        attempted: Int = 0,
        succeeded: Int = 0,
        deduplicated: Int = 0,
        retryScheduled: Int = 0,
        permanentFailed: Int = 0,
        pausedForAuth: Bool = false,
        pausedForOffline: Bool = false,
        remainingPending: Int = 0
    ) {
        self.attempted = attempted
        self.succeeded = succeeded
        self.deduplicated = deduplicated
        self.retryScheduled = retryScheduled
        self.permanentFailed = permanentFailed
        self.pausedForAuth = pausedForAuth
        self.pausedForOffline = pausedForOffline
        self.remainingPending = remainingPending
    }
}

/// Computes deterministic, compact deduplication keys without storing raw text
/// (dual 64-bit FNV-1a across canonical fields + attachment fingerprints).
public enum CaptureQueueDedup {
    public static func key(for draft: CaptureDraft) -> String {
        var components: [String] = [
            "v1",
            draft.profileID.uuidString.lowercased(),
            draft.hostID ?? "",
            draft.vaultID ?? "",
            draft.plannerChatID ?? "",
            draft.destination.rawValue,
        ]
        if draft.destination == .notesClip {
            components.append(canonicalClipURL(draft.urlString ?? ""))
            components.append(draft.text)
        } else {
            components.append(draft.urlString ?? "")
            components.append(draft.title ?? "")
            components.append(draft.text)
        }
        for att in draft.attachments {
            let contentHash = fnv1a128Hex(att.data)
            components.append("\(att.fileName)|\(att.mimeType)|\(att.data.count)|\(contentHash)")
        }
        let joined = components.joined(separator: "\u{001f}")
        return fnv1a128Hex(Data(joined.utf8))
    }

    static func canonicalClipURL(_ raw: String) -> String {
        guard var comps = URLComponents(string: raw) else { return raw }
        comps.scheme = comps.scheme?.lowercased()
        comps.host = comps.host?.lowercased()
        comps.fragment = nil
        if let port = comps.port, let scheme = comps.scheme,
           port == ServerURLNormalizer.defaultPort(for: scheme) {
            comps.port = nil
        }
        while comps.percentEncodedPath.count > 1 && comps.percentEncodedPath.hasSuffix("/") {
            comps.percentEncodedPath.removeLast()
        }
        if comps.percentEncodedPath == "/" {
            comps.percentEncodedPath = ""
        }
        return comps.string ?? raw
    }

    static func fnv1a128Hex(_ data: Data) -> String {
        let primeA: UInt64 = 1099511628211
        let primeB: UInt64 = 0x100000001b3 ^ 0x9e3779b97f4a7c15 | 1
        var hashA: UInt64 = 14695981039346656037
        var hashB: UInt64 = 0xcbf29ce484222325 ^ 0x517cc1b727220a95
        for (idx, byte) in data.enumerated() {
            hashA ^= UInt64(byte)
            hashA = hashA &* primeA
            hashB ^= UInt64(byte) ^ UInt64(idx & 0xff)
            hashB = hashB &* primeB
        }
        return String(format: "%016llx%016llx", hashA, hashB)
    }
}

/// Scoped counts of queued offline captures split between the active server
/// profile (which Retry Now / Discard operate on), other saved servers, and
/// detached captures bound to a removed or URL-changed server.
public struct ScopedCaptureQueueCounts: Equatable, Hashable, Sendable {
    public static let zero = ScopedCaptureQueueCounts(
        activePending: 0,
        activeFailed: 0,
        otherServersTotal: 0,
        detachedCount: 0
    )

    public let activePending: Int
    public let activeFailed: Int
    public let otherServersTotal: Int
    public let detachedCount: Int

    public init(
        activePending: Int = 0,
        activeFailed: Int = 0,
        otherServersTotal: Int = 0,
        detachedCount: Int = 0
    ) {
        self.activePending = max(0, activePending)
        self.activeFailed = max(0, activeFailed)
        self.otherServersTotal = max(0, otherServersTotal)
        self.detachedCount = max(0, detachedCount)
    }

    /// Total queued + failed items belonging to the active server profile.
    public var activeTotal: Int {
        activePending + activeFailed
    }

    public var allServersTotal: Int {
        activeTotal + otherServersTotal + detachedCount
    }

    public static func compute(
        from items: [QueuedCaptureItem],
        activeProfileID: UUID?
    ) -> ScopedCaptureQueueCounts {
        var activePending = 0
        var activeFailed = 0
        var otherServersTotal = 0
        var detachedCount = 0
        for item in items {
            if item.isDetachedFromServer {
                detachedCount += 1
                continue
            }
            guard let activeProfileID else {
                otherServersTotal += 1
                continue
            }
            if item.profileID == activeProfileID {
                if item.status == .failedPermanent {
                    activeFailed += 1
                } else {
                    activePending += 1
                }
            } else {
                otherServersTotal += 1
            }
        }
        return ScopedCaptureQueueCounts(
            activePending: activePending,
            activeFailed: activeFailed,
            otherServersTotal: otherServersTotal,
            detachedCount: detachedCount
        )
    }
}

private struct QueuedCaptureIndex: Codable {
    var version: Int = 1
    var items: [QueuedCaptureItem]
}

/// Cross-process-safe persistent offline capture queue backed by `queue.json` and
/// isolated attachment files inside `AppGroupPaths.captureQueueDirectoryURL`.
///
/// Concurrency & safety invariants:
/// - Serializes both intra-process threads (`NSLock`) and cross-process access across the
///   main app and Share Extension (`flock(LOCK_EX)` on a dedicated file descriptor for
///   `capture-queue/queue.lock`).
/// - Re-reads `queue.json` under the lock on every mutation and writes atomically.
/// - Treats a corrupt or unreadable `queue.json` as an explicit error, moving corrupt files
///   to `queue.corrupt-<epochMs>-<id>.json` instead of silently discarding data or pruning attachments.
/// - Prunes unreferenced attachment files only under the lock and only after the grace period.
public final class OfflineCaptureQueueStore: @unchecked Sendable {
    public let paths: AppGroupPaths
    public let policy: CaptureRetryPolicy
    public let maxQueuedItems: Int
    public let maxTotalAttachmentBytes: Int

    private let processLock = NSLock()
    private let fileManager = FileManager.default
    private var lastErrorMessage: String?

    public init(
        paths: AppGroupPaths,
        policy: CaptureRetryPolicy = .default,
        maxQueuedItems: Int = 100,
        maxTotalAttachmentBytes: Int = 100 * 1024 * 1024
    ) {
        self.paths = paths
        self.policy = policy
        self.maxQueuedItems = max(1, maxQueuedItems)
        self.maxTotalAttachmentBytes = max(1024, maxTotalAttachmentBytes)
    }

    public var lastIndexError: String? {
        processLock.lock()
        defer { processLock.unlock() }
        return lastErrorMessage
    }

    /// Reads all queued items sorted FIFO by `createdAt`, throwing `CaptureQueueIndexError`
    /// (and quarantining a corrupt index file) instead of silently returning `[]`.
    public func loadAllItems() throws -> [QueuedCaptureItem] {
        try withLockedQueue {
            let index = try loadIndexLocked()
            return index.items.sorted { $0.createdAt < $1.createdAt }
        }
    }

    public func allItems() -> [QueuedCaptureItem] {
        (try? loadAllItems()) ?? []
    }

    public func items(forProfileID profileID: UUID) -> [QueuedCaptureItem] {
        allItems().filter { $0.profileID == profileID && !$0.isDetachedFromServer }
    }

    public func detachedItems() -> [QueuedCaptureItem] {
        allItems().filter(\.isDetachedFromServer)
    }

    public func pendingCount(forProfileID profileID: UUID? = nil) -> Int {
        allItems().filter { item in
            guard !item.isDetachedFromServer else { return false }
            if let profileID, item.profileID != profileID { return false }
            return item.status != .failedPermanent
        }.count
    }

    /// Splits queued capture counts between `activeProfileID` and all other saved servers
    /// so UI counts and active-server Retry/Discard actions always cover the exact same scope.
    public func scopedCounts(forActiveProfileID activeProfileID: UUID?) -> ScopedCaptureQueueCounts {
        ScopedCaptureQueueCounts.compute(from: allItems(), activeProfileID: activeProfileID)
    }

    public func dueItems(forProfileID profileID: UUID? = nil, at now: Date = Date()) -> [QueuedCaptureItem] {
        allItems().filter { item in
            if let profileID, item.profileID != profileID { return false }
            return item.isDue(at: now)
        }
    }

    public func attachmentURL(for attachment: QueuedCaptureAttachment) -> URL {
        paths.captureAttachmentsDirectoryURL.appendingPathComponent(attachment.storedFileName, isDirectory: false)
    }

    public func quarantinedIndexFiles() -> [URL] {
        (try? withLockedQueue {
            let entries = (try? fileManager.contentsOfDirectory(
                at: paths.captureQueueDirectoryURL,
                includingPropertiesForKeys: nil
            )) ?? []
            return entries
                .filter { $0.lastPathComponent.hasPrefix("queue.corrupt-") && $0.pathExtension == "json" }
                .sorted { $0.lastPathComponent < $1.lastPathComponent }
        }) ?? []
    }

    @discardableResult
    public func enqueue(_ draft: CaptureDraft, now: Date = Date()) -> EnqueueCaptureResult {
        if let validationError = validate(draft) {
            return .rejected(validationError)
        }

        do {
            return try withLockedQueue {
                var index: QueuedCaptureIndex
                do {
                    index = try loadIndexLocked()
                } catch CaptureQueueIndexError.corruptIndex(let quarantined) {
                    return .rejected(.corruptIndex(quarantinedFileName: quarantined))
                } catch {
                    return .rejected(.persistenceFailed(error.localizedDescription))
                }

                let dedupKey = CaptureQueueDedup.key(for: draft)

                // Deduplicate against any active or retryable non-detached item (or permanent within window).
                if let existing = index.items.first(where: { item in
                    guard !item.isDetachedFromServer else { return false }
                    guard item.dedupKey == dedupKey || item.captureID == draft.captureID else { return false }
                    if item.status == .pending || item.status == .uploading || item.status == .failedRetryable {
                        return true
                    }
                    return now.timeIntervalSince(item.updatedAt) <= policy.dedupWindowSeconds
                }) {
                    return .deduplicated(existing)
                }

                guard index.items.count < maxQueuedItems else {
                    return .rejected(.queueFull(maxItems: maxQueuedItems))
                }

                let incomingBytes = draft.attachments.reduce(0) { $0 + $1.data.count }
                let existingBytes = index.items.reduce(0) { $0 + $1.totalAttachmentBytes }
                guard existingBytes + incomingBytes <= maxTotalAttachmentBytes else {
                    return .rejected(.storageQuotaExceeded(maxBytes: maxTotalAttachmentBytes))
                }

                do {
                    try paths.ensureDirectoriesExist(fileManager: fileManager)
                } catch {
                    return .rejected(.persistenceFailed(error.localizedDescription))
                }

                var storedAttachments: [QueuedCaptureAttachment] = []
                var writtenURLs: [URL] = []
                do {
                    for att in draft.attachments {
                        let attID = UUID()
                        let safeName = FilenameSanitizer.sanitize(att.fileName, fallback: "attachment")
                        let storedName = "\(attID.uuidString.lowercased())-\(safeName)"
                        let destURL = paths.captureAttachmentsDirectoryURL.appendingPathComponent(storedName, isDirectory: false)
                        try SharedContainerFileIO.writeAtomically(att.data, to: destURL, fileManager: fileManager)
                        writtenURLs.append(destURL)
                        storedAttachments.append(
                            QueuedCaptureAttachment(
                                id: attID,
                                originalFileName: safeName,
                                storedFileName: storedName,
                                mimeType: att.mimeType,
                                byteCount: att.data.count,
                                uploadedAttachmentID: att.uploadedAttachmentID
                            )
                        )
                    }

                    let item = QueuedCaptureItem(
                        id: draft.id,
                        captureID: draft.captureID,
                        dedupKey: dedupKey,
                        profileID: draft.profileID,
                        hostID: draft.hostID,
                        vaultID: draft.vaultID,
                        plannerChatID: draft.plannerChatID,
                        destination: draft.destination,
                        urlString: draft.urlString,
                        text: draft.text,
                        title: draft.title,
                        attachments: storedAttachments,
                        createdAt: now,
                        updatedAt: now,
                        attemptCount: 0,
                        connectivityFailureCount: 0,
                        maxAttempts: policy.maxAttempts,
                        nextRetryAt: nil,
                        lastError: nil,
                        status: .pending,
                        originSerialized: draft.originSerialized,
                        serverLabel: draft.serverLabel,
                        detachedFromServerReason: nil
                    )
                    index.items.append(item)
                    try saveIndexLocked(index)
                    return .enqueued(item)
                } catch {
                    for url in writtenURLs {
                        try? fileManager.removeItem(at: url)
                    }
                    return .rejected(.persistenceFailed(error.localizedDescription))
                }
            }
        } catch {
            return .rejected(.persistenceFailed(error.localizedDescription))
        }
    }

    /// Atomically transitions `id` to `.uploading` under the cross-process lock only if it is
    /// still due, returning `nil` if another process already claimed or removed it.
    @discardableResult
    public func markUploading(id: UUID, now: Date = Date()) -> QueuedCaptureItem? {
        try? withLockedQueue {
            var index = try loadIndexLocked()
            guard let pos = index.items.firstIndex(where: { $0.id == id }),
                  index.items[pos].isDue(at: now) else {
                return nil
            }
            index.items[pos].status = .uploading
            index.items[pos].updatedAt = now
            try saveIndexLocked(index)
            return index.items[pos]
        }
    }

    /// Removes the item and deletes all staged attachment files from disk.
    public func markSucceeded(id: UUID) {
        remove(id: id)
    }

    /// Records a connectivity/offline failure with exponential backoff WITHOUT incrementing
    /// `attemptCount` or ever marking the item `.failedPermanent`.
    @discardableResult
    public func markConnectivityFailure(
        id: UUID,
        error: String,
        progress: CaptureDeliveryProgress = .init(),
        now: Date = Date()
    ) -> QueuedCaptureItem? {
        updateItem(id: id) { item in
            Self.applyProgress(progress, to: &item)
            item.connectivityFailureCount += 1
            item.updatedAt = now
            item.lastError = String(error.prefix(300))
            item.status = .failedRetryable
            item.nextRetryAt = now.addingTimeInterval(policy.delay(afterAttempt: item.connectivityFailureCount))
        }
    }

    @discardableResult
    public func markFailed(
        id: UUID,
        error: String,
        retryable: Bool,
        countsTowardRetryCap: Bool = true,
        progress: CaptureDeliveryProgress = .init(),
        now: Date = Date()
    ) -> QueuedCaptureItem? {
        if retryable && !countsTowardRetryCap {
            return markConnectivityFailure(id: id, error: error, progress: progress, now: now)
        }
        return updateItem(id: id) { item in
            Self.applyProgress(progress, to: &item)
            item.attemptCount += 1
            item.connectivityFailureCount = 0
            item.updatedAt = now
            item.lastError = String(error.prefix(300))
            if retryable && item.attemptCount < item.maxAttempts {
                item.status = .failedRetryable
                item.nextRetryAt = now.addingTimeInterval(policy.delay(afterAttempt: item.attemptCount))
            } else {
                item.status = .failedPermanent
                item.nextRetryAt = nil
            }
        }
    }

    /// Keeps the item pending without burning an attempt when the server asks for sign-in (401/403).
    @discardableResult
    public func markNeedsAuth(
        id: UUID,
        progress: CaptureDeliveryProgress = .init(),
        now: Date = Date()
    ) -> QueuedCaptureItem? {
        updateItem(id: id) { item in
            Self.applyProgress(progress, to: &item)
            item.status = .pending
            item.updatedAt = now
            item.nextRetryAt = nil
            item.lastError = "Sign in to PocketAgent to sync queued captures."
        }
    }

    @discardableResult
    public func resetForImmediateRetry(id: UUID, now: Date = Date()) -> QueuedCaptureItem? {
        updateItem(id: id) { item in
            guard !item.isDetachedFromServer else { return }
            item.status = .pending
            item.attemptCount = 0
            item.connectivityFailureCount = 0
            item.nextRetryAt = nil
            item.lastError = nil
            item.updatedAt = now
        }
    }

    /// Detaches queued captures bound to `profileID` when that server's origin changes
    /// or the server is deleted. Preserves all unsent text and staged attachment files
    /// (never silently deleting user data) while guaranteeing they can never flush to a
    /// different origin and remain visible for explicit user Discard.
    @discardableResult
    public func detachItemsFromServer(
        forProfileID profileID: UUID,
        previousProfileName: String,
        previousOrigin: Origin?,
        reason: String,
        now: Date = Date()
    ) -> Int {
        (try? withLockedQueue {
            var index = try loadIndexLocked()
            var detachedCount = 0
            for i in index.items.indices where index.items[i].profileID == profileID && !index.items[i].isDetachedFromServer {
                if index.items[i].originSerialized == nil {
                    index.items[i].originSerialized = previousOrigin?.serialized.lowercased()
                }
                if index.items[i].serverLabel == nil {
                    index.items[i].serverLabel = previousProfileName
                }
                index.items[i].detachedFromServerReason = reason
                index.items[i].lastError = reason
                index.items[i].nextRetryAt = nil
                index.items[i].status = .pending
                index.items[i].updatedAt = now
                detachedCount += 1
            }
            if detachedCount > 0 {
                try saveIndexLocked(index)
            }
            return detachedCount
        }) ?? 0
    }

    /// Explicitly discards all detached captures belonging to removed or URL-changed servers.
    public func discardDetachedItems() {
        _ = try? withLockedQueue {
            var index = try loadIndexLocked()
            var kept: [QueuedCaptureItem] = []
            var changed = false
            for item in index.items {
                if item.isDetachedFromServer {
                    deleteAttachmentFilesLocked(for: item)
                    changed = true
                } else {
                    kept.append(item)
                }
            }
            if changed {
                index.items = kept
                try saveIndexLocked(index)
            }
        }
    }

    /// Moves any items left in `.uploading` (e.g., if an extension or app crashed mid-flight) back to `.pending`.
    @discardableResult
    public func recoverInterruptedUploads(now: Date = Date(), staleAfterSeconds: TimeInterval = 0) -> Int {
        (try? withLockedQueue {
            var index = try loadIndexLocked()
            var recovered = 0
            for i in index.items.indices where index.items[i].status == .uploading {
                if staleAfterSeconds > 0 && now.timeIntervalSince(index.items[i].updatedAt) < staleAfterSeconds {
                    continue
                }
                index.items[i].status = .pending
                index.items[i].updatedAt = now
                recovered += 1
            }
            if recovered > 0 {
                try saveIndexLocked(index)
            }
            return recovered
        }) ?? 0
    }

    public func remove(id: UUID) {
        _ = try? withLockedQueue {
            var index = try loadIndexLocked()
            guard let pos = index.items.firstIndex(where: { $0.id == id }) else { return }
            let removed = index.items.remove(at: pos)
            deleteAttachmentFilesLocked(for: removed)
            try saveIndexLocked(index)
        }
    }

    /// Removes queued captures for `profileID`.
    ///
    /// By default (`includeDetached == false`), skips detached items belonging to a
    /// previous origin so active-server bulk clears (such as Diagnostics "Discard Active
    /// Captures") never delete preserved previous-server items or their attachment files;
    /// detached items are removed only via explicit `discardDetachedItems()`.
    public func removeAll(forProfileID profileID: UUID, includeDetached: Bool = false) {
        _ = try? withLockedQueue {
            var index = try loadIndexLocked()
            var kept: [QueuedCaptureItem] = []
            var changed = false
            for item in index.items {
                if item.profileID == profileID && (includeDetached || !item.isDetachedFromServer) {
                    deleteAttachmentFilesLocked(for: item)
                    changed = true
                } else {
                    kept.append(item)
                }
            }
            if changed {
                index.items = kept
                try saveIndexLocked(index)
            }
        }
    }

    /// Deletes unreferenced files inside `capture-queue/attachments/` strictly under the
    /// cross-process lock, skipping any file newer than `gracePeriodSeconds` (so a sibling
    /// process finishing an enqueue is never raced) and aborting if `queue.json` is corrupt.
    @discardableResult
    public func pruneOrphanedAttachmentFiles(
        now: Date = Date(),
        gracePeriodSeconds: TimeInterval? = nil
    ) -> Int {
        let grace = max(0, gracePeriodSeconds ?? policy.orphanGracePeriodSeconds)
        return (try? withLockedQueue {
            let index = try loadIndexLocked()
            let referenced = Set(index.items.flatMap { $0.attachments.map(\.storedFileName) })
            guard let entries = try? fileManager.contentsOfDirectory(
                at: paths.captureAttachmentsDirectoryURL,
                includingPropertiesForKeys: [.contentModificationDateKey]
            ) else {
                return 0
            }
            var removed = 0
            for fileURL in entries where !referenced.contains(fileURL.lastPathComponent) {
                if grace > 0 {
                    guard let values = try? fileURL.resourceValues(forKeys: [.contentModificationDateKey]),
                          let modified = values.contentModificationDate,
                          now.timeIntervalSince(modified) >= grace else {
                        continue
                    }
                }
                if (try? fileManager.removeItem(at: fileURL)) != nil {
                    removed += 1
                }
            }
            return removed
        }) ?? 0
    }

    private static func applyProgress(_ progress: CaptureDeliveryProgress, to item: inout QueuedCaptureItem) {
        if let chatID = progress.resolvedPlannerChatID, !chatID.isEmpty {
            item.plannerChatID = chatID
        }
        if progress.clearStagedAttachmentIDs {
            for i in item.attachments.indices {
                item.attachments[i].uploadedAttachmentID = nil
            }
        } else {
            for (index, attID) in progress.uploadedAttachmentIDs where item.attachments.indices.contains(index) {
                item.attachments[index].uploadedAttachmentID = attID
            }
        }
    }

    private func validate(_ draft: CaptureDraft) -> CaptureQueueRejectionReason? {
        if !CaptureDestinationPolicy.supportsAttachments(draft.destination) && !draft.attachments.isEmpty {
            return .attachmentsUnsupportedByDestination(draft.destination)
        }
        if draft.attachments.count > SharePayloadExtractor.maxAttachments {
            return .tooManyAttachments(maxCount: SharePayloadExtractor.maxAttachments)
        }
        for att in draft.attachments where att.data.count > SharePayloadExtractor.maxAttachmentBytes {
            return .attachmentTooLarge(fileName: att.fileName, maxBytes: SharePayloadExtractor.maxAttachmentBytes)
        }
        if draft.destination == .notesClip && draft.urlString == nil {
            return .missingURLForClip
        }
        if draft.destination.requiresVault && draft.vaultID == nil {
            return .missingVaultForNotes
        }
        let hasAny = draft.urlString != nil || !draft.text.isEmpty || !draft.attachments.isEmpty
        if !hasAny {
            return .emptyContent
        }
        return nil
    }

    private func updateItem(id: UUID, mutate: (inout QueuedCaptureItem) -> Void) -> QueuedCaptureItem? {
        try? withLockedQueue {
            var index = try loadIndexLocked()
            guard let pos = index.items.firstIndex(where: { $0.id == id }) else { return nil }
            mutate(&index.items[pos])
            try saveIndexLocked(index)
            return index.items[pos]
        }
    }

    private func deleteAttachmentFilesLocked(for item: QueuedCaptureItem) {
        for att in item.attachments {
            let url = paths.captureAttachmentsDirectoryURL.appendingPathComponent(att.storedFileName, isDirectory: false)
            try? fileManager.removeItem(at: url)
        }
    }

    private func loadIndexLocked() throws -> QueuedCaptureIndex {
        let url = paths.captureQueueIndexURL
        guard fileManager.fileExists(atPath: url.path) else {
            lastErrorMessage = nil
            return QueuedCaptureIndex(items: [])
        }
        let data: Data
        do {
            data = try Data(contentsOf: url)
        } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
            lastErrorMessage = nil
            return QueuedCaptureIndex(items: [])
        } catch {
            let err = CaptureQueueIndexError.unreadable(error.localizedDescription)
            lastErrorMessage = err.errorDescription
            throw err
        }

        do {
            let decoded = try SharedContainerFileIO.makeDecoder().decode(QueuedCaptureIndex.self, from: data)
            lastErrorMessage = nil
            return decoded
        } catch {
            let quarantinedName = quarantineCorruptIndexLocked(at: url)
            let err = CaptureQueueIndexError.corruptIndex(quarantinedFileName: quarantinedName)
            lastErrorMessage = err.errorDescription
            throw err
        }
    }

    private func quarantineCorruptIndexLocked(at url: URL) -> String? {
        let stamp = Int64(Date().timeIntervalSince1970 * 1000)
        let suffix = UUID().uuidString.lowercased().prefix(8)
        let name = "queue.corrupt-\(stamp)-\(suffix).json"
        let dest = paths.captureQueueDirectoryURL.appendingPathComponent(name, isDirectory: false)
        do {
            try fileManager.moveItem(at: url, to: dest)
            return name
        } catch {
            return nil
        }
    }

    private func saveIndexLocked(_ index: QueuedCaptureIndex) throws {
        let data = try SharedContainerFileIO.makeEncoder().encode(index)
        try SharedContainerFileIO.writeAtomically(data, to: paths.captureQueueIndexURL, fileManager: fileManager)
        lastErrorMessage = nil
    }

    private func withLockedQueue<T>(_ body: () throws -> T) throws -> T {
        processLock.lock()
        defer { processLock.unlock() }

        try MacFileProtection.createProtectedDirectory(at: paths.captureQueueDirectoryURL, fileManager: fileManager)
        #if canImport(Darwin) || canImport(Glibc)
        let fd = open(paths.captureQueueLockURL.path, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
        if fd < 0 {
            throw CaptureQueueIndexError.unreadable("open(queue.lock) failed (errno \(errno))")
        }
        defer {
            _ = flock(fd, LOCK_UN)
            _ = close(fd)
        }
        MacFileProtection.protectFile(at: paths.captureQueueLockURL, fileManager: fileManager)
        while flock(fd, LOCK_EX) != 0 {
            if errno == EINTR { continue }
            throw CaptureQueueIndexError.unreadable("flock(queue.lock) failed (errno \(errno))")
        }
        #endif
        return try body()
    }
}

/// Transport seam for delivering queued captures (implemented by `URLSessionCaptureTransport`
/// in production and fakes in unit tests).
public protocol CaptureTransport: Sendable {
    func deliver(item: QueuedCaptureItem, profile: ServerProfile, store: OfflineCaptureQueueStore) async -> CaptureDeliveryResult
}

/// Coordinates FIFO flushing of due queued captures for a server profile.
public struct CaptureQueueFlusher: Sendable {
    public let store: OfflineCaptureQueueStore
    public let transport: CaptureTransport

    public init(store: OfflineCaptureQueueStore, transport: CaptureTransport) {
        self.store = store
        self.transport = transport
    }

    public func flush(
        for profile: ServerProfile,
        now: Date = Date(),
        staleUploadSeconds: TimeInterval = 180
    ) async -> CaptureFlushReport {
        store.recoverInterruptedUploads(now: now, staleAfterSeconds: staleUploadSeconds)
        let due = store.dueItems(forProfileID: profile.id, at: now)
        guard !due.isEmpty else {
            return CaptureFlushReport(remainingPending: store.pendingCount(forProfileID: profile.id))
        }

        var attempted = 0
        var succeeded = 0
        var deduplicated = 0
        var retryScheduled = 0
        var permanentFailed = 0
        var pausedForAuth = false
        var pausedForOffline = false

        let profileOrigin = profile.origin?.serialized.lowercased()
        for candidate in due {
            guard !candidate.isDetachedFromServer else { continue }
            if let boundOrigin = candidate.originSerialized,
               let profileOrigin,
               boundOrigin != profileOrigin {
                // Never deliver a capture authored for an older origin to a different origin.
                _ = store.detachItemsFromServer(
                    forProfileID: candidate.profileID,
                    previousProfileName: candidate.serverLabel ?? boundOrigin,
                    previousOrigin: Origin(urlString: boundOrigin),
                    reason: "Belongs to \(candidate.serverLabel ?? boundOrigin) (\(boundOrigin)) — server URL changed. Discard explicitly when no longer needed.",
                    now: now
                )
                continue
            }
            // Re-read & atomically claim under the cross-process lock so another process cannot double-send.
            guard let claimed = store.markUploading(id: candidate.id, now: now) else { continue }
            attempted += 1
            let outcome = await transport.deliver(item: claimed, profile: profile, store: store)
            switch outcome {
            case .succeeded:
                store.markSucceeded(id: claimed.id)
                succeeded += 1
            case .deduplicated:
                store.markSucceeded(id: claimed.id)
                deduplicated += 1
            case .connectivityFailure(let message, let progress):
                store.markConnectivityFailure(id: claimed.id, error: message, progress: progress, now: now)
                retryScheduled += 1
                pausedForOffline = true
            case .retryable(let message, let progress):
                let updated = store.markFailed(
                    id: claimed.id,
                    error: message,
                    retryable: true,
                    countsTowardRetryCap: true,
                    progress: progress,
                    now: now
                )
                if updated?.status == .failedPermanent {
                    permanentFailed += 1
                } else {
                    retryScheduled += 1
                }
            case .permanentFailure(let message):
                store.markFailed(id: claimed.id, error: message, retryable: false, now: now)
                permanentFailed += 1
            case .needsAuth(let progress):
                store.markNeedsAuth(id: claimed.id, progress: progress, now: now)
                pausedForAuth = true
            }
            if pausedForAuth || pausedForOffline {
                break
            }
        }

        return CaptureFlushReport(
            attempted: attempted,
            succeeded: succeeded,
            deduplicated: deduplicated,
            retryScheduled: retryScheduled,
            permanentFailed: permanentFailed,
            pausedForAuth: pausedForAuth,
            pausedForOffline: pausedForOffline,
            remainingPending: store.pendingCount(forProfileID: profile.id)
        )
    }
}

/// Pure URL/request builder for Share Sheet & offline capture API endpoints.
public enum CaptureRequestBuilder {
    public static func hostPrefix(for hostID: String?) -> String {
        guard let hostID, !hostID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return ""
        }
        return "/h/\(encodePathSegment(hostID))"
    }

    public static func attachmentUploadRequest(
        baseURLString: String,
        hostID: String?,
        fileName: String,
        mimeType: String,
        data: Data,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              var comps = URLComponents(string: "\(normalized)\(hostPrefix(for: hostID))/api/attachments") else {
            return nil
        }
        let safeName = FilenameSanitizer.sanitize(fileName, fallback: "attachment")
        comps.queryItems = [URLQueryItem(name: "name", value: safeName)]
        guard let url = comps.url else { return nil }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue(mimeType, forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = data
        return req
    }

    public static func clipURLRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        urlString: String,
        note: String?,
        cookieHeader: String
    ) -> URLRequest? {
        var payload: [String: String] = ["url": urlString]
        if let note, !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["note"] = String(note.trimmingCharacters(in: .whitespacesAndNewlines).prefix(SharePayloadExtractor.maxClipNoteLength))
        }
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(hostPrefix(for: hostID))/api/notes/vaults/\(encodePathSegment(vaultID))/clip",
            body: payload,
            cookieHeader: cookieHeader,
            timeout: 30
        )
    }

    public static func noteCaptureRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        target: String,
        captureID: String,
        text: String,
        title: String?,
        attachmentIDs: [String],
        timeZone: TimeZone = .current,
        cookieHeader: String
    ) -> URLRequest? {
        struct Body: Encodable {
            let target: String
            let captureId: String
            let text: String
            let title: String?
            let attachmentIds: [String]?
            let timeZone: String
            let timezoneOffsetMinutes: Int
        }
        let body = Body(
            target: target,
            captureId: captureID,
            text: text,
            title: title,
            attachmentIds: attachmentIDs.isEmpty ? nil : attachmentIDs,
            timeZone: timeZone.identifier,
            timezoneOffsetMinutes: timeZone.secondsFromGMT() / 60
        )
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(hostPrefix(for: hostID))/api/notes/vaults/\(encodePathSegment(vaultID))/capture",
            body: body,
            cookieHeader: cookieHeader,
            timeout: 30
        )
    }

    public static func createPlannerChatRequest(
        baseURLString: String,
        hostID: String?,
        title: String?,
        cookieHeader: String
    ) -> URLRequest? {
        struct Body: Encodable {
            let title: String?
        }
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(hostPrefix(for: hostID))/api/planner/chats",
            body: Body(title: title),
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func sendPlannerMessageRequest(
        baseURLString: String,
        hostID: String?,
        chatID: String,
        content: String,
        attachmentIDs: [String],
        cookieHeader: String
    ) -> URLRequest? {
        struct Body: Encodable {
            let content: String
            let attachments: [String]?
        }
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(hostPrefix(for: hostID))/api/planner/chats/\(encodePathSegment(chatID))/messages",
            body: Body(content: content, attachments: attachmentIDs.isEmpty ? nil : attachmentIDs),
            cookieHeader: cookieHeader,
            timeout: 30
        )
    }

    public static func listVaultsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        makeGet(
            baseURLString: baseURLString,
            path: "\(hostPrefix(for: hostID))/api/notes/vaults",
            cookieHeader: cookieHeader
        )
    }

    public static func listHubHostsRequest(
        baseURLString: String,
        cookieHeader: String
    ) -> URLRequest? {
        makeGet(
            baseURLString: baseURLString,
            path: "/api/hub/hosts",
            cookieHeader: cookieHeader
        )
    }

    private static func makeGet(
        baseURLString: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    private static func makeJSONPost<T: Encodable>(
        baseURLString: String,
        path: String,
        body: T,
        cookieHeader: String,
        timeout: TimeInterval
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)"),
              let encoded = try? JSONEncoder().encode(body) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json, text/event-stream", forHTTPHeaderField: "Accept")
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

/// Concrete `CaptureTransport` using `URLSession` with `httpShouldHandleCookies = false`
/// and explicit session cookies from `SessionCookieProvider`.
public struct URLSessionCaptureTransport: CaptureTransport, @unchecked Sendable {
    private let session: URLSession
    private let cookieProvider: SessionCookieProvider

    public init(session: URLSession = .shared, cookieProvider: SessionCookieProvider) {
        self.session = session
        self.cookieProvider = cookieProvider
    }

    /// Returns `true` for offline / timeout / DNS / cannot-connect transport errors that
    /// must not consume a capture's server-side retry budget.
    public static func isConnectivityError(_ error: Error) -> Bool {
        let ns = error as NSError
        guard ns.domain == NSURLErrorDomain else { return false }
        switch ns.code {
        case NSURLErrorNotConnectedToInternet,
             NSURLErrorNetworkConnectionLost,
             NSURLErrorTimedOut,
             NSURLErrorCannotFindHost,
             NSURLErrorCannotConnectToHost,
             NSURLErrorDNSLookupFailed,
             NSURLErrorDataNotAllowed,
             NSURLErrorInternationalRoamingOff,
             NSURLErrorCallIsActive,
             NSURLErrorResourceUnavailable:
            return true
        default:
            return false
        }
    }

    public func deliver(
        item: QueuedCaptureItem,
        profile: ServerProfile,
        store: OfflineCaptureQueueStore
    ) async -> CaptureDeliveryResult {
        var payloads: [CaptureAttachmentPayload] = []
        for att in item.attachments {
            let fileURL = store.attachmentURL(for: att)
            guard let data = try? Data(contentsOf: fileURL) else {
                return .permanentFailure("Staged file \"\(att.originalFileName)\" is no longer available.")
            }
            payloads.append(CaptureAttachmentPayload(
                fileName: att.originalFileName,
                mimeType: att.mimeType,
                data: data,
                uploadedAttachmentID: att.uploadedAttachmentID
            ))
        }
        return await send(
            profile: profile,
            hostID: item.hostID,
            vaultID: item.vaultID,
            plannerChatID: item.plannerChatID,
            destination: item.destination,
            captureID: item.captureID,
            urlString: item.urlString,
            text: item.text,
            title: item.title,
            attachments: payloads
        )
    }

    public func send(
        profile: ServerProfile,
        hostID: String?,
        vaultID: String?,
        plannerChatID: String?,
        destination: CaptureDestination,
        captureID: String,
        urlString: String?,
        text: String,
        title: String?,
        attachments: [CaptureAttachmentPayload]
    ) async -> CaptureDeliveryResult {
        if !CaptureDestinationPolicy.supportsAttachments(destination) && !attachments.isEmpty {
            return .permanentFailure(
                CaptureSubmissionBlocker.attachmentsUnsupportedByDestination(
                    destination: destination,
                    unsentCount: attachments.count,
                    includesVoiceMemo: false
                ).userMessage
            )
        }
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return .permanentFailure("Invalid server URL.")
        }
        let redirectGuard = SameOriginRedirectDelegate(originGuard: originGuard)
        var progress = CaptureDeliveryProgress(resolvedPlannerChatID: plannerChatID)
        var reusedAnyAttachment = false
        for (idx, att) in attachments.enumerated() {
            if let existingID = att.uploadedAttachmentID, !existingID.isEmpty {
                progress.uploadedAttachmentIDs[idx] = existingID
                reusedAnyAttachment = true
            }
        }

        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL), !cookieHeader.isEmpty else {
            return .needsAuth(progress: progress)
        }

        // 1. Stage any not-yet-uploaded binary attachments via `POST /api/attachments?name=...`
        var attachmentIDs: [String] = []
        for (idx, att) in attachments.enumerated() {
            if let existingID = progress.uploadedAttachmentIDs[idx] {
                attachmentIDs.append(existingID)
                continue
            }
            guard let uploadReq = CaptureRequestBuilder.attachmentUploadRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                fileName: att.fileName,
                mimeType: att.mimeType,
                data: att.data,
                cookieHeader: cookieHeader
            ) else {
                return .permanentFailure("Could not prepare attachment upload.")
            }
            do {
                let (data, response) = try await session.data(for: uploadReq, delegate: redirectGuard)
                if redirectGuard.didBlockCrossOriginRedirect {
                    return .permanentFailure("Refused unexpected cross-origin redirect.")
                }
                guard let http = response as? HTTPURLResponse else {
                    return .retryable("No HTTP response during attachment upload.", progress: progress)
                }
                if http.statusCode == 401 || http.statusCode == 403 {
                    return .needsAuth(progress: progress)
                }
                guard (200...299).contains(http.statusCode) else {
                    return classifyHTTPFailure(
                        status: http.statusCode,
                        data: data,
                        fallback: "Attachment upload failed (\(http.statusCode)).",
                        progress: progress,
                        reusedAttachments: reusedAnyAttachment
                    )
                }
                struct UploadResp: Decodable { let attachmentId: String }
                guard let parsed = try? JSONDecoder().decode(UploadResp.self, from: data) else {
                    return .retryable("Unexpected attachment upload response.", progress: progress)
                }
                progress.uploadedAttachmentIDs[idx] = parsed.attachmentId
                attachmentIDs.append(parsed.attachmentId)
            } catch {
                return classifyTransportError(error, progress: progress)
            }
        }

        // 2. Dispatch to destination endpoint
        switch destination {
        case .notesClip:
            guard let vaultID, let urlString else {
                return .permanentFailure("Notes Clip requires a vault and valid URL.")
            }
            guard let req = CaptureRequestBuilder.clipURLRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                vaultID: vaultID,
                urlString: urlString,
                note: text.isEmpty ? nil : text,
                cookieHeader: cookieHeader
            ) else {
                return .permanentFailure("Could not build clip request.")
            }
            return await executeJSON(req, redirectGuard: redirectGuard, progress: progress, reusedAttachments: false)

        case .dailyNote, .inboxNote:
            guard let vaultID else {
                return .permanentFailure("Select a Notes vault.")
            }
            let target = destination == .dailyNote ? "daily" : "inbox"
            guard let req = CaptureRequestBuilder.noteCaptureRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                vaultID: vaultID,
                target: target,
                captureID: captureID,
                text: text,
                title: destination == .inboxNote ? title : nil,
                attachmentIDs: attachmentIDs,
                cookieHeader: cookieHeader
            ) else {
                return .permanentFailure("Could not build capture request.")
            }
            return await executeJSON(req, redirectGuard: redirectGuard, progress: progress, reusedAttachments: reusedAnyAttachment)

        case .pocketAgent:
            let resolvedChatID: String
            if let existingChatID = progress.resolvedPlannerChatID, !existingChatID.isEmpty {
                resolvedChatID = existingChatID
            } else {
                guard let createReq = CaptureRequestBuilder.createPlannerChatRequest(
                    baseURLString: profile.urlString,
                    hostID: hostID,
                    title: title,
                    cookieHeader: cookieHeader
                ) else {
                    return .permanentFailure("Could not build Pocket Agent chat request.")
                }
                do {
                    let (data, response) = try await session.data(for: createReq, delegate: redirectGuard)
                    if redirectGuard.didBlockCrossOriginRedirect {
                        return .permanentFailure("Refused unexpected cross-origin redirect.")
                    }
                    guard let http = response as? HTTPURLResponse else {
                        return .retryable("No HTTP response creating chat.", progress: progress)
                    }
                    if http.statusCode == 401 || http.statusCode == 403 {
                        return .needsAuth(progress: progress)
                    }
                    guard (200...299).contains(http.statusCode) else {
                        return classifyHTTPFailure(
                            status: http.statusCode,
                            data: data,
                            fallback: "Could not create chat (\(http.statusCode)).",
                            progress: progress,
                            reusedAttachments: reusedAnyAttachment
                        )
                    }
                    struct ChatResp: Decodable { let id: String }
                    guard let parsed = try? JSONDecoder().decode(ChatResp.self, from: data) else {
                        return .retryable("Unexpected chat creation response.", progress: progress)
                    }
                    resolvedChatID = parsed.id
                    progress.resolvedPlannerChatID = resolvedChatID
                } catch {
                    return classifyTransportError(error, progress: progress)
                }
            }

            guard let msgReq = CaptureRequestBuilder.sendPlannerMessageRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                chatID: resolvedChatID,
                content: text,
                attachmentIDs: attachmentIDs,
                cookieHeader: cookieHeader
            ) else {
                return .permanentFailure("Could not build Pocket Agent message request.")
            }
            do {
                // `POST /api/planner/chats/:id/messages` streams SSE; check status immediately via `bytes(for:)`.
                let (_, response) = try await session.bytes(for: msgReq, delegate: redirectGuard)
                if redirectGuard.didBlockCrossOriginRedirect {
                    return .permanentFailure("Refused unexpected cross-origin redirect.")
                }
                guard let http = response as? HTTPURLResponse else {
                    return .retryable("No HTTP response sending message.", progress: progress)
                }
                if http.statusCode == 401 || http.statusCode == 403 {
                    return .needsAuth(progress: progress)
                }
                if (200...299).contains(http.statusCode) {
                    return .succeeded
                }
                return classifyHTTPFailure(
                    status: http.statusCode,
                    data: Data(),
                    fallback: "Could not send message (\(http.statusCode)).",
                    progress: progress,
                    reusedAttachments: reusedAnyAttachment
                )
            } catch {
                return classifyTransportError(error, progress: progress)
            }
        }
    }

    private func executeJSON(
        _ request: URLRequest,
        redirectGuard: SameOriginRedirectDelegate,
        progress: CaptureDeliveryProgress,
        reusedAttachments: Bool
    ) async -> CaptureDeliveryResult {
        do {
            let (data, response) = try await session.data(for: request, delegate: redirectGuard)
            if redirectGuard.didBlockCrossOriginRedirect {
                return .permanentFailure("Refused unexpected cross-origin redirect.")
            }
            guard let http = response as? HTTPURLResponse else {
                return .retryable("No HTTP response from server.", progress: progress)
            }
            if http.statusCode == 401 || http.statusCode == 403 {
                return .needsAuth(progress: progress)
            }
            if (200...299).contains(http.statusCode) {
                struct DedupFlag: Decodable { let deduplicated: Bool? }
                if let parsed = try? JSONDecoder().decode(DedupFlag.self, from: data), parsed.deduplicated == true {
                    return .deduplicated
                }
                return .succeeded
            }
            return classifyHTTPFailure(
                status: http.statusCode,
                data: data,
                fallback: "Server returned HTTP \(http.statusCode).",
                progress: progress,
                reusedAttachments: reusedAttachments
            )
        } catch {
            return classifyTransportError(error, progress: progress)
        }
    }

    private func classifyTransportError(_ error: Error, progress: CaptureDeliveryProgress) -> CaptureDeliveryResult {
        if MTLSIdentityLifecyclePolicy.isClientCertificateTransportError(error) {
            return .permanentFailure("Client certificate required — open PocketAgent to send.")
        }
        if Self.isConnectivityError(error) {
            return .connectivityFailure(error.localizedDescription, progress: progress)
        }
        return .retryable(error.localizedDescription, progress: progress)
    }

    private func classifyHTTPFailure(
        status: Int,
        data: Data,
        fallback: String,
        progress: CaptureDeliveryProgress,
        reusedAttachments: Bool
    ) -> CaptureDeliveryResult {
        struct ErrorEnvelope: Decodable {
            struct Inner: Decodable { let code: String?; let message: String? }
            let error: Inner?
        }
        let parsed = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
        let code = parsed?.error?.code
        let message = parsed?.error?.message ?? fallback
        if reusedAttachments && (code == "attachment_not_found" || status == 404) {
            var resetProgress = progress
            resetProgress.uploadedAttachmentIDs = [:]
            resetProgress.clearStagedAttachmentIDs = true
            return .retryable(message, progress: resetProgress)
        }
        if status == 408 || status == 429 || status >= 500 || status == 409 {
            return .retryable(message, progress: progress)
        }
        return .permanentFailure(message)
    }
}
