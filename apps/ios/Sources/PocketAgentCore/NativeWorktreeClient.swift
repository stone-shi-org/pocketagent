import Combine
import Foundation

// MARK: - Native Git Worktree Manager Models & Client (PA-401, Foundation-only)

public enum NativeWorktreeError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case unauthorized
    case crossOriginRedirectRefused
    case invalidRequest(String)
    case branchExists(String)
    case worktreeBusy(String)
    case worktreeHasPinned(String)
    case worktreeDirty(String)
    case worktreeUnmerged(String)
    case notAWorktree(String)
    case notAGitRepo(String)
    case serverError(statusCode: Int, code: String?, message: String)
    case networkError(String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to manage git worktrees."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .unauthorized:
            return "Sign in required to manage git worktrees."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .invalidRequest(let msg):
            return msg.isEmpty ? "Invalid worktree request." : msg
        case .branchExists(let msg):
            return msg.isEmpty ? "A branch with that name already exists." : msg
        case .worktreeBusy(let msg):
            return msg.isEmpty ? "Stop live sessions running in this worktree before deleting it." : msg
        case .worktreeHasPinned(let msg):
            return msg.isEmpty ? "Unpin items in this worktree before deleting it." : msg
        case .worktreeDirty(let msg):
            return msg.isEmpty ? "Worktree has uncommitted changes. Commit or discard them first." : msg
        case .worktreeUnmerged(let msg):
            return msg.isEmpty ? "Branch has unmerged commits. Merge or delete it manually first." : msg
        case .notAWorktree(let msg):
            return msg.isEmpty ? "Only linked git worktrees can be deleted here." : msg
        case .notAGitRepo(let msg):
            return msg.isEmpty ? "Selected directory is not a git repository." : msg
        case .serverError(let status, _, let msg):
            return msg.isEmpty ? "Server returned HTTP \(status)." : msg
        case .networkError(let msg):
            return msg.isEmpty ? "Could not reach your PocketAgent server." : msg
        case .decodingError(let msg):
            return msg.isEmpty ? "Unexpected server response format." : msg
        }
    }
}

/// Working-tree git status surfaced per repository / worktree row.
public enum WorktreeGitStatus: String, Codable, Equatable, Hashable, Sendable {
    case clean
    case dirty
    case unpushed
    case unknown

    public var displayLabel: String {
        switch self {
        case .clean: return "Clean"
        case .dirty: return "Dirty"
        case .unpushed: return "Ahead / Unpushed"
        case .unknown: return "Unknown"
        }
    }
}

/// A live or mid-turn session occupying a working tree (respecting the
/// server's one-agent-per-working-tree invariant).
public struct WorktreeOccupantInfo: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let sessionID: String?
    public let title: String
    public let agentDisplayName: String
    public let isLive: Bool
    public let isBusy: Bool
    public let isSubagent: Bool
    public let awaitingApproval: Bool
    public let isPinned: Bool
    public let transport: FleetSessionTransport?

    public init(
        id: String,
        sessionID: String? = nil,
        title: String,
        agentDisplayName: String,
        isLive: Bool,
        isBusy: Bool = false,
        isSubagent: Bool = false,
        awaitingApproval: Bool = false,
        isPinned: Bool = false,
        transport: FleetSessionTransport? = nil
    ) {
        self.id = id
        self.sessionID = sessionID
        self.title = title
        self.agentDisplayName = agentDisplayName
        self.isLive = isLive
        self.isBusy = isBusy
        self.isSubagent = isSubagent
        self.awaitingApproval = awaitingApproval
        self.isPinned = isPinned
        self.transport = transport
    }
}

/// Represents either the main repository checkout or a linked `.worktrees/*` worktree.
public struct WorktreeEntryItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let cwd: String
    public let name: String
    public let workspaceLabel: String
    public let mainRepoCwd: String
    public let hostID: String?
    public let isMainCheckout: Bool
    public let gitBranch: String?
    public let gitCommit: String?
    public let gitStatus: WorktreeGitStatus
    public let aheadCount: Int?
    public let behindCount: Int?
    public let dirtyFileCount: Int?
    public let isDeletedOnDisk: Bool
    public let liveOccupants: [WorktreeOccupantInfo]
    public let queuedCount: Int
    public let hasPinnedItems: Bool

    public init(
        cwd: String,
        name: String,
        workspaceLabel: String,
        mainRepoCwd: String,
        hostID: String? = nil,
        isMainCheckout: Bool,
        gitBranch: String? = nil,
        gitCommit: String? = nil,
        gitStatus: WorktreeGitStatus = .unknown,
        aheadCount: Int? = nil,
        behindCount: Int? = nil,
        dirtyFileCount: Int? = nil,
        isDeletedOnDisk: Bool = false,
        liveOccupants: [WorktreeOccupantInfo] = [],
        queuedCount: Int = 0,
        hasPinnedItems: Bool = false
    ) {
        self.id = "\(hostID ?? "local"):\(cwd)"
        self.cwd = cwd
        self.name = name
        self.workspaceLabel = workspaceLabel
        self.mainRepoCwd = mainRepoCwd
        self.hostID = hostID
        self.isMainCheckout = isMainCheckout
        self.gitBranch = gitBranch
        self.gitCommit = gitCommit
        self.gitStatus = gitStatus
        self.aheadCount = aheadCount
        self.behindCount = behindCount
        self.dirtyFileCount = dirtyFileCount
        self.isDeletedOnDisk = isDeletedOnDisk
        self.liveOccupants = liveOccupants
        self.queuedCount = max(0, queuedCount)
        self.hasPinnedItems = hasPinnedItems
    }

    public var isDirty: Bool {
        gitStatus == .dirty || (dirtyFileCount ?? 0) > 0
    }

    public var isOccupied: Bool {
        !liveOccupants.isEmpty
    }

    public var hasBusyAgent: Bool {
        liveOccupants.contains(where: \.isBusy)
    }

    public var displayBranchName: String {
        if let gitBranch, !gitBranch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return gitBranch
        }
        return "(detached HEAD)"
    }

    /// Formatted ahead/behind summary when available (e.g. `↑2 ↓1` or `Unpushed`).
    public var aheadBehindLabel: String? {
        var parts: [String] = []
        if let ahead = aheadCount, ahead > 0 { parts.append("↑\(ahead)") }
        if let behind = behindCount, behind > 0 { parts.append("↓\(behind)") }
        if !parts.isEmpty {
            return parts.joined(separator: " ")
        }
        if gitStatus == .unpushed {
            return "↑ Unpushed"
        }
        return nil
    }

    /// Deletion eligibility respecting main-checkout safety, live occupancy, and pins.
    public var canDeleteLocally: Bool {
        !isMainCheckout && !isOccupied && !hasPinnedItems
    }

    public var deleteBlockedReason: String? {
        if isMainCheckout {
            return "Main checkout cannot be deleted as a worktree."
        }
        if isOccupied {
            return "Occupied by \(liveOccupants.count) live session\(liveOccupants.count == 1 ? "" : "s"). Stop active sessions first."
        }
        if hasPinnedItems {
            return "Unpin items in this worktree before deleting it."
        }
        return nil
    }

    /// Explicit destructive warning text rendered inside the local worktree deletion confirmation dialog.
    public var destructiveDeleteConfirmationMessage: String {
        var lines: [String] = [
            "Removes linked worktree at \(workspaceLabel) and deletes local branch \"\(displayBranchName)\".",
        ]
        if isDirty {
            if let dirtyFileCount, dirtyFileCount > 0 {
                lines.append("WARNING: This worktree has \(dirtyFileCount) uncommitted change(s). Uncommitted changes block deletion on the server until committed or discarded.")
            } else {
                lines.append("WARNING: This worktree has uncommitted changes (dirty working tree). Commit or discard changes before deleting.")
            }
        }
        if let ab = aheadBehindLabel {
            lines.append("Branch status: \(ab). Unmerged commits are refused by safe git branch deletion.")
        }
        return lines.joined(separator: "\n\n")
    }
}

/// A git repository workspace grouping its main checkout and all linked worktrees.
public struct WorktreeRepositoryGroup: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let mainCheckout: WorktreeEntryItem
    public let worktrees: [WorktreeEntryItem]

    public init(mainCheckout: WorktreeEntryItem, worktrees: [WorktreeEntryItem]) {
        self.id = mainCheckout.id
        self.mainCheckout = mainCheckout
        self.worktrees = worktrees
    }

    public var allEntries: [WorktreeEntryItem] {
        [mainCheckout] + worktrees
    }

    public var totalLiveOccupants: Int {
        allEntries.reduce(0) { $0 + $1.liveOccupants.count }
    }
}

/// Snapshot loaded from `GET [/h/<hostId>]/api/workspaces` + `GET [/h/<hostId>]/api/projects`.
public struct WorktreeInventorySnapshot: Equatable, Sendable {
    public let hostID: String?
    public let repositories: [WorktreeRepositoryGroup]
    public let loadedAt: Date

    public init(
        hostID: String?,
        repositories: [WorktreeRepositoryGroup],
        loadedAt: Date = Date()
    ) {
        self.hostID = hostID
        self.repositories = repositories
        self.loadedAt = loadedAt
    }
}

/// Validated `POST [/h/<hostId>]/api/projects/worktree` body.
public struct ValidatedWorktreeCreateRequest: Encodable, Equatable, Sendable {
    public let cwd: String
    public let branchMode: String
    public let branchName: String?

    public init(cwd: String, branchMode: String, branchName: String? = nil) {
        self.cwd = cwd
        self.branchMode = branchMode
        self.branchName = branchName
    }
}

/// Validated `POST [/h/<hostId>]/api/projects/worktree/delete` body.
public struct ValidatedWorktreeDeleteRequest: Encodable, Equatable, Sendable {
    public let cwd: String

    public init(cwd: String) {
        self.cwd = cwd
    }
}

/// Validated `POST [/h/<hostId>]/api/projects/worktree/delete-remote` body.
public struct ValidatedDeleteRemoteBranchRequest: Encodable, Equatable, Sendable {
    public let cwd: String
    public let remoteName: String
    public let remoteBranch: String

    public init(cwd: String, remoteName: String, remoteBranch: String) {
        self.cwd = cwd
        self.remoteName = remoteName
        self.remoteBranch = remoteBranch
    }
}

/// Created worktree response (`201`).
public struct WorktreeCreateResult: Decodable, Equatable, Sendable {
    public let cwd: String
    public let branch: String

    public init(cwd: String, branch: String) {
        self.cwd = cwd
        self.branch = branch
    }
}

/// Remote-tracking branch metadata returned by `POST /api/projects/worktree/delete`
/// when a follow-up explicit remote deletion prompt may be offered to the user.
public struct WorktreeRemoteBranchRef: Decodable, Equatable, Hashable, Sendable {
    public let remoteName: String
    public let remoteBranch: String

    public init(remoteName: String, remoteBranch: String) {
        self.remoteName = remoteName
        self.remoteBranch = remoteBranch
    }

    public var qualifiedDisplayName: String {
        "\(remoteName)/\(remoteBranch)"
    }
}

/// Decoded response from `POST /api/projects/worktree/delete`.
public struct WorktreeDeleteResult: Decodable, Equatable, Sendable {
    public let ok: Bool
    public let branch: String
    public let mainCwd: String
    public let remote: WorktreeRemoteBranchRef?

    public init(ok: Bool, branch: String, mainCwd: String, remote: WorktreeRemoteBranchRef?) {
        self.ok = ok
        self.branch = branch
        self.mainCwd = mainCwd
        self.remote = remote
    }
}

/// Pending follow-up prompt offered strictly AFTER local worktree deletion succeeds
/// and the server returns a non-null `remote` ref. Never auto-confirmed.
public struct PendingRemoteBranchDeletionOffer: Identifiable, Equatable, Sendable {
    public let id = UUID()
    public let hostID: String?
    public let mainCwd: String
    public let localBranch: String
    public let remote: WorktreeRemoteBranchRef

    public init(
        hostID: String?,
        mainCwd: String,
        localBranch: String,
        remote: WorktreeRemoteBranchRef
    ) {
        self.hostID = hostID
        self.mainCwd = mainCwd
        self.localBranch = localBranch
        self.remote = remote
    }
}

/// Result of creating a worktree and optionally launching a session inside it in one flow.
public struct WorktreeCreateAndLaunchResult: Equatable, Sendable {
    public let worktree: WorktreeCreateResult
    public let launchedSession: NativeSessionLaunchResult?

    public init(worktree: WorktreeCreateResult, launchedSession: NativeSessionLaunchResult?) {
        self.worktree = worktree
        self.launchedSession = launchedSession
    }
}

// MARK: - Strict Request Validator

public enum WorktreeRequestValidator {
    public static let maxPathLength = 4096
    public static let maxBranchNameLength = 200
    public static let maxRemoteNameLength = 200

    /// Validates a `POST /api/projects/worktree` payload before any network call.
    public static func validateCreate(
        cwd: String,
        branchMode: NativeLaunchBranchMode,
        branchName: String?
    ) throws -> ValidatedWorktreeCreateRequest {
        let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty,
              trimmedCwd.count <= maxPathLength,
              !trimmedCwd.unicodeScalars.contains("\0"),
              trimmedCwd.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw NativeWorktreeError.invalidRequest("Choose a valid git repository path.")
        }

        switch branchMode {
        case .current:
            return ValidatedWorktreeCreateRequest(
                cwd: trimmedCwd,
                branchMode: NativeLaunchBranchMode.current.rawValue,
                branchName: nil
            )
        case .new:
            let trimmedBranch = (branchName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            try validateGitBranchName(trimmedBranch)
            return ValidatedWorktreeCreateRequest(
                cwd: trimmedCwd,
                branchMode: NativeLaunchBranchMode.new.rawValue,
                branchName: trimmedBranch
            )
        }
    }

    /// Validates a branch name against git's `check-ref-format` rules.
    public static func validateGitBranchName(_ raw: String) throws {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw NativeWorktreeError.invalidRequest("Enter a branch name.")
        }
        guard trimmed.count <= maxBranchNameLength else {
            throw NativeWorktreeError.invalidRequest("Branch name must be \(maxBranchNameLength) characters or fewer.")
        }
        guard trimmed != "@",
              trimmed != "HEAD",
              !trimmed.hasPrefix("-"),
              !trimmed.hasPrefix("/"),
              !trimmed.hasSuffix("/"),
              !trimmed.hasPrefix("."),
              !trimmed.hasSuffix("."),
              !trimmed.hasSuffix(".lock"),
              !trimmed.contains(".."),
              !trimmed.contains("//"),
              !trimmed.contains("@{"),
              !trimmed.contains("/."),
              !trimmed.contains(".lock/"),
              trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: CharacterSet(charactersIn: "~^:?*[\\")) == nil else {
            throw NativeWorktreeError.invalidRequest(
                "Invalid git branch name. Avoid spaces, '..', '~', '^', ':', '?', '*', '[', '\\', leading '-', or trailing '.lock'."
            )
        }
    }

    /// Validates local worktree deletion before sending `POST /api/projects/worktree/delete`.
    /// Requires explicit confirmation of the exact target branch name and refuses main checkouts
    /// or occupied working trees.
    public static func validateDelete(
        entry: WorktreeEntryItem,
        confirmedBranchName: String
    ) throws -> ValidatedWorktreeDeleteRequest {
        if entry.isMainCheckout {
            throw NativeWorktreeError.notAWorktree("Main repository checkout cannot be deleted as a worktree.")
        }
        if entry.isOccupied {
            throw NativeWorktreeError.worktreeBusy("Stop sessions running in this worktree before deleting it.")
        }
        if entry.hasPinnedItems {
            throw NativeWorktreeError.worktreeHasPinned("Unpin items in this worktree before deleting it.")
        }
        let expectedBranch = entry.displayBranchName
        guard confirmedBranchName.trimmingCharacters(in: .whitespacesAndNewlines) == expectedBranch else {
            throw NativeWorktreeError.invalidRequest(
                "Explicit confirmation for branch \"\(expectedBranch)\" is required before deleting this worktree."
            )
        }
        let trimmedCwd = entry.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty,
              trimmedCwd.count <= maxPathLength,
              !trimmedCwd.unicodeScalars.contains("\0"),
              trimmedCwd.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw NativeWorktreeError.invalidRequest("Invalid worktree path.")
        }
        return ValidatedWorktreeDeleteRequest(cwd: trimmedCwd)
    }

    /// Validates follow-up remote branch deletion (`POST /api/projects/worktree/delete-remote`).
    public static func validateDeleteRemote(
        mainCwd: String,
        remote: WorktreeRemoteBranchRef,
        confirmedQualifiedName: String
    ) throws -> ValidatedDeleteRemoteBranchRequest {
        let trimmedCwd = mainCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedRemote = remote.remoteName.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedBranch = remote.remoteBranch.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCwd.isEmpty, trimmedCwd.count <= maxPathLength,
              !trimmedCwd.unicodeScalars.contains("\0"),
              trimmedCwd.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw NativeWorktreeError.invalidRequest("Invalid main repository path.")
        }
        guard !trimmedRemote.isEmpty, trimmedRemote.count <= maxRemoteNameLength,
              !trimmedRemote.contains("/"),
              !trimmedRemote.hasPrefix("-"),
              trimmedRemote.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              trimmedRemote.rangeOfCharacter(from: .controlCharacters) == nil else {
            throw NativeWorktreeError.invalidRequest("Invalid remote name.")
        }
        try validateGitBranchName(trimmedBranch)
        guard confirmedQualifiedName.trimmingCharacters(in: .whitespacesAndNewlines) == remote.qualifiedDisplayName else {
            throw NativeWorktreeError.invalidRequest(
                "Explicit confirmation for remote branch \"\(remote.qualifiedDisplayName)\" is required."
            )
        }
        return ValidatedDeleteRemoteBranchRequest(
            cwd: trimmedCwd,
            remoteName: trimmedRemote,
            remoteBranch: trimmedBranch
        )
    }
}

// MARK: - Pure Request Builders (Origin-Scoped & Hub `/h/<hostId>/` Prefixed)

public enum NativeWorktreeRequestBuilder {
    public static func workspacesRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/workspaces", cookieHeader: cookieHeader)
    }

    public static func projectsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        NativeFleetRequestBuilder.projectsRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            cookieHeader: cookieHeader
        )
    }

    public static func createWorktreeRequest(
        baseURLString: String,
        hostID: String?,
        payload: ValidatedWorktreeCreateRequest,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/projects/worktree",
            body: payload,
            cookieHeader: cookieHeader
        )
    }

    public static func deleteWorktreeRequest(
        baseURLString: String,
        hostID: String?,
        payload: ValidatedWorktreeDeleteRequest,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/projects/worktree/delete",
            body: payload,
            cookieHeader: cookieHeader
        )
    }

    public static func deleteRemoteBranchRequest(
        baseURLString: String,
        hostID: String?,
        payload: ValidatedDeleteRemoteBranchRequest,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/projects/worktree/delete-remote",
            body: payload,
            cookieHeader: cookieHeader
        )
    }

    private static func makeGet(
        baseURLString: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let url = URL(string: "\(normalized)\(path)"),
              originGuard.isSameOriginNavigation(url: url) else {
            return nil
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 15
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if !cookieHeader.isEmpty {
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }
        return req
    }

    private static func makeJSONPost<T: Encodable>(
        baseURLString: String,
        path: String,
        body: T,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let url = URL(string: "\(normalized)\(path)"),
              originGuard.isSameOriginNavigation(url: url),
              let data = try? JSONEncoder().encode(body) else {
            return nil
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 30
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if !cookieHeader.isEmpty {
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }
        req.httpBody = data
        return req
    }
}

// MARK: - Service Protocol & Authenticated Client

public protocol NativeWorktreeService: Sendable {
    func fetchInventory(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> WorktreeInventorySnapshot

    func createWorktree(
        profile: ServerProfile,
        hostID: String?,
        request: ValidatedWorktreeCreateRequest
    ) async throws -> WorktreeCreateResult

    func deleteWorktree(
        profile: ServerProfile,
        hostID: String?,
        request: ValidatedWorktreeDeleteRequest
    ) async throws -> WorktreeDeleteResult

    func deleteRemoteBranch(
        profile: ServerProfile,
        hostID: String?,
        request: ValidatedDeleteRemoteBranchRequest
    ) async throws
}

private struct WorktreeWorkspacesResponseDTO: Decodable {
    struct EntryDTO: Decodable {
        let path: String
        let name: String
        let isRoot: Bool?
        let isGitRepo: Bool?
    }
    let workspaces: [EntryDTO]
}

private struct WorktreeProjectsResponseDTO: Decodable {
    struct ChatDTO: Decodable {
        let id: String
        let sessionId: String?
        let title: String?
        let agent: String?
        let agentDisplayName: String?
        let transport: String?
        let live: Bool?
        let busySince: Double?
        let awaitingApproval: Bool?
        let pinned: Bool?
    }
    struct QueuedDTO: Decodable {
        let id: String?
    }
    struct ProjectDTO: Decodable {
        let cwd: String
        let name: String
        let workspaceLabel: String?
        let isGitRepo: Bool?
        let gitBranch: String?
        let gitStatus: String?
        let gitCommit: String?
        let gitAhead: Int?
        let gitBehind: Int?
        let dirtyFilesCount: Int?
        let hidden: Bool?
        let isDeleted: Bool?
        let chats: [ChatDTO]?
        let subagents: [ChatDTO]?
        let queued: [QueuedDTO]?
        let worktrees: [ProjectDTO]?
    }
    let projects: [ProjectDTO]
}

private struct WorktreeErrorEnvelopeDTO: Decodable {
    struct ErrorBody: Decodable {
        let code: String?
        let message: String?
    }
    let error: ErrorBody?
}

/// Origin-scoped, cookie-authenticated Git Worktree Manager client backed by
/// existing `/api/workspaces`, `/api/projects`, and `/api/projects/worktree*`
/// endpoints via `OriginGuard` + `SameOriginRedirectDelegate` (PA-401).
public final class NativeWorktreeClient: NativeWorktreeService, @unchecked Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func fetchInventory(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> WorktreeInventorySnapshot {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)

        async let workspacesTask: WorktreeWorkspacesResponseDTO? = fetchOptional(
            NativeWorktreeRequestBuilder.workspacesRequest(
                baseURLString: normalized,
                hostID: hostID,
                cookieHeader: cookieHeader
            ),
            as: WorktreeWorkspacesResponseDTO.self,
            originGuard: originGuard
        )
        async let projectsTask: WorktreeProjectsResponseDTO? = fetchOptional(
            NativeWorktreeRequestBuilder.projectsRequest(
                baseURLString: normalized,
                hostID: hostID,
                cookieHeader: cookieHeader
            ),
            as: WorktreeProjectsResponseDTO.self,
            originGuard: originGuard
        )

        let workspacesDTO = try await workspacesTask
        let projectsDTO = try await projectsTask

        let groups = Self.buildRepositoryGroups(
            workspaces: workspacesDTO?.workspaces ?? [],
            projects: projectsDTO?.projects ?? [],
            hostID: hostID
        )
        return WorktreeInventorySnapshot(hostID: hostID, repositories: groups)
    }

    public func createWorktree(
        profile: ServerProfile,
        hostID: String?,
        request: ValidatedWorktreeCreateRequest
    ) async throws -> WorktreeCreateResult {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let urlReq = NativeWorktreeRequestBuilder.createWorktreeRequest(
            baseURLString: normalized,
            hostID: hostID,
            payload: request,
            cookieHeader: cookieHeader
        ) else {
            throw NativeWorktreeError.notConfigured
        }
        let (data, _) = try await perform(urlReq, originGuard: originGuard)
        do {
            return try JSONDecoder().decode(WorktreeCreateResult.self, from: data)
        } catch {
            throw NativeWorktreeError.decodingError("Could not decode created worktree response.")
        }
    }

    public func deleteWorktree(
        profile: ServerProfile,
        hostID: String?,
        request: ValidatedWorktreeDeleteRequest
    ) async throws -> WorktreeDeleteResult {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let urlReq = NativeWorktreeRequestBuilder.deleteWorktreeRequest(
            baseURLString: normalized,
            hostID: hostID,
            payload: request,
            cookieHeader: cookieHeader
        ) else {
            throw NativeWorktreeError.notConfigured
        }
        let (data, _) = try await perform(urlReq, originGuard: originGuard)
        do {
            return try JSONDecoder().decode(WorktreeDeleteResult.self, from: data)
        } catch {
            throw NativeWorktreeError.decodingError("Could not decode worktree delete response.")
        }
    }

    public func deleteRemoteBranch(
        profile: ServerProfile,
        hostID: String?,
        request: ValidatedDeleteRemoteBranchRequest
    ) async throws {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let urlReq = NativeWorktreeRequestBuilder.deleteRemoteBranchRequest(
            baseURLString: normalized,
            hostID: hostID,
            payload: request,
            cookieHeader: cookieHeader
        ) else {
            throw NativeWorktreeError.notConfigured
        }
        _ = try await perform(urlReq, originGuard: originGuard)
    }

    // MARK: - Mapping & Transport Helpers

    private static func buildRepositoryGroups(
        workspaces: [WorktreeWorkspacesResponseDTO.EntryDTO],
        projects: [WorktreeProjectsResponseDTO.ProjectDTO],
        hostID: String?
    ) -> [WorktreeRepositoryGroup] {
        var projectsByCwd: [String: WorktreeProjectsResponseDTO.ProjectDTO] = [:]
        for project in projects where project.hidden != true {
            projectsByCwd[project.cwd] = project
        }

        var groups: [WorktreeRepositoryGroup] = []
        var seenMainCwds: Set<String> = []

        // First include every git project reported by `/api/projects` (which includes nested worktrees & live sessions).
        for project in projects where project.hidden != true {
            let workspaceSaysGit = workspaces.first(where: { $0.path == project.cwd })?.isGitRepo ?? false
            let isGit = (project.isGitRepo ?? false) || workspaceSaysGit || !(project.worktrees ?? []).isEmpty
            guard isGit, seenMainCwds.insert(project.cwd).inserted else { continue }

            let mainEntry = mapEntry(project, mainRepoCwd: project.cwd, hostID: hostID, isMainCheckout: true)
            let linked = (project.worktrees ?? [])
                .filter { $0.hidden != true }
                .map { mapEntry($0, mainRepoCwd: project.cwd, hostID: hostID, isMainCheckout: false) }
                .sorted { lhs, rhs in
                    if lhs.isOccupied != rhs.isOccupied { return lhs.isOccupied }
                    return lhs.displayBranchName.localizedCaseInsensitiveCompare(rhs.displayBranchName) == .orderedAscending
                }
            groups.append(WorktreeRepositoryGroup(mainCheckout: mainEntry, worktrees: linked))
        }

        // Also include any git workspace from `/api/workspaces` that hasn't had a session yet.
        for ws in workspaces where ws.isGitRepo == true {
            guard seenMainCwds.insert(ws.path).inserted else { continue }
            let mainEntry = WorktreeEntryItem(
                cwd: ws.path,
                name: ws.name,
                workspaceLabel: ws.name,
                mainRepoCwd: ws.path,
                hostID: hostID,
                isMainCheckout: true,
                gitBranch: nil,
                gitCommit: nil,
                gitStatus: .unknown
            )
            groups.append(WorktreeRepositoryGroup(mainCheckout: mainEntry, worktrees: []))
        }

        return groups.sorted { lhs, rhs in
            if lhs.worktrees.isEmpty != rhs.worktrees.isEmpty {
                return !lhs.worktrees.isEmpty
            }
            return lhs.mainCheckout.name.localizedCaseInsensitiveCompare(rhs.mainCheckout.name) == .orderedAscending
        }
    }

    private static func mapEntry(
        _ dto: WorktreeProjectsResponseDTO.ProjectDTO,
        mainRepoCwd: String,
        hostID: String?,
        isMainCheckout: Bool
    ) -> WorktreeEntryItem {
        let allChats = (dto.chats ?? []).map { ($0, false) } + (dto.subagents ?? []).map { ($0, true) }
        var occupants: [WorktreeOccupantInfo] = []
        var hasPinned = false

        for (chat, isSubagent) in allChats {
            if chat.pinned == true { hasPinned = true }
            if chat.live == true || chat.busySince != nil {
                occupants.append(WorktreeOccupantInfo(
                    id: "\(isSubagent ? "sub:" : "chat:")\(chat.id)",
                    sessionID: chat.sessionId,
                    title: chat.title ?? chat.agentDisplayName ?? chat.agent ?? "Session",
                    agentDisplayName: chat.agentDisplayName ?? chat.agent ?? "Agent",
                    isLive: chat.live ?? false,
                    isBusy: chat.busySince != nil,
                    isSubagent: isSubagent,
                    awaitingApproval: chat.awaitingApproval ?? false,
                    isPinned: chat.pinned ?? false,
                    transport: chat.transport.flatMap(FleetSessionTransport.init(rawValue:))
                ))
            }
        }

        let status: WorktreeGitStatus
        switch dto.gitStatus?.lowercased() {
        case "clean": status = .clean
        case "dirty": status = .dirty
        case "unpushed": status = .unpushed
        default: status = .unknown
        }

        return WorktreeEntryItem(
            cwd: dto.cwd,
            name: dto.name,
            workspaceLabel: dto.workspaceLabel ?? dto.name,
            mainRepoCwd: mainRepoCwd,
            hostID: hostID,
            isMainCheckout: isMainCheckout,
            gitBranch: dto.gitBranch,
            gitCommit: dto.gitCommit,
            gitStatus: status,
            aheadCount: dto.gitAhead,
            behindCount: dto.gitBehind,
            dirtyFileCount: dto.dirtyFilesCount,
            isDeletedOnDisk: dto.isDeleted ?? false,
            liveOccupants: occupants,
            queuedCount: dto.queued?.count ?? 0,
            hasPinnedItems: hasPinned
        )
    }

    private func authenticatedContext(
        for profile: ServerProfile
    ) async throws -> (normalizedURL: String, originGuard: OriginGuard, cookieHeader: String) {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let url = URL(string: normalized) else {
            throw NativeWorktreeError.notConfigured
        }
        let cookieHeader = (await cookieProvider.cookieHeader(for: url)) ?? ""
        return (normalized, originGuard, cookieHeader)
    }

    private func fetchOptional<T: Decodable>(
        _ request: URLRequest?,
        as type: T.Type,
        originGuard: OriginGuard
    ) async throws -> T? {
        guard let request else { return nil }
        let (data, _) = try await perform(request, originGuard: originGuard)
        return try? JSONDecoder().decode(T.self, from: data)
    }

    private func perform(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await transport.data(for: request, originGuard: originGuard)
        } catch let error as URLError where error.code == .cancelled {
            throw NativeWorktreeError.crossOriginRedirectRefused
        } catch {
            throw NativeWorktreeError.networkError(error.localizedDescription)
        }

        guard let http = response as? HTTPURLResponse else {
            throw NativeWorktreeError.networkError("Invalid HTTP response.")
        }
        if let finalURL = http.url, !originGuard.isSameOriginNavigation(url: finalURL) {
            throw NativeWorktreeError.crossOriginRedirectRefused
        }
        if http.statusCode == 401 {
            throw NativeWorktreeError.unauthorized
        }
        if !(200...299).contains(http.statusCode) {
            let envelope = try? JSONDecoder().decode(WorktreeErrorEnvelopeDTO.self, from: data)
            let code = envelope?.error?.code
            let message = envelope?.error?.message ?? ""
            throw Self.mapServerError(statusCode: http.statusCode, code: code, message: message)
        }
        return (data, http)
    }

    public static func mapServerError(
        statusCode: Int,
        code: String?,
        message: String
    ) -> NativeWorktreeError {
        switch code {
        case "branch_exists", "already_exists":
            return .branchExists(message)
        case "worktree_busy":
            return .worktreeBusy(message)
        case "worktree_has_pinned":
            return .worktreeHasPinned(message)
        case "dirty":
            return .worktreeDirty(message)
        case "unmerged":
            return .worktreeUnmerged(message)
        case "not_a_worktree":
            return .notAWorktree(message)
        case "not_a_repo":
            return .notAGitRepo(message)
        case "invalid_branch", "bad_request":
            return .invalidRequest(message)
        default:
            return .serverError(statusCode: statusCode, code: code, message: message)
        }
    }
}

// MARK: - Strictly In-Memory Store

/// `@MainActor` store powering `NativeWorktreeManagerView` (PA-401).
///
/// Privacy & security invariants:
/// - Strictly memory-only: never writes repo lists, branches, or pending deletions to disk.
/// - Immediately wipes all state on App Lock, logout, server switch, or server deletion.
/// - Local and remote worktree deletions require explicit confirmation matching the exact
///   branch / remote-branch name; remote branches are NEVER auto-deleted.
@MainActor
public final class NativeWorktreeManagerStore: ObservableObject {
    @Published public private(set) var hosts: [FleetHostItem] = []
    @Published public private(set) var selectedHostID: String?
    @Published public private(set) var repositories: [WorktreeRepositoryGroup] = []
    @Published public private(set) var availableAgents: [NativeLaunchAgentOption] = []
    @Published public private(set) var isLoading: Bool = false
    @Published public private(set) var isMutating: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var statusMessage: String?
    @Published public private(set) var requiresWebLogin: Bool = false
    @Published public var entryPendingDeleteConfirmation: WorktreeEntryItem?
    @Published public var pendingRemoteBranchOffer: PendingRemoteBranchDeletionOffer?

    private let service: NativeWorktreeService
    private let launcherService: NativeSessionLauncherService?
    private var isLocked: Bool = false
    private var isAuthenticated: Bool = true
    private var generation: UInt64 = 0
    private var activeScopeProfileID: UUID?
    private var activeScopeHostID: String?
    /// Strictly in-memory overlay for freshly created sessionless worktrees that
    /// `GET /api/projects` does not yet list until a session runs in them.
    /// Wiped immediately on deletion, App Lock, logout, server switch, or server delete.
    private var createdWorktreesOverlay: [String: WorktreeEntryItem] = [:]

    public init(
        service: NativeWorktreeService,
        launcherService: NativeSessionLauncherService? = nil
    ) {
        self.service = service
        self.launcherService = launcherService
    }

    public var selectedHostSummary: FleetHostItem? {
        guard let selectedHostID else { return nil }
        return hosts.first(where: { $0.id == selectedHostID })
    }

    public var enabledHubHosts: [FleetHostItem] {
        hosts.filter(\.enabled)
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

    public func clearAll() {
        generation &+= 1
        activeScopeProfileID = nil
        activeScopeHostID = nil
        hosts = []
        selectedHostID = nil
        repositories = []
        availableAgents = []
        isLoading = false
        isMutating = false
        errorMessage = nil
        statusMessage = nil
        requiresWebLogin = false
        entryPendingDeleteConfirmation = nil
        pendingRemoteBranchOffer = nil
        createdWorktreesOverlay.removeAll()
    }

    public func switchHost(to hostID: String, profile: ServerProfile) async {
        guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: isLocked),
              AppLockPolicy.allowsWorktreeMutation(isLocked: isLocked),
              isAuthenticated else {
            clearAll()
            return
        }
        guard hostID != selectedHostID || activeScopeProfileID != profile.id else { return }
        generation &+= 1
        selectedHostID = hostID
        activeScopeProfileID = profile.id
        activeScopeHostID = hostID
        repositories = []
        availableAgents = []
        errorMessage = nil
        statusMessage = nil
        entryPendingDeleteConfirmation = nil
        pendingRemoteBranchOffer = nil
        createdWorktreesOverlay.removeAll()
        await refresh(profile: profile, hostID: hostID, knownHosts: hosts)
    }

    public func refresh(
        profile: ServerProfile,
        hostID: String?,
        knownHosts: [FleetHostItem] = []
    ) async {
        guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: isLocked),
              AppLockPolicy.allowsWorktreeMutation(isLocked: isLocked),
              isAuthenticated else {
            clearAll()
            return
        }
        let requestedHost = profile.kind == .hub ? (hostID ?? selectedHostID) : nil
        if activeScopeProfileID != profile.id || activeScopeHostID != requestedHost {
            entryPendingDeleteConfirmation = nil
            pendingRemoteBranchOffer = nil
            createdWorktreesOverlay.removeAll()
        }
        generation &+= 1
        let capturedGen = generation
        activeScopeProfileID = profile.id
        activeScopeHostID = requestedHost
        if !knownHosts.isEmpty && hosts.isEmpty {
            hosts = knownHosts
        }
        isLoading = true
        errorMessage = nil
        requiresWebLogin = false
        defer {
            if generation == capturedGen {
                isLoading = false
            }
        }

        // Resolve target Hub host & available coding agents via `launcherService` (PA-401 Round 1).
        var resolvedHostID = requestedHost
        if let launcherService {
            if let launchOptions = try? await launcherService.fetchLaunchOptions(
                profile: profile,
                hostID: requestedHost,
                knownHosts: knownHosts.isEmpty ? hosts : knownHosts
            ) {
                guard generation == capturedGen, !isLocked, isAuthenticated,
                      activeScopeProfileID == profile.id else { return }
                if !launchOptions.hosts.isEmpty {
                    hosts = launchOptions.hosts
                }
                if profile.kind == .hub {
                    resolvedHostID = launchOptions.selectedHostID ?? resolvedHostID
                    selectedHostID = resolvedHostID
                    activeScopeHostID = resolvedHostID
                } else {
                    selectedHostID = nil
                    activeScopeHostID = nil
                }
                availableAgents = launchOptions.agents
            } else if profile.kind == .hub, resolvedHostID == nil {
                // Fall back to knownHosts if launch options failed while still selecting an online Hub host.
                let pool = knownHosts.isEmpty ? hosts : knownHosts
                let enabled = pool.filter(\.enabled)
                resolvedHostID = (enabled.first(where: { $0.isDefault && $0.online })
                    ?? enabled.first(where: \.online)
                    ?? enabled.first)?.id
                selectedHostID = resolvedHostID
                activeScopeHostID = resolvedHostID
            }
        } else if profile.kind == .hub {
            if resolvedHostID == nil {
                let pool = knownHosts.isEmpty ? hosts : knownHosts
                let enabled = pool.filter(\.enabled)
                resolvedHostID = (enabled.first(where: { $0.isDefault && $0.online })
                    ?? enabled.first(where: \.online)
                    ?? enabled.first)?.id
            }
            selectedHostID = resolvedHostID
            activeScopeHostID = resolvedHostID
        } else {
            selectedHostID = nil
            activeScopeHostID = nil
        }

        if profile.kind == .hub && resolvedHostID == nil {
            repositories = []
            errorMessage = "No enabled Hub host is available for git worktrees."
            return
        }

        do {
            let snapshot = try await service.fetchInventory(profile: profile, hostID: resolvedHostID)
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == profile.id,
                  activeScopeHostID == resolvedHostID else { return }
            repositories = mergeCreatedOverlay(into: snapshot.repositories, hostID: resolvedHostID)
        } catch let error as NativeWorktreeError {
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == profile.id else { return }
            if error == .unauthorized {
                requiresWebLogin = true
            }
            errorMessage = error.errorDescription
        } catch {
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == profile.id else { return }
            errorMessage = error.localizedDescription
        }
    }

    /// Creates a new branch/worktree and optionally launches a coding session in it in one flow.
    /// Strictly defaults `skipPermissions` to `false` (never quietly enabled).
    public func createWorktree(
        profile: ServerProfile,
        hostID: String?,
        projectCwd: String,
        branchMode: NativeLaunchBranchMode,
        branchName: String?,
        launchAgent: NativeLaunchAgentOption? = nil,
        launchTransport: FleetSessionTransport? = nil
    ) async -> WorktreeCreateAndLaunchResult? {
        guard AppLockPolicy.allowsWorktreeMutation(isLocked: isLocked),
              isAuthenticated else {
            clearAll()
            return nil
        }

        let effectiveHostID = profile.kind == .hub ? (hostID ?? selectedHostID) : nil
        if profile.kind == .hub && effectiveHostID == nil {
            errorMessage = "Select a target Hub host before creating a worktree."
            return nil
        }

        let validated: ValidatedWorktreeCreateRequest
        do {
            validated = try WorktreeRequestValidator.validateCreate(
                cwd: projectCwd,
                branchMode: branchMode,
                branchName: branchName
            )
        } catch {
            errorMessage = error.localizedDescription
            return nil
        }

        if activeScopeProfileID == nil {
            activeScopeProfileID = profile.id
            activeScopeHostID = effectiveHostID
        }
        let capturedGen = generation
        let capturedProfileID = profile.id
        let capturedHostID = effectiveHostID
        isMutating = true
        errorMessage = nil
        statusMessage = nil
        defer {
            if generation == capturedGen {
                isMutating = false
            }
        }

        do {
            let created = try await service.createWorktree(
                profile: profile,
                hostID: effectiveHostID,
                request: validated
            )
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == capturedProfileID,
                  activeScopeHostID == capturedHostID else {
                return nil
            }

            let createdName = (created.cwd as NSString).lastPathComponent
            let overlayEntry = WorktreeEntryItem(
                cwd: created.cwd,
                name: createdName.isEmpty ? created.branch : createdName,
                workspaceLabel: created.cwd,
                mainRepoCwd: validated.cwd,
                hostID: effectiveHostID,
                isMainCheckout: false,
                gitBranch: created.branch,
                gitStatus: .clean
            )
            createdWorktreesOverlay[created.cwd] = overlayEntry

            var launchedSession: NativeSessionLaunchResult?
            if let launchAgent, let launcherService {
                let effectiveTransport = launchTransport ?? launchAgent.defaultTransport
                let draft = NativeCodingSessionLaunchDraft(
                    hostID: effectiveHostID,
                    agent: launchAgent.id,
                    cwd: created.cwd,
                    transport: effectiveTransport,
                    skipPermissions: false,
                    worktreeMode: .main
                )
                launchedSession = try await launcherService.launchCodingSession(
                    profile: profile,
                    draft: draft,
                    agentOption: launchAgent
                )
                guard generation == capturedGen, !isLocked, isAuthenticated,
                      activeScopeProfileID == capturedProfileID,
                      activeScopeHostID == capturedHostID else {
                    return nil
                }
            }

            statusMessage = launchedSession != nil
                ? "Created worktree \"\(created.branch)\" and started session."
                : "Created worktree \"\(created.branch)\"."
            await refresh(profile: profile, hostID: effectiveHostID, knownHosts: hosts)
            return WorktreeCreateAndLaunchResult(worktree: created, launchedSession: launchedSession)
        } catch let error as NativeWorktreeError {
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == capturedProfileID,
                  activeScopeHostID == capturedHostID else { return nil }
            if error == .unauthorized { requiresWebLogin = true }
            errorMessage = error.errorDescription
            return nil
        } catch {
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == capturedProfileID,
                  activeScopeHostID == capturedHostID else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    public func requestDeleteConfirmation(for entry: WorktreeEntryItem) {
        guard AppLockPolicy.allowsWorktreeMutation(isLocked: isLocked),
              isAuthenticated else {
            clearAll()
            return
        }
        if let blocked = entry.deleteBlockedReason {
            errorMessage = blocked
            return
        }
        errorMessage = nil
        entryPendingDeleteConfirmation = entry
    }

    public func cancelDeleteConfirmation() {
        entryPendingDeleteConfirmation = nil
    }

    /// Executes local worktree deletion ONLY after explicit confirmation matching the exact
    /// branch name. If the server reports a remote-tracking branch, surfaces a separate
    /// explicit follow-up offer (`pendingRemoteBranchOffer`) instead of auto-deleting.
    /// Discards any stale response arriving after a server switch, host switch, logout, or lock.
    public func confirmDeleteWorktree(
        entry: WorktreeEntryItem,
        confirmedBranchName: String,
        profile: ServerProfile,
        hostID: String?
    ) async -> Bool {
        guard AppLockPolicy.allowsWorktreeMutation(isLocked: isLocked),
              isAuthenticated else {
            clearAll()
            return false
        }
        entryPendingDeleteConfirmation = nil

        let effectiveHostID = profile.kind == .hub ? (hostID ?? entry.hostID ?? selectedHostID) : nil

        let validated: ValidatedWorktreeDeleteRequest
        do {
            validated = try WorktreeRequestValidator.validateDelete(
                entry: entry,
                confirmedBranchName: confirmedBranchName
            )
        } catch {
            errorMessage = error.localizedDescription
            return false
        }

        if activeScopeProfileID == nil {
            activeScopeProfileID = profile.id
            activeScopeHostID = effectiveHostID
        }
        let capturedGen = generation
        let capturedProfileID = profile.id
        let capturedHostID = effectiveHostID
        isMutating = true
        errorMessage = nil
        statusMessage = nil
        defer {
            if generation == capturedGen {
                isMutating = false
            }
        }

        do {
            let result = try await service.deleteWorktree(
                profile: profile,
                hostID: effectiveHostID,
                request: validated
            )
            // Discard stale delete responses (including any remote-branch offer!) if the
            // user switched servers/hosts, logged out, or locked while the request was in flight.
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == capturedProfileID,
                  activeScopeHostID == capturedHostID else {
                return false
            }
            createdWorktreesOverlay.removeValue(forKey: entry.cwd)
            statusMessage = "Deleted local worktree and branch \"\(result.branch)\"."
            if let remote = result.remote {
                pendingRemoteBranchOffer = PendingRemoteBranchDeletionOffer(
                    hostID: effectiveHostID,
                    mainCwd: result.mainCwd,
                    localBranch: result.branch,
                    remote: remote
                )
            }
            await refresh(profile: profile, hostID: effectiveHostID, knownHosts: hosts)
            return true
        } catch let error as NativeWorktreeError {
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == capturedProfileID,
                  activeScopeHostID == capturedHostID else { return false }
            if error == .unauthorized { requiresWebLogin = true }
            errorMessage = error.errorDescription
            return false
        } catch {
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == capturedProfileID,
                  activeScopeHostID == capturedHostID else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func dismissRemoteBranchOffer() {
        pendingRemoteBranchOffer = nil
    }

    /// Executes follow-up remote branch deletion ONLY after explicit destructive confirmation
    /// matching `<remoteName>/<remoteBranch>`.
    public func confirmDeleteRemoteBranch(
        offer: PendingRemoteBranchDeletionOffer,
        confirmedQualifiedName: String,
        profile: ServerProfile
    ) async -> Bool {
        guard AppLockPolicy.allowsWorktreeMutation(isLocked: isLocked),
              isAuthenticated else {
            clearAll()
            return false
        }
        pendingRemoteBranchOffer = nil

        let validated: ValidatedDeleteRemoteBranchRequest
        do {
            validated = try WorktreeRequestValidator.validateDeleteRemote(
                mainCwd: offer.mainCwd,
                remote: offer.remote,
                confirmedQualifiedName: confirmedQualifiedName
            )
        } catch {
            errorMessage = error.localizedDescription
            return false
        }

        let capturedGen = generation
        let capturedProfileID = profile.id
        let capturedHostID = offer.hostID
        if activeScopeProfileID == nil {
            activeScopeProfileID = profile.id
            activeScopeHostID = capturedHostID
        }
        isMutating = true
        errorMessage = nil
        defer {
            if generation == capturedGen {
                isMutating = false
            }
        }

        do {
            try await service.deleteRemoteBranch(
                profile: profile,
                hostID: offer.hostID,
                request: validated
            )
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == capturedProfileID,
                  activeScopeHostID == capturedHostID else {
                return false
            }
            statusMessage = "Deleted remote branch \"\(offer.remote.qualifiedDisplayName)\"."
            return true
        } catch let error as NativeWorktreeError {
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == capturedProfileID,
                  activeScopeHostID == capturedHostID else { return false }
            if error == .unauthorized { requiresWebLogin = true }
            errorMessage = error.errorDescription
            return false
        } catch {
            guard generation == capturedGen, !isLocked, isAuthenticated,
                  activeScopeProfileID == capturedProfileID,
                  activeScopeHostID == capturedHostID else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    private func mergeCreatedOverlay(
        into groups: [WorktreeRepositoryGroup],
        hostID: String?
    ) -> [WorktreeRepositoryGroup] {
        guard !createdWorktreesOverlay.isEmpty else { return groups }
        var serverCwds = Set<String>()
        for group in groups {
            for wt in group.worktrees {
                serverCwds.insert(wt.cwd)
            }
        }
        // Drop any overlay entry the server now reports directly.
        for cwd in serverCwds {
            createdWorktreesOverlay.removeValue(forKey: cwd)
        }
        guard !createdWorktreesOverlay.isEmpty else { return groups }

        return groups.map { group in
            let extras = createdWorktreesOverlay.values.filter {
                $0.mainRepoCwd == group.mainCheckout.cwd && $0.hostID == hostID
            }
            guard !extras.isEmpty else { return group }
            let merged = (group.worktrees + extras).sorted { lhs, rhs in
                if lhs.isOccupied != rhs.isOccupied { return lhs.isOccupied }
                return lhs.displayBranchName.localizedCaseInsensitiveCompare(rhs.displayBranchName) == .orderedAscending
            }
            return WorktreeRepositoryGroup(mainCheckout: group.mainCheckout, worktrees: merged)
        }
    }
}
