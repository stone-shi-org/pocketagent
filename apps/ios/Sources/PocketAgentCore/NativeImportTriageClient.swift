import Combine
import Foundation

// MARK: - Knowledge Studio Import Triage Queue Models (PA-341 / PA-342 / PA-402)

public enum NativeVaultImportItemStatus: String, Codable, CaseIterable, Equatable, Hashable, Sendable {
    case pending
    case approved
    case imported
    case skipped
    case deletedUpstream = "deleted_upstream"

    public var displayName: String {
        switch self {
        case .pending: return "Pending"
        case .approved: return "Approved"
        case .imported: return "Imported"
        case .skipped: return "Skipped"
        case .deletedUpstream: return "Removed Upstream"
        }
    }
}

public enum NativeVaultImportStatusFilter: String, Codable, CaseIterable, Identifiable, Equatable, Hashable, Sendable {
    case pending
    case approved
    case skipped
    case imported
    case all

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .pending: return "Pending"
        case .approved: return "Approved"
        case .skipped: return "Skipped"
        case .imported: return "Imported"
        case .all: return "All"
        }
    }
}

public enum NativeVaultImportBatchStatus: String, Codable, Equatable, Hashable, Sendable {
    case pending
    case approved
    case skipped
}

public enum NativeVaultImportSyncMode: String, Codable, Equatable, Hashable, Sendable {
    case incremental
    case backfill
}

public enum NativeVaultImportRefusalReason: String, Codable, Equatable, Hashable, Sendable {
    case notFound = "not_found"
    case alreadyImported = "already_imported"
    case deletedUpstream = "deleted_upstream"
    case contentPurged = "content_purged"
    case invalidTransition = "invalid_transition"
}

public struct NativeVaultImportItem: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let vaultId: String
    public let sourceId: String
    public let externalId: String
    public let canonicalUrl: String
    public let collectionName: String
    public let itemType: String
    public let title: String
    public let author: String
    public let voteupCount: Int?
    public let publishedAt: String?
    public let excerpt: String
    public let outboundUrls: [String]
    public let outboundHosts: [String]
    public var status: NativeVaultImportItemStatus
    public let proposedCategory: String?
    public var chosenCategory: String?
    public let confidence: Double?
    public let reason: String?
    public let landedPath: String?
    public let hasRawHtml: Bool
    public var needsRefetch: Bool
    public let createdAt: Int64
    public let updatedAt: Int64

    public init(
        id: String,
        vaultId: String,
        sourceId: String,
        externalId: String = "",
        canonicalUrl: String = "",
        collectionName: String = "",
        itemType: String = "article",
        title: String,
        author: String = "",
        voteupCount: Int? = nil,
        publishedAt: String? = nil,
        excerpt: String = "",
        outboundUrls: [String] = [],
        outboundHosts: [String] = [],
        status: NativeVaultImportItemStatus = .pending,
        proposedCategory: String? = nil,
        chosenCategory: String? = nil,
        confidence: Double? = nil,
        reason: String? = nil,
        landedPath: String? = nil,
        hasRawHtml: Bool = true,
        needsRefetch: Bool = false,
        createdAt: Int64 = 0,
        updatedAt: Int64 = 0
    ) {
        self.id = id
        self.vaultId = vaultId
        self.sourceId = sourceId
        self.externalId = externalId
        self.canonicalUrl = canonicalUrl
        self.collectionName = collectionName
        self.itemType = itemType
        self.title = title
        self.author = author
        self.voteupCount = voteupCount
        self.publishedAt = publishedAt
        self.excerpt = excerpt
        self.outboundUrls = outboundUrls
        self.outboundHosts = outboundHosts
        self.status = status
        self.proposedCategory = proposedCategory
        self.chosenCategory = chosenCategory
        self.confidence = confidence
        self.reason = reason
        self.landedPath = landedPath
        self.hasRawHtml = hasRawHtml
        self.needsRefetch = needsRefetch
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public var effectiveCategory: String? {
        if let chosen = chosenCategory?.trimmingCharacters(in: .whitespacesAndNewlines), !chosen.isEmpty {
            return chosen
        }
        if let proposed = proposedCategory?.trimmingCharacters(in: .whitespacesAndNewlines), !proposed.isEmpty {
            return proposed
        }
        return nil
    }

    public var isMutable: Bool {
        status != .imported && status != .deletedUpstream
    }

    public var canRestorePurged: Bool {
        status == .skipped && !hasRawHtml
    }
}

public struct NativeVaultImportCursor: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { "\(vaultId):\(sourceId)" }
    public let vaultId: String
    public let sourceId: String
    public let backfillCompleted: Bool
    public let incrementalPending: Bool
    public let lastSyncAt: Int64?
    public let lastSyncMode: NativeVaultImportSyncMode?
    public let authRequired: Bool
    public let lastError: String?

    public init(
        vaultId: String,
        sourceId: String,
        backfillCompleted: Bool = false,
        incrementalPending: Bool = false,
        lastSyncAt: Int64? = nil,
        lastSyncMode: NativeVaultImportSyncMode? = nil,
        authRequired: Bool = false,
        lastError: String? = nil
    ) {
        self.vaultId = vaultId
        self.sourceId = sourceId
        self.backfillCompleted = backfillCompleted
        self.incrementalPending = incrementalPending
        self.lastSyncAt = lastSyncAt
        self.lastSyncMode = lastSyncMode
        self.authRequired = authRequired
        self.lastError = lastError
    }
}

public struct NativeVaultImportStatusCounts: Codable, Equatable, Hashable, Sendable {
    public var pending: Int
    public var approved: Int
    public var imported: Int
    public var skipped: Int
    public var deletedUpstream: Int

    public init(
        pending: Int = 0,
        approved: Int = 0,
        imported: Int = 0,
        skipped: Int = 0,
        deletedUpstream: Int = 0
    ) {
        self.pending = pending
        self.approved = approved
        self.imported = imported
        self.skipped = skipped
        self.deletedUpstream = deletedUpstream
    }

    enum CodingKeys: String, CodingKey {
        case pending, approved, imported, skipped
        case deletedUpstream = "deleted_upstream"
    }
}

public struct NativeVaultImportsList: Equatable, Sendable {
    public let vaultId: String
    public let total: Int
    public let limit: Int
    public let offset: Int
    public let hasMore: Bool
    public let items: [NativeVaultImportItem]
    public let byStatus: NativeVaultImportStatusCounts
    public let byCollection: [String: Int]
    public let byCategory: [String: Int]
    public let cursors: [NativeVaultImportCursor]

    public init(
        vaultId: String,
        total: Int,
        limit: Int,
        offset: Int,
        hasMore: Bool,
        items: [NativeVaultImportItem],
        byStatus: NativeVaultImportStatusCounts = NativeVaultImportStatusCounts(),
        byCollection: [String: Int] = [:],
        byCategory: [String: Int] = [:],
        cursors: [NativeVaultImportCursor] = []
    ) {
        self.vaultId = vaultId
        self.total = total
        self.limit = limit
        self.offset = offset
        self.hasMore = hasMore
        self.items = items
        self.byStatus = byStatus
        self.byCollection = byCollection
        self.byCategory = byCategory
        self.cursors = cursors
    }
}

public struct NativeVaultImportRefusal: Equatable, Hashable, Sendable {
    public let id: String
    public let reason: NativeVaultImportRefusalReason
    public let message: String

    public init(id: String, reason: NativeVaultImportRefusalReason, message: String) {
        self.id = id
        self.reason = reason
        self.message = message
    }
}

public struct NativeVaultImportBatchResult: Equatable, Sendable {
    public let vaultId: String
    public let updatedCount: Int
    public let updated: [String]
    public let refused: [NativeVaultImportRefusal]

    public init(
        vaultId: String,
        updatedCount: Int,
        updated: [String] = [],
        refused: [NativeVaultImportRefusal] = []
    ) {
        self.vaultId = vaultId
        self.updatedCount = updatedCount
        self.updated = updated
        self.refused = refused
    }
}

public struct NativeVaultImportSyncResult: Equatable, Sendable {
    public let ok: Bool
    public let sourceId: String
    public let insertedCount: Int
    public let refilledCount: Int
    public let dedupedCount: Int
    public let authRequired: Bool
    public let error: String?

    public init(
        ok: Bool,
        sourceId: String,
        insertedCount: Int,
        refilledCount: Int = 0,
        dedupedCount: Int = 0,
        authRequired: Bool = false,
        error: String? = nil
    ) {
        self.ok = ok
        self.sourceId = sourceId
        self.insertedCount = insertedCount
        self.refilledCount = refilledCount
        self.dedupedCount = dedupedCount
        self.authRequired = authRequired
        self.error = error
    }
}

public struct NativeVaultImportClassifyResult: Equatable, Sendable {
    public let model: String?
    public let attemptedCount: Int
    public let classifiedCount: Int
    public let fallbackCount: Int
    public let skippedCount: Int
    public let errors: [String]

    public init(
        model: String?,
        attemptedCount: Int,
        classifiedCount: Int,
        fallbackCount: Int = 0,
        skippedCount: Int = 0,
        errors: [String] = []
    ) {
        self.model = model
        self.attemptedCount = attemptedCount
        self.classifiedCount = classifiedCount
        self.fallbackCount = fallbackCount
        self.skippedCount = skippedCount
        self.errors = errors
    }
}

public enum NativeVaultImportJobStatus: String, Codable, Equatable, Hashable, Sendable {
    case running
    case completed
    case failed
}

public struct NativeVaultImportJobError: Equatable, Hashable, Sendable {
    public let itemId: String
    public let message: String

    public init(itemId: String, message: String) {
        self.itemId = itemId
        self.message = message
    }
}

public struct NativeVaultImportJobProgress: Equatable, Sendable {
    public let jobId: String
    public let vaultId: String
    public let status: NativeVaultImportJobStatus
    public let total: Int
    public let processed: Int
    public let succeeded: Int
    public let failed: Int
    public let skipped: Int
    public let downloadedImages: Int
    public let reusedImages: Int
    public let missingImages: Int
    public let landedPaths: [String]
    public let errors: [NativeVaultImportJobError]
    public let commitShas: [String]

    public init(
        jobId: String,
        vaultId: String,
        status: NativeVaultImportJobStatus,
        total: Int,
        processed: Int = 0,
        succeeded: Int = 0,
        failed: Int = 0,
        skipped: Int = 0,
        downloadedImages: Int = 0,
        reusedImages: Int = 0,
        missingImages: Int = 0,
        landedPaths: [String] = [],
        errors: [NativeVaultImportJobError] = [],
        commitShas: [String] = []
    ) {
        self.jobId = jobId
        self.vaultId = vaultId
        self.status = status
        self.total = max(0, total)
        self.processed = max(0, processed)
        self.succeeded = max(0, succeeded)
        self.failed = max(0, failed)
        self.skipped = max(0, skipped)
        self.downloadedImages = max(0, downloadedImages)
        self.reusedImages = max(0, reusedImages)
        self.missingImages = max(0, missingImages)
        self.landedPaths = landedPaths
        self.errors = errors
        self.commitShas = commitShas
    }

    public var fractionComplete: Double {
        guard total > 0 else { return status == .completed ? 1.0 : 0.0 }
        return min(1.0, max(0.0, Double(processed) / Double(total)))
    }
}

// MARK: - Batch State Transition Validator (Matches packages/protocol/src/notes.ts)

public struct NativeImportBatchPatch: Equatable, Sendable {
    public let ids: [String]
    public let status: NativeVaultImportBatchStatus?
    public let chosenCategory: String?
    public let clearChosenCategory: Bool
    public let restore: Bool

    public init(
        ids: [String],
        status: NativeVaultImportBatchStatus? = nil,
        chosenCategory: String? = nil,
        clearChosenCategory: Bool = false,
        restore: Bool = false
    ) {
        self.ids = ids
        self.status = status
        self.chosenCategory = chosenCategory
        self.clearChosenCategory = clearChosenCategory
        self.restore = restore
    }
}

public enum NativeImportTriageTransitionValidator {
    /// Validates a batch patch request against `BatchUpdateVaultImportsRequest.superRefine`.
    public static func validateBatchPatch(_ patch: NativeImportBatchPatch) -> String? {
        if patch.ids.isEmpty {
            return "Select at least one import item."
        }
        if patch.ids.count > 500 {
            return "Batch update exceeds 500 items."
        }
        if patch.status == nil && patch.chosenCategory == nil && !patch.clearChosenCategory && !patch.restore {
            return "Specify a status, category, or restore action."
        }
        if patch.restore, let status = patch.status, status != .pending {
            return "Restoring a purged item can only transition it back to pending."
        }
        if patch.chosenCategory?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "skip",
           patch.status == .approved {
            return "Cannot approve an item whose chosen category is \"skip\"."
        }
        if let cat = patch.chosenCategory?.trimmingCharacters(in: .whitespacesAndNewlines),
           cat.count > 80 {
            return "Category name must be 80 characters or fewer."
        }
        return nil
    }

    /// Evaluates whether `item` can legally transition under `patch`, returning a
    /// refusal matching server semantics when forbidden.
    public static func evaluateTransition(
        item: NativeVaultImportItem,
        patch: NativeImportBatchPatch
    ) -> NativeVaultImportRefusal? {
        switch item.status {
        case .imported:
            return NativeVaultImportRefusal(
                id: item.id,
                reason: .alreadyImported,
                message: "Item has already been materialized into the vault."
            )
        case .deletedUpstream:
            return NativeVaultImportRefusal(
                id: item.id,
                reason: .deletedUpstream,
                message: "Item was deleted upstream and cannot be approved."
            )
        case .skipped:
            if !item.hasRawHtml && !patch.restore {
                if patch.status == .approved || patch.status == .pending {
                    return NativeVaultImportRefusal(
                        id: item.id,
                        reason: .contentPurged,
                        message: "Skipped item content was purged; restore it to pending for re-sync first."
                    )
                }
            }
            return nil
        case .pending, .approved:
            if patch.status == .approved && item.chosenCategory == "skip" && patch.chosenCategory == nil && !patch.clearChosenCategory {
                return NativeVaultImportRefusal(
                    id: item.id,
                    reason: .invalidTransition,
                    message: "Re-target away from \"skip\" before approving."
                )
            }
            return nil
        }
    }
}

// MARK: - Request Builder (Existing /api/notes/vaults/:id/imports* Endpoints)

public enum NativeImportTriageRequestBuilder {
    public static func listImportsRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        status: NativeVaultImportStatusFilter = .pending,
        category: String? = nil,
        searchQuery: String? = nil,
        limit: Int = 100,
        offset: Int = 0,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        var queryItems: [String] = [
            "status=\(AttentionInboxRequestBuilder.encodeQueryValue(status.rawValue))",
            "limit=\(max(1, min(200, limit)))",
            "offset=\(max(0, offset))",
        ]
        if let cat = category?.trimmingCharacters(in: .whitespacesAndNewlines), !cat.isEmpty {
            queryItems.append("category=\(AttentionInboxRequestBuilder.encodeQueryValue(cat))")
        }
        if let q = searchQuery?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
            queryItems.append("q=\(AttentionInboxRequestBuilder.encodeQueryValue(String(q.prefix(200))))")
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let path = "\(prefix)/api/notes/vaults/\(encVault)/imports?\(queryItems.joined(separator: "&"))"
        return makeRequest(baseURL: normalized, path: path, method: "GET", bodyData: nil, cookieHeader: cookieHeader)
    }

    public static func syncRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        sourceID: String,
        mode: NativeVaultImportSyncMode = .incremental,
        cookieHeader: String
    ) -> URLRequest? {
        let trimmedSource = sourceID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              !trimmedSource.isEmpty,
              trimmedSource.count <= 120,
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        struct SyncBody: Encodable {
            let sourceId: String
            let mode: String
        }
        guard let body = try? JSONEncoder().encode(SyncBody(sourceId: trimmedSource, mode: mode.rawValue)) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeRequest(
            baseURL: normalized,
            path: "\(prefix)/api/notes/vaults/\(encVault)/imports/sync",
            method: "POST",
            bodyData: body,
            cookieHeader: cookieHeader,
            timeout: 45
        )
    }

    public static func batchUpdateRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        patch: NativeImportBatchPatch,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeImportTriageTransitionValidator.validateBatchPatch(patch) == nil,
              OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }

        struct BatchBody: Encodable {
            let ids: [String]
            let status: String?
            let chosenCategory: String?
            let includeNullCategory: Bool
            let restore: Bool?

            enum CodingKeys: String, CodingKey {
                case ids, status, chosenCategory, restore
            }

            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(ids, forKey: .ids)
                if let status { try c.encode(status, forKey: .status) }
                if includeNullCategory {
                    try c.encodeNil(forKey: .chosenCategory)
                } else if let chosenCategory {
                    try c.encode(chosenCategory, forKey: .chosenCategory)
                }
                if let restore { try c.encode(restore, forKey: .restore) }
            }
        }

        let trimmedCat = patch.chosenCategory?.trimmingCharacters(in: .whitespacesAndNewlines)
        let bodyObj = BatchBody(
            ids: patch.ids,
            status: patch.status?.rawValue,
            chosenCategory: (trimmedCat?.isEmpty == false) ? trimmedCat : nil,
            includeNullCategory: patch.clearChosenCategory,
            restore: patch.restore ? true : nil
        )
        guard let body = try? JSONEncoder().encode(bodyObj) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeRequest(
            baseURL: normalized,
            path: "\(prefix)/api/notes/vaults/\(encVault)/imports/batch",
            method: "PATCH",
            bodyData: body,
            cookieHeader: cookieHeader
        )
    }

    public static func classifyRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        ids: [String]? = nil,
        onlyUnclassified: Bool = true,
        maxItems: Int = 50,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        struct ClassifyBody: Encodable {
            let ids: [String]?
            let onlyUnclassified: Bool
            let maxItems: Int
        }
        let boundedIDs = ids.flatMap { $0.isEmpty ? nil : Array($0.prefix(250)) }
        guard let body = try? JSONEncoder().encode(
            ClassifyBody(
                ids: boundedIDs,
                onlyUnclassified: onlyUnclassified,
                maxItems: max(1, min(250, maxItems))
            )
        ) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeRequest(
            baseURL: normalized,
            path: "\(prefix)/api/notes/vaults/\(encVault)/imports/classify",
            method: "POST",
            bodyData: body,
            cookieHeader: cookieHeader,
            timeout: 60
        )
    }

    public static func materializeRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        itemIds: [String]? = nil,
        batchSize: Int = 50,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        struct MaterializeBody: Encodable {
            let itemIds: [String]?
            let batchSize: Int
        }
        let boundedIDs = itemIds.flatMap { $0.isEmpty ? nil : Array($0.prefix(500)) }
        guard let body = try? JSONEncoder().encode(
            MaterializeBody(itemIds: boundedIDs, batchSize: max(1, min(200, batchSize)))
        ) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeRequest(
            baseURL: normalized,
            path: "\(prefix)/api/notes/vaults/\(encVault)/imports/materialize",
            method: "POST",
            bodyData: body,
            cookieHeader: cookieHeader
        )
    }

    public static func jobProgressRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        jobID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              OfflineNoteRequestValidator.isValidOpaqueID(jobID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let encJob = AttentionInboxRequestBuilder.encodeSegment(jobID)
        return makeRequest(
            baseURL: normalized,
            path: "\(prefix)/api/notes/vaults/\(encVault)/imports/jobs/\(encJob)",
            method: "GET",
            bodyData: nil,
            cookieHeader: cookieHeader
        )
    }

    private static func makeRequest(
        baseURL: String,
        path: String,
        method: String,
        bodyData: Data?,
        cookieHeader: String,
        timeout: TimeInterval = 20
    ) -> URLRequest? {
        guard let url = URL(string: "\(baseURL)\(path)") else { return nil }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = method
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        if let bodyData {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = bodyData
        }
        return req
    }
}

// MARK: - Service Protocol & Concrete Client

public protocol NativeImportTriageService: Sendable {
    func listImports(
        profile: ServerProfile,
        vaultID: String,
        status: NativeVaultImportStatusFilter,
        category: String?,
        searchQuery: String?,
        hostID: String?
    ) async throws -> NativeVaultImportsList

    func syncSource(
        profile: ServerProfile,
        vaultID: String,
        sourceID: String,
        mode: NativeVaultImportSyncMode,
        hostID: String?
    ) async throws -> NativeVaultImportSyncResult

    func batchUpdate(
        profile: ServerProfile,
        vaultID: String,
        patch: NativeImportBatchPatch,
        hostID: String?
    ) async throws -> NativeVaultImportBatchResult

    func classifyPending(
        profile: ServerProfile,
        vaultID: String,
        ids: [String]?,
        hostID: String?
    ) async throws -> NativeVaultImportClassifyResult

    func startMaterialize(
        profile: ServerProfile,
        vaultID: String,
        itemIds: [String]?,
        hostID: String?
    ) async throws -> NativeVaultImportJobProgress

    func getJobProgress(
        profile: ServerProfile,
        vaultID: String,
        jobID: String,
        hostID: String?
    ) async throws -> NativeVaultImportJobProgress
}

private struct ImportItemDTO: Decodable {
    let id: String
    let vaultId: String
    let sourceId: String
    let externalId: String?
    let canonicalUrl: String?
    let collectionName: String?
    let itemType: String?
    let title: String?
    let author: String?
    let voteupCount: Int?
    let publishedAt: String?
    let excerpt: String?
    let outboundUrls: [String]?
    let outboundHosts: [String]?
    let status: String
    let proposedCategory: String?
    let chosenCategory: String?
    let confidence: Double?
    let reason: String?
    let landedPath: String?
    let hasRawHtml: Bool?
    let needsRefetch: Bool?
    let createdAt: Int64?
    let updatedAt: Int64?
}

private struct ImportCursorDTO: Decodable {
    let vaultId: String
    let sourceId: String
    let backfillCompleted: Bool?
    let incrementalPending: Bool?
    let lastSyncAt: Int64?
    let lastSyncMode: String?
    let authRequired: Bool?
    let lastError: String?
}

private struct ListImportsResponseDTO: Decodable {
    let vaultId: String
    let total: Int
    let limit: Int
    let offset: Int
    let hasMore: Bool
    let items: [ImportItemDTO]
    let byStatus: NativeVaultImportStatusCounts?
    let byCollection: [String: Int]?
    let byCategory: [String: Int]?
    let cursors: [ImportCursorDTO]?
}

private struct SyncImportsResponseDTO: Decodable {
    let ok: Bool
    let sourceId: String
    let insertedCount: Int?
    let refilledCount: Int?
    let dedupedCount: Int?
    let authRequired: Bool?
    let error: String?
}

private struct BatchRefusalDTO: Decodable {
    let id: String
    let reason: String
    let message: String
}

private struct BatchImportsResponseDTO: Decodable {
    let ok: Bool
    let vaultId: String
    let updatedCount: Int
    let updated: [String]?
    let refused: [BatchRefusalDTO]?
}

private struct ClassifyImportsResponseDTO: Decodable {
    let ok: Bool
    let model: String?
    let attemptedCount: Int?
    let classifiedCount: Int?
    let fallbackCount: Int?
    let skippedCount: Int?
    let errors: [String]?
}

private struct MaterializeStartResponseDTO: Decodable {
    let ok: Bool
    let vaultId: String
    let jobId: String
    let total: Int
    let status: String
}

private struct JobErrorDTO: Decodable {
    let itemId: String
    let message: String
}

private struct JobProgressResponseDTO: Decodable {
    let jobId: String
    let vaultId: String
    let status: String
    let total: Int
    let processed: Int
    let succeeded: Int
    let failed: Int
    let skipped: Int?
    let downloadedImages: Int?
    let reusedImages: Int?
    let missingImages: Int?
    let landedPaths: [String]?
    let errors: [JobErrorDTO]?
    let commitShas: [String]?
}

private struct ImportErrorEnvelopeDTO: Decodable {
    struct Inner: Decodable {
        let code: String?
        let message: String?
    }
    let error: Inner?
}

public struct NativeImportTriageClient: NativeImportTriageService, Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func listImports(
        profile: ServerProfile,
        vaultID: String,
        status: NativeVaultImportStatusFilter,
        category: String?,
        searchQuery: String?,
        hostID: String?
    ) async throws -> NativeVaultImportsList {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeImportTriageRequestBuilder.listImportsRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            status: status,
            category: category,
            searchQuery: searchQuery,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        let dto = try decode(ListImportsResponseDTO.self, from: data)
        let items = dto.items.compactMap { row -> NativeVaultImportItem? in
            guard let itemStatus = NativeVaultImportItemStatus(rawValue: row.status) else { return nil }
            return NativeVaultImportItem(
                id: row.id,
                vaultId: row.vaultId,
                sourceId: row.sourceId,
                externalId: row.externalId ?? "",
                canonicalUrl: row.canonicalUrl ?? "",
                collectionName: row.collectionName ?? "",
                itemType: row.itemType ?? "article",
                title: row.title ?? "Untitled import",
                author: row.author ?? "",
                voteupCount: row.voteupCount,
                publishedAt: row.publishedAt,
                excerpt: row.excerpt ?? "",
                outboundUrls: row.outboundUrls ?? [],
                outboundHosts: row.outboundHosts ?? [],
                status: itemStatus,
                proposedCategory: row.proposedCategory,
                chosenCategory: row.chosenCategory,
                confidence: row.confidence,
                reason: row.reason,
                landedPath: row.landedPath,
                hasRawHtml: row.hasRawHtml ?? true,
                needsRefetch: row.needsRefetch ?? false,
                createdAt: row.createdAt ?? 0,
                updatedAt: row.updatedAt ?? 0
            )
        }
        let cursors = (dto.cursors ?? []).map { c in
            NativeVaultImportCursor(
                vaultId: c.vaultId,
                sourceId: c.sourceId,
                backfillCompleted: c.backfillCompleted ?? false,
                incrementalPending: c.incrementalPending ?? false,
                lastSyncAt: c.lastSyncAt,
                lastSyncMode: c.lastSyncMode.flatMap(NativeVaultImportSyncMode.init(rawValue:)),
                authRequired: c.authRequired ?? false,
                lastError: c.lastError
            )
        }
        return NativeVaultImportsList(
            vaultId: dto.vaultId,
            total: dto.total,
            limit: dto.limit,
            offset: dto.offset,
            hasMore: dto.hasMore,
            items: items,
            byStatus: dto.byStatus ?? NativeVaultImportStatusCounts(),
            byCollection: dto.byCollection ?? [:],
            byCategory: dto.byCategory ?? [:],
            cursors: cursors
        )
    }

    public func syncSource(
        profile: ServerProfile,
        vaultID: String,
        sourceID: String,
        mode: NativeVaultImportSyncMode,
        hostID: String?
    ) async throws -> NativeVaultImportSyncResult {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeImportTriageRequestBuilder.syncRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            sourceID: sourceID,
            mode: mode,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.serverError(statusCode: 400, message: "Invalid sync source.")
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        let dto = try decode(SyncImportsResponseDTO.self, from: data)
        return NativeVaultImportSyncResult(
            ok: dto.ok,
            sourceId: dto.sourceId,
            insertedCount: dto.insertedCount ?? 0,
            refilledCount: dto.refilledCount ?? 0,
            dedupedCount: dto.dedupedCount ?? 0,
            authRequired: dto.authRequired ?? false,
            error: dto.error
        )
    }

    public func batchUpdate(
        profile: ServerProfile,
        vaultID: String,
        patch: NativeImportBatchPatch,
        hostID: String?
    ) async throws -> NativeVaultImportBatchResult {
        if let err = NativeImportTriageTransitionValidator.validateBatchPatch(patch) {
            throw NativeNotesError.serverError(statusCode: 400, message: err)
        }
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeImportTriageRequestBuilder.batchUpdateRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            patch: patch,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.serverError(statusCode: 400, message: "Invalid batch triage payload.")
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        let dto = try decode(BatchImportsResponseDTO.self, from: data)
        let refused = (dto.refused ?? []).map { r in
            NativeVaultImportRefusal(
                id: r.id,
                reason: NativeVaultImportRefusalReason(rawValue: r.reason) ?? .invalidTransition,
                message: r.message
            )
        }
        return NativeVaultImportBatchResult(
            vaultId: dto.vaultId,
            updatedCount: dto.updatedCount,
            updated: dto.updated ?? [],
            refused: refused
        )
    }

    public func classifyPending(
        profile: ServerProfile,
        vaultID: String,
        ids: [String]?,
        hostID: String?
    ) async throws -> NativeVaultImportClassifyResult {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeImportTriageRequestBuilder.classifyRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            ids: ids,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        let dto = try decode(ClassifyImportsResponseDTO.self, from: data)
        return NativeVaultImportClassifyResult(
            model: dto.model,
            attemptedCount: dto.attemptedCount ?? 0,
            classifiedCount: dto.classifiedCount ?? 0,
            fallbackCount: dto.fallbackCount ?? 0,
            skippedCount: dto.skippedCount ?? 0,
            errors: dto.errors ?? []
        )
    }

    public func startMaterialize(
        profile: ServerProfile,
        vaultID: String,
        itemIds: [String]?,
        hostID: String?
    ) async throws -> NativeVaultImportJobProgress {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeImportTriageRequestBuilder.materializeRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            itemIds: itemIds,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        let dto = try decode(MaterializeStartResponseDTO.self, from: data)
        return NativeVaultImportJobProgress(
            jobId: dto.jobId,
            vaultId: dto.vaultId,
            status: NativeVaultImportJobStatus(rawValue: dto.status) ?? .running,
            total: dto.total
        )
    }

    public func getJobProgress(
        profile: ServerProfile,
        vaultID: String,
        jobID: String,
        hostID: String?
    ) async throws -> NativeVaultImportJobProgress {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeImportTriageRequestBuilder.jobProgressRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            jobID: jobID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        let dto = try decode(JobProgressResponseDTO.self, from: data)
        return NativeVaultImportJobProgress(
            jobId: dto.jobId,
            vaultId: dto.vaultId,
            status: NativeVaultImportJobStatus(rawValue: dto.status) ?? .running,
            total: dto.total,
            processed: dto.processed,
            succeeded: dto.succeeded,
            failed: dto.failed,
            skipped: dto.skipped ?? 0,
            downloadedImages: dto.downloadedImages ?? 0,
            reusedImages: dto.reusedImages ?? 0,
            missingImages: dto.missingImages ?? 0,
            landedPaths: dto.landedPaths ?? [],
            errors: (dto.errors ?? []).map { NativeVaultImportJobError(itemId: $0.itemId, message: $0.message) },
            commitShas: dto.commitShas ?? []
        )
    }

    private func authContext(for profile: ServerProfile) async throws -> (OriginGuard, String) {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            throw NativeNotesError.notConfigured
        }
        guard let cookie = await cookieProvider.cookieHeader(for: baseURL),
              !cookie.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw NativeNotesError.unauthorized
        }
        return (originGuard, cookie)
    }

    private func perform(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.data(for: request, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            switch err {
            case .crossOriginRedirectRefused:
                throw NativeNotesError.crossOriginRedirectRefused
            case .signedOut:
                throw NativeNotesError.unauthorized
            default:
                throw NativeNotesError.offline(err.localizedDescription)
            }
        } catch {
            throw NativeNotesError.offline(error.localizedDescription)
        }
    }

    private func checkStatus(_ statusCode: Int, data: Data) throws {
        if statusCode == 401 || statusCode == 403 {
            throw NativeNotesError.unauthorized
        }
        guard (200...299).contains(statusCode) else {
            let env = try? JSONDecoder().decode(ImportErrorEnvelopeDTO.self, from: data)
            throw NativeNotesError.serverError(
                statusCode: statusCode,
                message: env?.error?.message ?? "Import triage request failed (HTTP \(statusCode))."
            )
        }
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw NativeNotesError.decodingError("Unexpected import triage response format.")
        }
    }
}

// MARK: - Strictly Memory-Only Knowledge Studio Import Triage Store

@MainActor
public final class NativeImportTriageStore: ObservableObject {
    @Published public private(set) var vaultID: String?
    @Published public private(set) var vaultName: String?
    @Published public private(set) var hostID: String?
    @Published public private(set) var items: [NativeVaultImportItem] = []
    @Published public private(set) var totalCount: Int = 0
    @Published public private(set) var statusCounts: NativeVaultImportStatusCounts = NativeVaultImportStatusCounts()
    @Published public private(set) var byCategory: [String: Int] = [:]
    @Published public private(set) var cursors: [NativeVaultImportCursor] = []

    @Published public var statusFilter: NativeVaultImportStatusFilter = .pending
    @Published public var categoryFilter: String?
    @Published public var searchQuery: String = ""

    @Published public private(set) var isLoading: Bool = false
    @Published public private(set) var isSyncing: Bool = false
    @Published public private(set) var isClassifying: Bool = false
    @Published public private(set) var isMutating: Bool = false
    @Published public private(set) var activeJob: NativeVaultImportJobProgress?
    @Published public private(set) var lastRefusals: [NativeVaultImportRefusal] = []
    @Published public private(set) var statusMessage: String?
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var isAuthenticated: Bool = true

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeImportTriageService
    private let pollIntervalNanoseconds: UInt64
    private var stateGeneration: UInt64 = 0
    private var jobPollTask: Task<Void, Never>?

    public init(
        service: NativeImportTriageService,
        pollIntervalNanoseconds: UInt64 = 1_000_000_000
    ) {
        self.service = service
        self.pollIntervalNanoseconds = pollIntervalNanoseconds
    }

    public var knownCategories: [String] {
        var set = Set(byCategory.keys)
        for item in items {
            if let cat = item.effectiveCategory { set.insert(cat) }
        }
        return set.filter { !$0.isEmpty }.sorted()
    }

    public var deckItems: [NativeVaultImportItem] {
        guard !isLocked else { return [] }
        return items.filter { $0.isMutable }
    }

    // MARK: - Lifecycle & App Lock Wipes

    public func clearAll() {
        stateGeneration &+= 1
        jobPollTask?.cancel()
        jobPollTask = nil
        vaultID = nil
        vaultName = nil
        hostID = nil
        items = []
        totalCount = 0
        statusCounts = NativeVaultImportStatusCounts()
        byCategory = [:]
        cursors = []
        categoryFilter = nil
        searchQuery = ""
        isLoading = false
        isSyncing = false
        isClassifying = false
        isMutating = false
        activeJob = nil
        lastRefusals = []
        statusMessage = nil
        errorMessage = nil
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        isAuthenticated = authenticated
        if !authenticated {
            clearAll()
        }
    }

    public func handleServerSwitched() {
        clearAll()
    }

    public func handleServerDeleted() {
        clearAll()
    }

    // MARK: - Load & Triage Actions

    public func load(
        profile: ServerProfile?,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        preserveErrorMessage: Bool = false
    ) async {
        guard AppLockPolicy.allowsImportTriagePresentation(isLocked: isLocked),
              isAuthenticated,
              let profile else {
            clearAll()
            return
        }

        let startGen = stateGeneration
        if self.vaultID != vaultID || self.hostID != hostID {
            items = []
            activeJob = nil
            jobPollTask?.cancel()
            jobPollTask = nil
        }
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        isLoading = true
        if !preserveErrorMessage {
            errorMessage = nil
        }

        do {
            let list = try await service.listImports(
                profile: profile,
                vaultID: vaultID,
                status: statusFilter,
                category: categoryFilter,
                searchQuery: searchQuery.isEmpty ? nil : searchQuery,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == startGen else { return }
            items = list.items
            totalCount = list.total
            statusCounts = list.byStatus
            byCategory = list.byCategory
            cursors = list.cursors
            isLoading = false
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoading = false
            errorMessage = error.localizedDescription
        }
    }

    public func refresh(
        profile: ServerProfile?,
        preserveErrorMessage: Bool = false
    ) async {
        guard let vaultID, let vaultName else { return }
        await load(
            profile: profile,
            vaultID: vaultID,
            vaultName: vaultName,
            hostID: hostID,
            preserveErrorMessage: preserveErrorMessage
        )
    }

    @discardableResult
    public func acceptItem(
        _ item: NativeVaultImportItem,
        categoryOverride: String? = nil,
        profile: ServerProfile?
    ) async -> NativeVaultImportBatchResult? {
        let patch = NativeImportBatchPatch(
            ids: [item.id],
            status: .approved,
            chosenCategory: categoryOverride
        )
        return await applyBatch(patch: patch, profile: profile, successLabel: "Approved \"\(item.title)\".")
    }

    @discardableResult
    public func skipItem(
        _ item: NativeVaultImportItem,
        profile: ServerProfile?
    ) async -> NativeVaultImportBatchResult? {
        let patch = NativeImportBatchPatch(ids: [item.id], status: .skipped)
        return await applyBatch(patch: patch, profile: profile, successLabel: "Skipped \"\(item.title)\".")
    }

    @discardableResult
    public func retargetItem(
        _ item: NativeVaultImportItem,
        chosenCategory: String?,
        profile: ServerProfile?
    ) async -> NativeVaultImportBatchResult? {
        let trimmed = chosenCategory?.trimmingCharacters(in: .whitespacesAndNewlines)
        let patch = NativeImportBatchPatch(
            ids: [item.id],
            chosenCategory: (trimmed?.isEmpty == false) ? trimmed : nil,
            clearChosenCategory: trimmed == nil || trimmed?.isEmpty == true
        )
        let label = (trimmed?.isEmpty == false)
            ? "Retargeted to \(trimmed!)."
            : "Cleared category override."
        return await applyBatch(patch: patch, profile: profile, successLabel: label)
    }

    @discardableResult
    public func restoreItem(
        _ item: NativeVaultImportItem,
        profile: ServerProfile?
    ) async -> NativeVaultImportBatchResult? {
        let patch = NativeImportBatchPatch(ids: [item.id], status: .pending, restore: true)
        return await applyBatch(patch: patch, profile: profile, successLabel: "Restored \"\(item.title)\" to pending.")
    }

    @discardableResult
    public func applyBatch(
        patch: NativeImportBatchPatch,
        profile: ServerProfile?,
        successLabel: String? = nil
    ) async -> NativeVaultImportBatchResult? {
        guard AppLockPolicy.allowsImportTriageMutation(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vaultID else {
            return nil
        }

        if let validationError = NativeImportTriageTransitionValidator.validateBatchPatch(patch) {
            errorMessage = validationError
            return nil
        }

        // Pre-validate items currently loaded in memory to surface refusals immediately.
        var localRefusals: [NativeVaultImportRefusal] = []
        var validIDs: [String] = []
        for id in patch.ids {
            if let existing = items.first(where: { $0.id == id }),
               let refusal = NativeImportTriageTransitionValidator.evaluateTransition(item: existing, patch: patch) {
                localRefusals.append(refusal)
            } else {
                validIDs.append(id)
            }
        }
        if validIDs.isEmpty {
            lastRefusals = localRefusals
            errorMessage = localRefusals.first?.message ?? "No items could be updated."
            return NativeVaultImportBatchResult(
                vaultId: vaultID,
                updatedCount: 0,
                updated: [],
                refused: localRefusals
            )
        }

        let effectivePatch = NativeImportBatchPatch(
            ids: validIDs,
            status: patch.status,
            chosenCategory: patch.chosenCategory,
            clearChosenCategory: patch.clearChosenCategory,
            restore: patch.restore
        )

        let startGen = stateGeneration
        isMutating = true
        errorMessage = nil
        statusMessage = nil

        do {
            let result = try await service.batchUpdate(
                profile: profile,
                vaultID: vaultID,
                patch: effectivePatch,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            isMutating = false
            lastRefusals = localRefusals + result.refused
            applyLocalBatchSuccess(result: result, patch: effectivePatch)
            if result.updatedCount > 0 {
                statusMessage = successLabel ?? "Updated \(result.updatedCount) item(s)."
            } else if let firstRefusal = lastRefusals.first {
                errorMessage = firstRefusal.message
            }
            return NativeVaultImportBatchResult(
                vaultId: result.vaultId,
                updatedCount: result.updatedCount,
                updated: result.updated,
                refused: lastRefusals
            )
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            isMutating = false
            errorMessage = error.localizedDescription
            return nil
        }
    }

    public func syncSource(
        sourceID: String,
        mode: NativeVaultImportSyncMode = .incremental,
        profile: ServerProfile?
    ) async {
        guard AppLockPolicy.allowsImportTriageMutation(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vaultID else {
            return
        }
        let startGen = stateGeneration
        isSyncing = true
        errorMessage = nil
        statusMessage = nil

        do {
            let res = try await service.syncSource(
                profile: profile,
                vaultID: vaultID,
                sourceID: sourceID,
                mode: mode,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == startGen else { return }
            isSyncing = false
            if res.authRequired {
                errorMessage = "Source \"\(sourceID)\" requires authentication in Full Web View."
            } else if let err = res.error, !err.isEmpty {
                errorMessage = err
            } else {
                statusMessage = "Synced \(sourceID): \(res.insertedCount) new, \(res.dedupedCount) existing."
            }
            await refresh(profile: profile, preserveErrorMessage: errorMessage != nil)
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isSyncing = false
            errorMessage = error.localizedDescription
        }
    }

    public func classifyPending(profile: ServerProfile?) async {
        guard AppLockPolicy.allowsImportTriageMutation(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vaultID else {
            return
        }
        let startGen = stateGeneration
        isClassifying = true
        errorMessage = nil
        statusMessage = nil

        do {
            let res = try await service.classifyPending(
                profile: profile,
                vaultID: vaultID,
                ids: nil,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == startGen else { return }
            isClassifying = false
            statusMessage = "Classified \(res.classifiedCount) of \(res.attemptedCount) pending item(s)."
            if let firstErr = res.errors.first {
                errorMessage = firstErr
            }
            await refresh(profile: profile, preserveErrorMessage: errorMessage != nil)
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isClassifying = false
            errorMessage = error.localizedDescription
        }
    }

    public func startMaterialize(
        itemIds: [String]? = nil,
        profile: ServerProfile?
    ) async {
        guard AppLockPolicy.allowsImportTriageMutation(isLocked: isLocked),
              isAuthenticated,
              let profile,
              let vaultID else {
            return
        }
        let startGen = stateGeneration
        errorMessage = nil
        statusMessage = nil

        do {
            let job = try await service.startMaterialize(
                profile: profile,
                vaultID: vaultID,
                itemIds: itemIds,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == startGen else { return }
            activeJob = job
            if job.status == .running {
                statusMessage = "Materializing \(job.total) approved item(s)…"
                startPollingJob(jobID: job.jobId, vaultID: vaultID, hostID: hostID, profile: profile, startGen: startGen)
            } else {
                statusMessage = job.total == 0
                    ? "No approved items ready to materialize."
                    : "Materialized \(job.succeeded) item(s)."
                await refresh(profile: profile)
            }
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            errorMessage = error.localizedDescription
        }
    }

    private func startPollingJob(
        jobID: String,
        vaultID: String,
        hostID: String?,
        profile: ServerProfile,
        startGen: UInt64
    ) {
        jobPollTask?.cancel()
        jobPollTask = Task { @MainActor [weak self] in
            guard let self else { return }
            for _ in 0..<180 {
                try? await Task.sleep(nanoseconds: self.pollIntervalNanoseconds)
                guard !Task.isCancelled, !self.isLocked, self.stateGeneration == startGen else { return }
                do {
                    let progress = try await self.service.getJobProgress(
                        profile: profile,
                        vaultID: vaultID,
                        jobID: jobID,
                        hostID: hostID
                    )
                    guard !Task.isCancelled, !self.isLocked, self.stateGeneration == startGen else { return }
                    self.activeJob = progress
                    if progress.status != .running {
                        if progress.status == .completed {
                            self.statusMessage = "Materialized \(progress.succeeded) note(s) into vault."
                        } else {
                            self.errorMessage = progress.errors.first?.message ?? "Materialization job failed."
                        }
                        await self.refresh(profile: profile, preserveErrorMessage: self.errorMessage != nil)
                        return
                    }
                } catch {
                    guard !Task.isCancelled, !self.isLocked, self.stateGeneration == startGen else { return }
                    self.errorMessage = error.localizedDescription
                    return
                }
            }
        }
    }

    private func applyLocalBatchSuccess(
        result: NativeVaultImportBatchResult,
        patch: NativeImportBatchPatch
    ) {
        let updatedSet = Set(result.updated.isEmpty ? patch.ids : result.updated)
        let newStatus: NativeVaultImportItemStatus? = patch.status.map {
            switch $0 {
            case .pending: return .pending
            case .approved: return .approved
            case .skipped: return .skipped
            }
        }

        for idx in items.indices where updatedSet.contains(items[idx].id) {
            let oldStatus = items[idx].status
            if let newStatus, newStatus != oldStatus {
                decrementCount(for: oldStatus)
                incrementCount(for: newStatus)
                items[idx].status = newStatus
            }
            if patch.clearChosenCategory {
                items[idx].chosenCategory = nil
            } else if let cat = patch.chosenCategory?.trimmingCharacters(in: .whitespacesAndNewlines), !cat.isEmpty {
                items[idx].chosenCategory = cat
            }
            if patch.restore {
                items[idx].needsRefetch = true
            }
        }

        if statusFilter != .all, let newStatus {
            let filterRaw = statusFilter.rawValue
            if newStatus.rawValue != filterRaw {
                items.removeAll { updatedSet.contains($0.id) }
            }
        }
    }

    private func decrementCount(for status: NativeVaultImportItemStatus) {
        switch status {
        case .pending: statusCounts.pending = max(0, statusCounts.pending - 1)
        case .approved: statusCounts.approved = max(0, statusCounts.approved - 1)
        case .imported: statusCounts.imported = max(0, statusCounts.imported - 1)
        case .skipped: statusCounts.skipped = max(0, statusCounts.skipped - 1)
        case .deletedUpstream: statusCounts.deletedUpstream = max(0, statusCounts.deletedUpstream - 1)
        }
    }

    private func incrementCount(for status: NativeVaultImportItemStatus) {
        switch status {
        case .pending: statusCounts.pending += 1
        case .approved: statusCounts.approved += 1
        case .imported: statusCounts.imported += 1
        case .skipped: statusCounts.skipped += 1
        case .deletedUpstream: statusCounts.deletedUpstream += 1
        }
    }
}
