import Foundation

/// Staged file entry belonging to a queued offline capture inside `capture-queue/attachments/`.
/// Deleted immediately once the capture succeeds or is discarded.
public struct QueuedCaptureAttachment: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: UUID
    public let originalFileName: String
    public let storedFileName: String
    public let mimeType: String
    public let byteCount: Int

    public init(
        id: UUID = UUID(),
        originalFileName: String,
        storedFileName: String,
        mimeType: String,
        byteCount: Int
    ) {
        self.id = id
        self.originalFileName = FilenameSanitizer.sanitize(originalFileName, fallback: "attachment")
        self.storedFileName = storedFileName
        self.mimeType = mimeType
        self.byteCount = max(0, byteCount)
    }
}

/// Binary attachment payload supplied when enqueueing a capture.
public struct CaptureAttachmentPayload: Equatable, Sendable {
    public let fileName: String
    public let mimeType: String
    public let data: Data

    public init(fileName: String, mimeType: String, data: Data) {
        self.fileName = FilenameSanitizer.sanitize(fileName, fallback: "attachment")
        self.mimeType = mimeType.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "application/octet-stream"
            : mimeType
        self.data = data
    }
}

public enum QueuedCaptureStatus: String, Codable, Equatable, Hashable, Sendable {
    case pending
    case uploading
    case failedRetryable = "failed_retryable"
    case failedPermanent = "failed_permanent"
}

/// Input draft used to create a `QueuedCaptureItem`.
public struct CaptureDraft: Equatable, Sendable {
    public let profileID: UUID
    public let hostID: String?
    public let vaultID: String?
    public let plannerChatID: String?
    public let destination: CaptureDestination
    public let urlString: String?
    public let text: String
    public let title: String?
    public let attachments: [CaptureAttachmentPayload]

    public init(
        profileID: UUID,
        hostID: String? = nil,
        vaultID: String? = nil,
        plannerChatID: String? = nil,
        destination: CaptureDestination,
        urlString: String? = nil,
        text: String = "",
        title: String? = nil,
        attachments: [CaptureAttachmentPayload] = []
    ) {
        self.profileID = profileID
        self.hostID = hostID?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true ? nil : hostID
        self.vaultID = vaultID?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true ? nil : vaultID
        self.plannerChatID = plannerChatID?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true ? nil : plannerChatID
        self.destination = destination
        self.urlString = urlString.flatMap(SharePayloadExtractor.sanitizeHTTPURL)
        self.text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.title = SharePayloadExtractor.normalizeTitle(title)
        self.attachments = attachments
    }
}

/// Persistent offline capture entry stored inside the shared App Group container.
public struct QueuedCaptureItem: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let id: UUID
    public let dedupKey: String
    public let profileID: UUID
    public let hostID: String?
    public let vaultID: String?
    public let plannerChatID: String?
    public let destination: CaptureDestination
    public let urlString: String?
    public let text: String
    public let title: String?
    public let attachments: [QueuedCaptureAttachment]
    public let createdAt: Date
    public var updatedAt: Date
    public var attemptCount: Int
    public let maxAttempts: Int
    public var nextRetryAt: Date?
    public var lastError: String?
    public var status: QueuedCaptureStatus

    /// Stable client idempotency key forwarded to `POST /api/notes/vaults/:id/capture`.
    public var captureID: String {
        "ios-\(id.uuidString.lowercased())"
    }

    public init(
        id: UUID = UUID(),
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
        maxAttempts: Int = CaptureRetryPolicy.default.maxAttempts,
        nextRetryAt: Date? = nil,
        lastError: String? = nil,
        status: QueuedCaptureStatus = .pending
    ) {
        self.id = id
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
        self.attemptCount = attemptCount
        self.maxAttempts = max(1, maxAttempts)
        self.nextRetryAt = nextRetryAt
        self.lastError = lastError
        self.status = status
    }

    public var totalAttachmentBytes: Int {
        attachments.reduce(0) { $0 + $1.byteCount }
    }

    public func isDue(at now: Date) -> Bool {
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

    public init(
        maxAttempts: Int = 5,
        baseDelaySeconds: TimeInterval = 15,
        maxDelaySeconds: TimeInterval = 3600,
        dedupWindowSeconds: TimeInterval = 600
    ) {
        self.maxAttempts = max(1, maxAttempts)
        self.baseDelaySeconds = max(1, baseDelaySeconds)
        self.maxDelaySeconds = max(baseDelaySeconds, maxDelaySeconds)
        self.dedupWindowSeconds = max(0, dedupWindowSeconds)
    }

    /// Delay before the next retry after `attemptCount` failures (1-based).
    public func delay(afterAttempt attemptCount: Int) -> TimeInterval {
        let exponent = max(0, min(attemptCount - 1, 20))
        let raw = baseDelaySeconds * pow(2.0, Double(exponent))
        return min(maxDelaySeconds, raw)
    }
}

/// Queue capacity and per-item rejection reasons.
public enum CaptureQueueRejectionReason: Error, Equatable, LocalizedError, Sendable {
    case emptyContent
    case missingURLForClip
    case missingVaultForNotes
    case queueFull(maxItems: Int)
    case storageQuotaExceeded(maxBytes: Int)
    case attachmentTooLarge(fileName: String, maxBytes: Int)
    case tooManyAttachments(maxCount: Int)
    case persistenceFailed(String)

    public var errorDescription: String? {
        switch self {
        case .emptyContent:
            return "Nothing to save."
        case .missingURLForClip:
            return "Notes Clip requires a valid http:// or https:// URL."
        case .missingVaultForNotes:
            return "Select a Notes vault before saving."
        case .queueFull(let maxItems):
            return "Offline capture queue is full (\(maxItems) items). Open PocketAgent to sync."
        case .storageQuotaExceeded:
            return "Offline capture storage limit reached. Open PocketAgent to sync pending items."
        case .attachmentTooLarge(let name, let maxBytes):
            return "\"\(name)\" exceeds the \(max(1, maxBytes / (1024 * 1024))) MB limit."
        case .tooManyAttachments(let maxCount):
            return "At most \(maxCount) attachments can be queued per capture."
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
    case retryable(String)
    case needsAuth
    case permanentFailure(String)
}

public struct CaptureFlushReport: Equatable, Sendable {
    public let attempted: Int
    public let succeeded: Int
    public let deduplicated: Int
    public let retryScheduled: Int
    public let permanentFailed: Int
    public let pausedForAuth: Bool
    public let remainingPending: Int

    public init(
        attempted: Int = 0,
        succeeded: Int = 0,
        deduplicated: Int = 0,
        retryScheduled: Int = 0,
        permanentFailed: Int = 0,
        pausedForAuth: Bool = false,
        remainingPending: Int = 0
    ) {
        self.attempted = attempted
        self.succeeded = succeeded
        self.deduplicated = deduplicated
        self.retryScheduled = retryScheduled
        self.permanentFailed = permanentFailed
        self.pausedForAuth = pausedForAuth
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

private struct QueuedCaptureIndex: Codable {
    var version: Int = 1
    var items: [QueuedCaptureItem]
}

/// Thread-safe persistent offline capture queue backed by `queue.json` and
/// isolated attachment files inside `AppGroupPaths.captureQueueDirectoryURL`.
public final class OfflineCaptureQueueStore: @unchecked Sendable {
    public let paths: AppGroupPaths
    public let policy: CaptureRetryPolicy
    public let maxQueuedItems: Int
    public let maxTotalAttachmentBytes: Int

    private let lock = NSLock()
    private let fileManager = FileManager.default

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

    public func allItems() -> [QueuedCaptureItem] {
        lock.lock()
        defer { lock.unlock() }
        return loadIndexUnlocked().items.sorted { $0.createdAt < $1.createdAt }
    }

    public func items(forProfileID profileID: UUID) -> [QueuedCaptureItem] {
        allItems().filter { $0.profileID == profileID }
    }

    public func pendingCount(forProfileID profileID: UUID? = nil) -> Int {
        allItems().filter { item in
            if let profileID, item.profileID != profileID { return false }
            return item.status != .failedPermanent
        }.count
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

    @discardableResult
    public func enqueue(_ draft: CaptureDraft, now: Date = Date()) -> EnqueueCaptureResult {
        if let validationError = validate(draft) {
            return .rejected(validationError)
        }

        lock.lock()
        defer { lock.unlock() }

        var index = loadIndexUnlocked()
        let dedupKey = CaptureQueueDedup.key(for: draft)

        // Deduplicate against any active or retryable item (or permanent within window).
        if let existing = index.items.first(where: { item in
            guard item.dedupKey == dedupKey else { return false }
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
                        byteCount: att.data.count
                    )
                )
            }

            let item = QueuedCaptureItem(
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
                maxAttempts: policy.maxAttempts,
                nextRetryAt: nil,
                lastError: nil,
                status: .pending
            )
            index.items.append(item)
            try saveIndexUnlocked(index)
            return .enqueued(item)
        } catch {
            for url in writtenURLs {
                try? fileManager.removeItem(at: url)
            }
            return .rejected(.persistenceFailed(error.localizedDescription))
        }
    }

    @discardableResult
    public func markUploading(id: UUID, now: Date = Date()) -> QueuedCaptureItem? {
        updateItem(id: id) { item in
            item.status = .uploading
            item.updatedAt = now
        }
    }

    /// Removes the item and deletes all staged attachment files from disk.
    public func markSucceeded(id: UUID) {
        remove(id: id)
    }

    @discardableResult
    public func markFailed(id: UUID, error: String, retryable: Bool, now: Date = Date()) -> QueuedCaptureItem? {
        updateItem(id: id) { item in
            item.attemptCount += 1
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
    public func markNeedsAuth(id: UUID, now: Date = Date()) -> QueuedCaptureItem? {
        updateItem(id: id) { item in
            item.status = .pending
            item.updatedAt = now
            item.nextRetryAt = nil
            item.lastError = "Sign in to PocketAgent to sync queued captures."
        }
    }

    @discardableResult
    public func resetForImmediateRetry(id: UUID, now: Date = Date()) -> QueuedCaptureItem? {
        updateItem(id: id) { item in
            item.status = .pending
            item.attemptCount = 0
            item.nextRetryAt = nil
            item.lastError = nil
            item.updatedAt = now
        }
    }

    /// Moves any items left in `.uploading` (e.g., if an extension or app crashed mid-flight) back to `.pending`.
    @discardableResult
    public func recoverInterruptedUploads(now: Date = Date()) -> Int {
        lock.lock()
        defer { lock.unlock() }
        var index = loadIndexUnlocked()
        var recovered = 0
        for i in index.items.indices where index.items[i].status == .uploading {
            index.items[i].status = .pending
            index.items[i].updatedAt = now
            recovered += 1
        }
        if recovered > 0 {
            try? saveIndexUnlocked(index)
        }
        return recovered
    }

    public func remove(id: UUID) {
        lock.lock()
        defer { lock.unlock() }
        var index = loadIndexUnlocked()
        guard let pos = index.items.firstIndex(where: { $0.id == id }) else { return }
        let removed = index.items.remove(at: pos)
        deleteAttachmentFilesUnlocked(for: removed)
        try? saveIndexUnlocked(index)
    }

    public func removeAll(forProfileID profileID: UUID) {
        lock.lock()
        defer { lock.unlock() }
        var index = loadIndexUnlocked()
        var kept: [QueuedCaptureItem] = []
        var changed = false
        for item in index.items {
            if item.profileID == profileID {
                deleteAttachmentFilesUnlocked(for: item)
                changed = true
            } else {
                kept.append(item)
            }
        }
        if changed {
            index.items = kept
            try? saveIndexUnlocked(index)
        }
    }

    /// Deletes any file inside `capture-queue/attachments/` not referenced by a live queue item.
    @discardableResult
    public func pruneOrphanedAttachmentFiles() -> Int {
        lock.lock()
        defer { lock.unlock() }
        let index = loadIndexUnlocked()
        let referenced = Set(index.items.flatMap { $0.attachments.map(\.storedFileName) })
        guard let entries = try? fileManager.contentsOfDirectory(
            at: paths.captureAttachmentsDirectoryURL,
            includingPropertiesForKeys: nil
        ) else {
            return 0
        }
        var removed = 0
        for fileURL in entries where !referenced.contains(fileURL.lastPathComponent) {
            if (try? fileManager.removeItem(at: fileURL)) != nil {
                removed += 1
            }
        }
        return removed
    }

    private func validate(_ draft: CaptureDraft) -> CaptureQueueRejectionReason? {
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
        lock.lock()
        defer { lock.unlock() }
        var index = loadIndexUnlocked()
        guard let pos = index.items.firstIndex(where: { $0.id == id }) else { return nil }
        mutate(&index.items[pos])
        try? saveIndexUnlocked(index)
        return index.items[pos]
    }

    private func deleteAttachmentFilesUnlocked(for item: QueuedCaptureItem) {
        for att in item.attachments {
            let url = paths.captureAttachmentsDirectoryURL.appendingPathComponent(att.storedFileName, isDirectory: false)
            try? fileManager.removeItem(at: url)
        }
    }

    private func loadIndexUnlocked() -> QueuedCaptureIndex {
        guard let data = try? Data(contentsOf: paths.captureQueueIndexURL),
              let decoded = try? SharedContainerFileIO.makeDecoder().decode(QueuedCaptureIndex.self, from: data) else {
            return QueuedCaptureIndex(items: [])
        }
        return decoded
    }

    private func saveIndexUnlocked(_ index: QueuedCaptureIndex) throws {
        let data = try SharedContainerFileIO.makeEncoder().encode(index)
        try SharedContainerFileIO.writeAtomically(data, to: paths.captureQueueIndexURL, fileManager: fileManager)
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

    public func flush(for profile: ServerProfile, now: Date = Date()) async -> CaptureFlushReport {
        store.recoverInterruptedUploads(now: now)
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

        for item in due {
            guard store.markUploading(id: item.id, now: now) != nil else { continue }
            attempted += 1
            let outcome = await transport.deliver(item: item, profile: profile, store: store)
            switch outcome {
            case .succeeded:
                store.markSucceeded(id: item.id)
                succeeded += 1
            case .deduplicated:
                store.markSucceeded(id: item.id)
                deduplicated += 1
            case .retryable(let message):
                let updated = store.markFailed(id: item.id, error: message, retryable: true, now: now)
                if updated?.status == .failedPermanent {
                    permanentFailed += 1
                } else {
                    retryScheduled += 1
                }
            case .permanentFailure(let message):
                store.markFailed(id: item.id, error: message, retryable: false, now: now)
                permanentFailed += 1
            case .needsAuth:
                store.markNeedsAuth(id: item.id, now: now)
                pausedForAuth = true
            }
            if pausedForAuth {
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
            payloads.append(CaptureAttachmentPayload(fileName: att.originalFileName, mimeType: att.mimeType, data: data))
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
        guard let baseURL = profile.url else {
            return .permanentFailure("Invalid server URL.")
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL), !cookieHeader.isEmpty else {
            return .needsAuth
        }

        // 1. Stage any binary attachments via `POST /api/attachments?name=...`
        var attachmentIDs: [String] = []
        for att in attachments {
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
                let (data, response) = try await session.data(for: uploadReq)
                guard let http = response as? HTTPURLResponse else {
                    return .retryable("No HTTP response during attachment upload.")
                }
                if http.statusCode == 401 || http.statusCode == 403 {
                    return .needsAuth
                }
                guard (200...299).contains(http.statusCode) else {
                    return classifyHTTPFailure(status: http.statusCode, data: data, fallback: "Attachment upload failed (\(http.statusCode)).")
                }
                struct UploadResp: Decodable { let attachmentId: String }
                guard let parsed = try? JSONDecoder().decode(UploadResp.self, from: data) else {
                    return .retryable("Unexpected attachment upload response.")
                }
                attachmentIDs.append(parsed.attachmentId)
            } catch {
                return .retryable(error.localizedDescription)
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
            return await executeJSON(req)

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
            return await executeJSON(req)

        case .pocketAgent:
            let resolvedChatID: String
            if let plannerChatID, !plannerChatID.isEmpty {
                resolvedChatID = plannerChatID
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
                    let (data, response) = try await session.data(for: createReq)
                    guard let http = response as? HTTPURLResponse else {
                        return .retryable("No HTTP response creating chat.")
                    }
                    if http.statusCode == 401 || http.statusCode == 403 {
                        return .needsAuth
                    }
                    guard (200...299).contains(http.statusCode) else {
                        return classifyHTTPFailure(status: http.statusCode, data: data, fallback: "Could not create chat (\(http.statusCode)).")
                    }
                    struct ChatResp: Decodable { let id: String }
                    guard let parsed = try? JSONDecoder().decode(ChatResp.self, from: data) else {
                        return .retryable("Unexpected chat creation response.")
                    }
                    resolvedChatID = parsed.id
                } catch {
                    return .retryable(error.localizedDescription)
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
                let (_, response) = try await session.bytes(for: msgReq)
                guard let http = response as? HTTPURLResponse else {
                    return .retryable("No HTTP response sending message.")
                }
                if http.statusCode == 401 || http.statusCode == 403 {
                    return .needsAuth
                }
                if (200...299).contains(http.statusCode) {
                    return .succeeded
                }
                return classifyHTTPFailure(status: http.statusCode, data: Data(), fallback: "Could not send message (\(http.statusCode)).")
            } catch {
                return .retryable(error.localizedDescription)
            }
        }
    }

    private func executeJSON(_ request: URLRequest) async -> CaptureDeliveryResult {
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .retryable("No HTTP response from server.")
            }
            if http.statusCode == 401 || http.statusCode == 403 {
                return .needsAuth
            }
            if (200...299).contains(http.statusCode) {
                struct DedupFlag: Decodable { let deduplicated: Bool? }
                if let parsed = try? JSONDecoder().decode(DedupFlag.self, from: data), parsed.deduplicated == true {
                    return .deduplicated
                }
                return .succeeded
            }
            return classifyHTTPFailure(status: http.statusCode, data: data, fallback: "Server returned HTTP \(http.statusCode).")
        } catch {
            return .retryable(error.localizedDescription)
        }
    }

    private func classifyHTTPFailure(status: Int, data: Data, fallback: String) -> CaptureDeliveryResult {
        struct ErrorEnvelope: Decodable {
            struct Inner: Decodable { let message: String? }
            let error: Inner?
        }
        let message = (try? JSONDecoder().decode(ErrorEnvelope.self, from: data))?.error?.message ?? fallback
        if status == 408 || status == 429 || status >= 500 || status == 409 {
            return .retryable(message)
        }
        return .permanentFailure(message)
    }
}
