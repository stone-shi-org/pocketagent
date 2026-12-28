import Combine
import Foundation

// MARK: - Knowledge Studio Spaced-Repetition Flashcard Models (PA-396)

/// Explicit Anki-style self-rating buttons for Knowledge Studio flashcard study mode.
public enum StudyCardRating: String, Codable, Equatable, Hashable, Sendable, CaseIterable, Identifiable {
    case again
    case hard
    case good
    case easy

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .again: return "Again"
        case .hard: return "Hard"
        case .good: return "Good"
        case .easy: return "Easy"
        }
    }

    public var systemImage: String {
        switch self {
        case .again: return "arrow.counterclockwise"
        case .hard: return "tortoise"
        case .good: return "checkmark"
        case .easy: return "bolt.fill"
        }
    }
}

/// Deterministic spaced-repetition scheduling result mapped onto Knowledge Studio's
/// `NoteMasteryLevel` (`0...4`) + `lastReviewed` / `nextReview` (`YYYY-MM-DD`).
public struct StudyScheduleResult: Equatable, Hashable, Sendable {
    public let mastery: Int
    public let lastReviewed: String
    public let nextReview: String
    public let intervalDays: Int
    /// True for `.again` so the card re-enters the end of the active session stack for recall.
    public let requeueInSession: Bool

    public init(
        mastery: Int,
        lastReviewed: String,
        nextReview: String,
        intervalDays: Int,
        requeueInSession: Bool
    ) {
        self.mastery = max(OfflineNotesLimits.minMasteryLevel, min(OfflineNotesLimits.maxMasteryLevel, mastery))
        self.lastReviewed = lastReviewed
        self.nextReview = nextReview
        self.intervalDays = max(1, intervalDays)
        self.requeueInSession = requeueInSession
    }
}

/// Pure, Foundation-only spaced-repetition scheduler aligned with Knowledge Studio's
/// `MASTERY_LEVELS` (`0..4`: Unseen, Intuition +1d, Core Mechanics +3d, Applied +7d, Teach-ready +21d).
public enum StudyCardScheduler {
    public static func schedule(
        currentMastery: Int,
        rating: StudyCardRating,
        asOfDate: String
    ) -> StudyScheduleResult {
        let clampedCurrent = max(OfflineNotesLimits.minMasteryLevel, min(OfflineNotesLimits.maxMasteryLevel, currentMastery))
        let nextMastery: Int
        let intervalDays: Int
        let requeue: Bool

        switch rating {
        case .again:
            // Lapse back to L1 (Intuition), review tomorrow, and re-queue inside this session.
            nextMastery = 1
            intervalDays = 1
            requeue = true

        case .hard:
            // Retain current level (promoting L0 Unseen -> L1) with a conservative interval.
            nextMastery = max(1, clampedCurrent)
            switch nextMastery {
            case 1: intervalDays = 1
            case 2: intervalDays = 2
            case 3: intervalDays = 4
            default: intervalDays = 10
            }
            requeue = false

        case .good:
            // Standard progression: +1 mastery level up to L4 with Knowledge Studio's default intervals.
            nextMastery = min(OfflineNotesLimits.maxMasteryLevel, max(1, clampedCurrent + 1))
            switch nextMastery {
            case 1: intervalDays = 1
            case 2: intervalDays = 3
            case 3: intervalDays = 7
            default: intervalDays = 21
            }
            requeue = false

        case .easy:
            // Fast-track mastery (+2 from L0/L1/L2, capped at L4) with an extended interval.
            nextMastery = min(OfflineNotesLimits.maxMasteryLevel, clampedCurrent <= 2 ? clampedCurrent + 2 : 4)
            switch nextMastery {
            case 1: intervalDays = 3
            case 2: intervalDays = 7
            case 3: intervalDays = 14
            default: intervalDays = 30
            }
            requeue = false
        }

        let cleanAsOf = OfflineNoteRequestValidator.isValidISODate(asOfDate)
            ? asOfDate
            : formatLocalISODate(Date())
        let nextReview = addDays(intervalDays, to: cleanAsOf)

        return StudyScheduleResult(
            mastery: nextMastery,
            lastReviewed: cleanAsOf,
            nextReview: nextReview,
            intervalDays: intervalDays,
            requeueInSession: requeue
        )
    }

    public static func previewIntervalLabel(currentMastery: Int, rating: StudyCardRating) -> String {
        let days = schedule(currentMastery: currentMastery, rating: rating, asOfDate: "2026-01-01").intervalDays
        return "\(days)d"
    }

    public static func formatLocalISODate(_ date: Date = Date(), calendar: Calendar = .current) -> String {
        let comps = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", comps.year ?? 1970, comps.month ?? 1, comps.day ?? 1)
    }

    /// Pure UTC Gregorian calendar day addition for `YYYY-MM-DD` strings.
    public static func addDays(_ deltaDays: Int, to isoDate: String) -> String {
        let parts = isoDate.split(separator: "-")
        guard parts.count == 3,
              let year = Int(parts[0]),
              let month = Int(parts[1]),
              let day = Int(parts[2]) else {
            return isoDate
        }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0) ?? .gmt
        var comps = DateComponents()
        comps.year = year
        comps.month = month
        comps.day = day
        guard let base = cal.date(from: comps),
              let shifted = cal.date(byAdding: .day, value: deltaDays, to: base) else {
            return isoDate
        }
        let out = cal.dateComponents([.year, .month, .day], from: shifted)
        return String(format: "%04d-%02d-%02d", out.year ?? year, out.month ?? month, out.day ?? day)
    }
}

public struct StudyCardPrereq: Equatable, Hashable, Sendable {
    public let target: String
    public let resolvedPath: String?
    public let title: String
    public let mastery: Int?
    public let met: Bool

    public init(
        target: String,
        resolvedPath: String? = nil,
        title: String,
        mastery: Int? = nil,
        met: Bool = false
    ) {
        self.target = target
        self.resolvedPath = resolvedPath
        self.title = title
        self.mastery = mastery
        self.met = met
    }
}

public struct StudyFlashcard: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?
    public let path: String
    public let title: String
    public let track: String
    public let trackTitle: String
    public var mastery: Int
    public var lastReviewed: String?
    public var nextReview: String?
    public var due: Bool
    public var overdueDays: Int
    public var unlocked: Bool
    public var prereqs: [StudyCardPrereq]
    /// SHA-256 note content hash sent as `baseVersion` on `PATCH /learning/mastery`.
    public var version: String?
    /// Front-of-card recall prompt cues (headings / questions / prereq hints).
    public var promptCues: [String]
    /// Back-of-card rendered Markdown excerpt/body.
    public var answerMarkdown: String?
    public var isContentLoaded: Bool
    public var isLoadingContent: Bool
    public var contentLoadError: String?
    public var isOfflineCard: Bool

    /// True strictly when this card carries a validated note `version` suitable for
    /// `baseVersion` optimistic concurrency on `PATCH /learning/mastery`. Rating is refused
    /// until a valid version is loaded so newer server edits are never silently overwritten.
    public var canRate: Bool {
        OfflineNoteRequestValidator.sanitizeVersion(version) != nil
    }

    public init(
        vaultID: String,
        vaultName: String,
        hostID: String? = nil,
        path: String,
        title: String,
        track: String = "",
        trackTitle: String = "",
        mastery: Int = 0,
        lastReviewed: String? = nil,
        nextReview: String? = nil,
        due: Bool = false,
        overdueDays: Int = 0,
        unlocked: Bool = true,
        prereqs: [StudyCardPrereq] = [],
        version: String? = nil,
        promptCues: [String] = [],
        answerMarkdown: String? = nil,
        isContentLoaded: Bool = false,
        isLoadingContent: Bool = false,
        contentLoadError: String? = nil,
        isOfflineCard: Bool = false
    ) {
        self.id = "\(hostID ?? "local"):\(vaultID):\(path)"
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.path = path
        self.title = title
        self.track = track
        self.trackTitle = trackTitle.isEmpty ? (track.isEmpty ? "Knowledge Studio" : track) : trackTitle
        self.mastery = max(OfflineNotesLimits.minMasteryLevel, min(OfflineNotesLimits.maxMasteryLevel, mastery))
        self.lastReviewed = lastReviewed
        self.nextReview = nextReview
        self.due = due
        self.overdueDays = max(0, overdueDays)
        self.unlocked = unlocked
        self.prereqs = prereqs
        self.version = version
        self.promptCues = promptCues
        self.answerMarkdown = answerMarkdown
        self.isContentLoaded = isContentLoaded
        self.isLoadingContent = isLoadingContent
        self.contentLoadError = contentLoadError
        self.isOfflineCard = isOfflineCard
    }

    public var fullWebHashRoute: String {
        AttentionInboxRequestBuilder.buildNoteHashRoute(
            vaultID: vaultID,
            notePath: path,
            hostID: hostID
        )
    }

    public var dueBadgeLabel: String {
        if overdueDays > 0 {
            return "\(overdueDays)d overdue"
        }
        if due {
            return "Due today"
        }
        if let nextReview {
            return "Review \(nextReview)"
        }
        return "Practice"
    }
}

/// Extracts recall prompt cues (front) and clean answer Markdown (back) from a lesson note.
public enum StudyFlashcardExtractor {
    public static let maxAnswerChars = 6_000
    public static let maxPromptCues = 5

    public static func extract(
        from markdown: String,
        fallbackPrereqs: [StudyCardPrereq] = []
    ) -> (promptCues: [String], answerMarkdown: String) {
        let parsed = NativeNoteMarkdownParser.parse(markdown)
        var headingCues: [String] = []
        var questionCues: [String] = []

        for block in parsed.blocks {
            switch block {
            case .heading(let level, let text, _):
                if level >= 2 && level <= 3 && headingCues.count < maxPromptCues {
                    headingCues.append(text)
                }
            case .bulletItem(let segments, _), .checklistItem(_, _, _, let segments, _):
                let plain = plainText(from: segments)
                if plain.hasSuffix("?") && questionCues.count < maxPromptCues {
                    questionCues.append(plain)
                }
            default:
                break
            }
        }

        var cues: [String] = []
        if !questionCues.isEmpty {
            cues = Array(questionCues.prefix(maxPromptCues))
        } else if !headingCues.isEmpty {
            cues = Array(headingCues.prefix(maxPromptCues))
        } else if !fallbackPrereqs.isEmpty {
            cues = fallbackPrereqs.prefix(maxPromptCues).map { "Builds on: \($0.title)" }
        }

        // Strip YAML frontmatter for the back face and bound to a crisp readable excerpt.
        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        let (_, bodyStart) = NativeNoteMarkdownParser.parseFrontmatter(from: markdown)
        let body = lines.dropFirst(bodyStart).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)

        let boundedAnswer: String
        if body.count > maxAnswerChars {
            boundedAnswer = String(body.prefix(maxAnswerChars)) + "\n\n…"
        } else {
            boundedAnswer = body
        }

        return (cues, boundedAnswer)
    }

    private static func plainText(from segments: [NativeMarkdownInlineSegment]) -> String {
        segments.map { seg in
            switch seg {
            case .text(let s): return s
            case .wikilink(_, let display, _, _, _): return display
            case .tag(let t): return "#\(t)"
            }
        }.joined().trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Active `409 version_conflict` requiring explicit user confirmation before overwriting.
public struct StudyDeckConflictState: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let card: StudyFlashcard
    public let rating: StudyCardRating
    public let schedule: StudyScheduleResult
    public let serverVersion: String?
    public let actorLabel: String?
    public let message: String
    public let queuedUpdateID: UUID?
    /// Non-nil when the conflict originated from flushing an in-memory unsynced update
    /// (when opt-in Offline Cache is disabled).
    public let memoryUpdateID: UUID?
    /// `true` when the conflict occurred while rating the active card (deck has not
    /// advanced yet); `false` when it occurred during a background/manual flush of an
    /// already-advanced rating.
    public let advanceDeckOnResolve: Bool

    public init(
        id: UUID = UUID(),
        card: StudyFlashcard,
        rating: StudyCardRating,
        schedule: StudyScheduleResult,
        serverVersion: String?,
        actorLabel: String?,
        message: String,
        queuedUpdateID: UUID? = nil,
        memoryUpdateID: UUID? = nil,
        advanceDeckOnResolve: Bool = true
    ) {
        self.id = id
        self.card = card
        self.rating = rating
        self.schedule = schedule
        self.serverVersion = serverVersion
        self.actorLabel = actorLabel
        self.message = message
        self.queuedUpdateID = queuedUpdateID
        self.memoryUpdateID = memoryUpdateID
        self.advanceDeckOnResolve = advanceDeckOnResolve
    }
}

/// Result summary returned by `NativeStudyDeckStore.flushPendingUpdates(profile:)`.
public struct StudyMemoryFlushReport: Equatable, Sendable {
    public let attempted: Int
    public let succeeded: Int
    public let conflicts: Int
    public let retryableFailures: Int
    public let permanentFailures: Int
    public let pausedForAuth: Bool
    public let pausedForOffline: Bool
    public let remainingMemoryUnsynced: Int
    public let remainingPersistedQueued: Int

    public init(
        attempted: Int = 0,
        succeeded: Int = 0,
        conflicts: Int = 0,
        retryableFailures: Int = 0,
        permanentFailures: Int = 0,
        pausedForAuth: Bool = false,
        pausedForOffline: Bool = false,
        remainingMemoryUnsynced: Int = 0,
        remainingPersistedQueued: Int = 0
    ) {
        self.attempted = attempted
        self.succeeded = succeeded
        self.conflicts = conflicts
        self.retryableFailures = retryableFailures
        self.permanentFailures = permanentFailures
        self.pausedForAuth = pausedForAuth
        self.pausedForOffline = pausedForOffline
        self.remainingMemoryUnsynced = remainingMemoryUnsynced
        self.remainingPersistedQueued = remainingPersistedQueued
    }
}

/// Aggregated payload decoded from `GET [/h/<hostId>]/api/notes/vaults/:id/learning/status`.
public struct StudyLearningStatusSnapshot: Equatable, Sendable {
    public let vaultID: String
    public let asOf: String
    public let totalLessons: Int
    public let masteredCount: Int
    public let dueCount: Int
    public let overdueCount: Int
    public let dueForReview: [StudyFlashcard]
    public let unlockedNext: [StudyFlashcard]
    public let allTrackLessons: [StudyFlashcard]

    public init(
        vaultID: String,
        asOf: String,
        totalLessons: Int = 0,
        masteredCount: Int = 0,
        dueCount: Int = 0,
        overdueCount: Int = 0,
        dueForReview: [StudyFlashcard] = [],
        unlockedNext: [StudyFlashcard] = [],
        allTrackLessons: [StudyFlashcard] = []
    ) {
        self.vaultID = vaultID
        self.asOf = asOf
        self.totalLessons = totalLessons
        self.masteredCount = masteredCount
        self.dueCount = dueCount
        self.overdueCount = overdueCount
        self.dueForReview = dueForReview
        self.unlockedNext = unlockedNext
        self.allTrackLessons = allTrackLessons
    }
}

/// Outcome of rating a card inside `NativeStudyDeckStore`.
public enum StudyCardRateOutcome: Equatable, Sendable {
    case syncedOnline(StudyScheduleResult)
    case queuedOffline(StudyScheduleResult, persistedToDisk: Bool)
    case conflict(StudyDeckConflictState)
    case deniedWhileLocked
    case unauthorized
    case failed(String)
}

// MARK: - Service Protocol & Authenticated Client

public protocol NativeStudyDeckService: Sendable {
    func fetchLearningStatus(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        asOfDate: String
    ) async throws -> StudyLearningStatusSnapshot

    func fetchLessonNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument

    func syncMastery(
        profile: ServerProfile,
        update: QueuedMasteryUpdate
    ) async -> StudyMasterySyncOutcome
}

private struct LearningStatusStatsDTO: Decodable {
    let totalLessons: Int?
    let masteredCount: Int?
    let dueCount: Int?
    let overdueCount: Int?
}

private struct LearningPrereqDTO: Decodable {
    let target: String
    let resolvedPath: String?
    let title: String
    let mastery: Int?
    let met: Bool
}

private struct LearningLessonDTO: Decodable {
    let path: String
    let title: String
    let track: String
    let trackTitle: String
    let mastery: Int
    let lastReviewed: String?
    let nextReview: String?
    let due: Bool
    let overdueDays: Int
    let unlocked: Bool
    let prereqs: [LearningPrereqDTO]?
}

private struct LearningTrackDTO: Decodable {
    let lessons: [LearningLessonDTO]
}

private struct LearningStatusResponseDTO: Decodable {
    let vaultId: String
    let asOf: String
    let stats: LearningStatusStatsDTO?
    let tracks: [LearningTrackDTO]?
    let dueForReview: [LearningLessonDTO]
    let unlockedNext: [LearningLessonDTO]?
}

public struct NativeStudyDeckClient: NativeStudyDeckService, Sendable {
    private let transport: HeadlessHTTPTransport
    private let masteryTransport: StudyMasteryTransport
    private let notesClient: NativeNotesClient
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        masteryTransport: StudyMasteryTransport? = nil,
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.masteryTransport = masteryTransport ?? URLSessionStudyMasteryTransport(cookieProvider: cookieProvider)
        self.notesClient = NativeNotesClient(transport: transport, cookieProvider: cookieProvider)
    }

    public func fetchLearningStatus(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        asOfDate: String
    ) async throws -> StudyLearningStatusSnapshot {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            throw NativeNotesError.notConfigured
        }
        guard let cookie = await cookieProvider.cookieHeader(for: baseURL),
              !cookie.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw NativeNotesError.unauthorized
        }
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else {
            throw NativeNotesError.notConfigured
        }

        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let encAsOf = AttentionInboxRequestBuilder.encodeQueryValue(asOfDate)
        guard let req = AttentionInboxRequestBuilder.getRequest(
            baseURLString: profile.urlString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/learning/status?asOf=\(encAsOf)",
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }

        let (data, http): (Data, HTTPURLResponse)
        do {
            (data, http) = try await transport.data(for: req, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            if err == .crossOriginRedirectRefused { throw NativeNotesError.crossOriginRedirectRefused }
            if err == .signedOut { throw NativeNotesError.unauthorized }
            throw NativeNotesError.offline(err.localizedDescription)
        } catch {
            throw NativeNotesError.offline(error.localizedDescription)
        }

        if http.statusCode == 401 || http.statusCode == 403 {
            throw NativeNotesError.unauthorized
        }
        guard (200...299).contains(http.statusCode) else {
            throw NativeNotesError.serverError(statusCode: http.statusCode, message: "Could not load learning status.")
        }
        guard let decoded = try? JSONDecoder().decode(LearningStatusResponseDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode learning status.")
        }

        func convert(_ dto: LearningLessonDTO) -> StudyFlashcard? {
            guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(dto.path) else {
                return nil
            }
            let prereqs = (dto.prereqs ?? []).map {
                StudyCardPrereq(
                    target: $0.target,
                    resolvedPath: $0.resolvedPath,
                    title: $0.title,
                    mastery: $0.mastery,
                    met: $0.met
                )
            }
            return StudyFlashcard(
                vaultID: vaultID,
                vaultName: vaultName,
                hostID: hostID,
                path: cleanPath,
                title: dto.title,
                track: dto.track,
                trackTitle: dto.trackTitle,
                mastery: dto.mastery,
                lastReviewed: dto.lastReviewed,
                nextReview: dto.nextReview,
                due: dto.due,
                overdueDays: dto.overdueDays,
                unlocked: dto.unlocked,
                prereqs: prereqs,
                promptCues: prereqs.prefix(3).map { "Prerequisite: \($0.title)" },
                isContentLoaded: false,
                isOfflineCard: false
            )
        }

        let due = decoded.dueForReview.compactMap(convert)
        let unlocked = (decoded.unlockedNext ?? []).compactMap(convert)
        let allTrack = (decoded.tracks ?? []).flatMap(\.lessons).compactMap(convert)

        return StudyLearningStatusSnapshot(
            vaultID: decoded.vaultId,
            asOf: decoded.asOf,
            totalLessons: decoded.stats?.totalLessons ?? allTrack.count,
            masteredCount: decoded.stats?.masteredCount ?? 0,
            dueCount: decoded.stats?.dueCount ?? due.count,
            overdueCount: decoded.stats?.overdueCount ?? 0,
            dueForReview: due,
            unlockedNext: unlocked,
            allTrackLessons: allTrack
        )
    }

    public func fetchLessonNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        try await notesClient.readNote(
            profile: profile,
            vaultID: vaultID,
            vaultName: vaultName,
            path: path,
            hostID: hostID
        )
    }

    public func syncMastery(
        profile: ServerProfile,
        update: QueuedMasteryUpdate
    ) async -> StudyMasterySyncOutcome {
        await masteryTransport.sync(update: update, profile: profile)
    }
}

// MARK: - Strictly Memory-Only 120 Hz Flashcard Study Deck Store

/// `@MainActor` store powering `NativeFlashcardStudyView` (`PA-396`).
///
/// Security & privacy invariants:
/// - **Strictly memory-only** unless PA-352's opt-in **Cache Recent Notes Offline** toggle
///   (`offlineCache.isEnabled`) is explicitly ON — in which case offline ratings queue into
///   `OfflineStudySyncQueue` (data-protected, backup-excluded) and opened lesson bodies update
///   `OfflineNotesCache`. When the opt-in toggle is OFF, ZERO disk writes occur.
/// - **409 `version_conflict`**: never silently overwrites; parks an explicit
///   `StudyDeckConflictState` requiring human confirmation (**Apply My Rating** vs **Keep Server**).
/// - **Immediate App Lock / logout / switch / delete wipe** with monotonic `stateGeneration`.
@MainActor
public final class NativeStudyDeckStore: ObservableObject {
    @Published public private(set) var vaultID: String?
    @Published public private(set) var vaultName: String = ""
    @Published public private(set) var hostID: String?

    @Published public private(set) var cards: [StudyFlashcard] = []
    @Published public private(set) var currentIndex: Int = 0
    @Published public var isCardFlipped: Bool = false

    @Published public private(set) var reviewedCount: Int = 0
    @Published public private(set) var initialDeckSize: Int = 0
    @Published public private(set) var ratingCounts: [StudyCardRating: Int] = [:]
    @Published public private(set) var syncedOnlineCount: Int = 0
    @Published public private(set) var queuedOfflineCount: Int = 0

    @Published public private(set) var isLoading: Bool = false
    @Published public private(set) var isSubmittingRating: Bool = false
    @Published public private(set) var isFlushingPendingUpdates: Bool = false
    @Published public private(set) var isOfflineMode: Bool = false
    @Published public private(set) var pendingConflict: StudyDeckConflictState?
    @Published public private(set) var statusBanner: String?
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var isAuthenticated: Bool = true
    /// Memory-only pending retries used strictly when `offlineCache.isEnabled == false`
    /// and a transient network drop happens mid-study (wiped immediately on lock/logout/dismiss).
    @Published public private(set) var memoryOnlyUnsyncedUpdates: [QueuedMasteryUpdate] = []
    /// Non-sensitive count of memory-only unsynced ratings cleared when App Lock engaged
    /// while opt-in Offline Cache was OFF, surfaced to the user only after unlock.
    @Published public private(set) var unsyncedMemoryDiscardCountOnLastLock: Int = 0

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeStudyDeckService
    private let offlineCache: OfflineNotesCache
    private let studyQueue: OfflineStudySyncQueue
    private var stateGeneration: UInt64 = 0
    private var networkOnlineProvider: (() -> Bool)?
    private var lastKnownOnline: Bool = true

    public init(
        service: NativeStudyDeckService,
        offlineCache: OfflineNotesCache = OfflineNotesCache(),
        studyQueue: OfflineStudySyncQueue = OfflineStudySyncQueue()
    ) {
        self.service = service
        self.offlineCache = offlineCache
        self.studyQueue = studyQueue
    }

    public func configureNetworkOnlineProvider(_ provider: @escaping () -> Bool) {
        self.networkOnlineProvider = provider
    }

    public var unsyncedMemoryCount: Int {
        memoryOnlyUnsyncedUpdates.count
    }

    public var hasUnsyncedMemoryUpdates: Bool {
        !memoryOnlyUnsyncedUpdates.isEmpty
    }

    public var hasPendingRetryableUpdates: Bool {
        !memoryOnlyUnsyncedUpdates.isEmpty || (offlineCache.isEnabled && queuedOfflineCount > 0)
    }

    public var isOfflineCacheEnabled: Bool {
        offlineCache.isEnabled
    }

    public var currentCard: StudyFlashcard? {
        guard !isLocked, currentIndex >= 0, currentIndex < cards.count else { return nil }
        return cards[currentIndex]
    }

    public var nextCard: StudyFlashcard? {
        guard !isLocked, currentIndex + 1 < cards.count else { return nil }
        return cards[currentIndex + 1]
    }

    public var isDeckComplete: Bool {
        !isLoading && !cards.isEmpty && currentIndex >= cards.count
    }

    public var progressFraction: Double {
        guard !cards.isEmpty else { return 0 }
        return min(1.0, max(0.0, Double(currentIndex) / Double(cards.count)))
    }

    public var remainingCount: Int {
        max(0, cards.count - currentIndex)
    }

    // MARK: - Lifecycle & App Lock Wipes

    public func clearAll() {
        stateGeneration &+= 1
        vaultID = nil
        vaultName = ""
        hostID = nil
        cards = []
        currentIndex = 0
        isCardFlipped = false
        reviewedCount = 0
        initialDeckSize = 0
        ratingCounts = [:]
        syncedOnlineCount = 0
        queuedOfflineCount = 0
        isLoading = false
        isSubmittingRating = false
        isFlushingPendingUpdates = false
        isOfflineMode = false
        pendingConflict = nil
        statusBanner = nil
        errorMessage = nil
        memoryOnlyUnsyncedUpdates = []
    }

    public func acknowledgeUnsyncedMemoryDiscardNotice() {
        unsyncedMemoryDiscardCountOnLastLock = 0
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            let droppedMemoryCount = memoryOnlyUnsyncedUpdates.count
            clearAll()
            unsyncedMemoryDiscardCountOnLastLock = droppedMemoryCount
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        isAuthenticated = authenticated
        if !authenticated {
            unsyncedMemoryDiscardCountOnLastLock = 0
            clearAll()
        }
    }

    public func handleServerSwitched() {
        unsyncedMemoryDiscardCountOnLastLock = 0
        clearAll()
    }

    public func handleServerDeleted() {
        unsyncedMemoryDiscardCountOnLastLock = 0
        clearAll()
    }

    // MARK: - Load Deck (Online `GET .../learning/status` + Offline Cache Fallback)

    public func loadDeck(
        profile: ServerProfile?,
        vaultID: String?,
        vaultName: String = "Knowledge Studio",
        hostID: String? = nil,
        focusPath: String? = nil,
        includePracticeFallback: Bool = true,
        isOnline: Bool = true,
        asOfDate: String? = nil
    ) async {
        guard AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: isLocked),
              let profile else {
            clearAll()
            return
        }

        let startGen = stateGeneration
        let today = asOfDate ?? StudyCardScheduler.formatLocalISODate()
        self.lastKnownOnline = isOnline
        self.unsyncedMemoryDiscardCountOnLastLock = 0
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.cards = []
        self.currentIndex = 0
        self.isCardFlipped = false
        self.reviewedCount = 0
        self.ratingCounts = [:]
        self.syncedOnlineCount = 0
        self.queuedOfflineCount = 0
        self.memoryOnlyUnsyncedUpdates = []
        self.pendingConflict = nil
        self.errorMessage = nil
        self.statusBanner = nil
        self.isLoading = true

        guard isOnline, let vaultID, !vaultID.isEmpty else {
            loadOfflineFallbackDeck(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID,
                focusPath: focusPath,
                asOfDate: today,
                banner: isOnline ? "Showing cached lessons." : "Offline study mode — ratings queue for sync."
            )
            return
        }

        do {
            let status = try await service.fetchLearningStatus(
                profile: profile,
                vaultID: vaultID,
                vaultName: vaultName,
                hostID: hostID,
                asOfDate: today
            )
            guard !isLocked, stateGeneration == startGen else { return }

            var deck = buildPrioritizedDeck(
                from: status,
                focusPath: focusPath,
                includePracticeFallback: includePracticeFallback
            )

            // Hydrate immediately from opt-in OfflineNotesCache if available (zero network delay).
            if offlineCache.isEnabled {
                let serverID = profile.id.uuidString.lowercased()
                let cached = offlineCache.notes(forServerID: serverID)
                let cachedByPath = Dictionary(
                    uniqueKeysWithValues: cached
                        .filter { $0.vaultId == vaultID && $0.hostId == hostID }
                        .map { ($0.path, $0) }
                )
                for idx in deck.indices {
                    if let hit = cachedByPath[deck[idx].path] {
                        let extracted = StudyFlashcardExtractor.extract(
                            from: hit.markdown,
                            fallbackPrereqs: deck[idx].prereqs
                        )
                        deck[idx].version = OfflineNoteRequestValidator.sanitizeVersion(hit.version)
                        deck[idx].promptCues = extracted.promptCues
                        deck[idx].answerMarkdown = extracted.answerMarkdown
                        deck[idx].isContentLoaded = true
                        deck[idx].isLoadingContent = false
                        deck[idx].contentLoadError = nil
                    }
                }
                self.queuedOfflineCount = studyQueue.pendingCount(forServerID: serverID)
            }

            self.cards = deck
            self.initialDeckSize = deck.count
            self.isOfflineMode = false
            self.isLoading = false
            if deck.isEmpty {
                self.statusBanner = "No Knowledge Studio lessons found in \(vaultName)."
            } else if status.dueForReview.isEmpty {
                self.statusBanner = "All caught up on due reviews — practicing unlocked lessons."
            }

            await prefetchCardContents(around: 0, profile: profile, startGen: startGen)
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            loadOfflineFallbackDeck(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID,
                focusPath: focusPath,
                asOfDate: today,
                banner: "Offline study mode — ratings will sync on reconnect."
            )
        }
    }

    /// Flips the current card between front (recall prompt) and back (answer takeaways).
    public func flipCurrentCard() {
        guard !isLocked, currentCard != nil else { return }
        isCardFlipped.toggle()
    }

    /// Explicitly rates the current card (`Again / Hard / Good / Easy`), immediately syncing
    /// via `PATCH .../learning/mastery` when online or queueing into `OfflineStudySyncQueue`
    /// (only when PA-352's opt-in offline cache is enabled) or in-memory retry buffer when
    /// offline (strictly obeying opt-in disk cache rules and 409 conflict confirmation).
    @discardableResult
    public func rateCurrentCard(
        _ rating: StudyCardRating,
        profile: ServerProfile?,
        asOfDate: String? = nil,
        isOnline: Bool? = nil
    ) async -> StudyCardRateOutcome {
        guard AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard let profile, let card = currentCard else {
            return .failed("No active flashcard to rate.")
        }
        guard !isSubmittingRating else {
            return .failed("Rating sync already in progress.")
        }

        let startGen = stateGeneration
        let today = asOfDate ?? StudyCardScheduler.formatLocalISODate()
        let schedule = StudyCardScheduler.schedule(
            currentMastery: card.mastery,
            rating: rating,
            asOfDate: today
        )
        let serverID = profile.id.uuidString.lowercased()
        let effectiveBaseVersion = OfflineNoteRequestValidator.sanitizeVersion(card.version) ?? (offlineCache.isEnabled
            ? OfflineNoteRequestValidator.sanitizeVersion(
                offlineCache.cachedVersion(
                    forServerID: serverID,
                    hostId: card.hostID,
                    vaultId: card.vaultID,
                    path: card.path
                )
            )
            : nil)

        guard let effectiveBaseVersion else {
            let message = "Cannot rate until the latest note version is loaded."
            if currentIndex < cards.count, cards[currentIndex].id == card.id, !cards[currentIndex].isLoadingContent {
                cards[currentIndex].contentLoadError = cards[currentIndex].contentLoadError
                    ?? "Note version unavailable — click Retry before rating."
            }
            errorMessage = message
            return .failed(message)
        }

        let update = QueuedMasteryUpdate(
            serverId: serverID,
            hostId: card.hostID,
            vaultId: card.vaultID,
            path: card.path,
            noteTitle: card.title,
            mastery: schedule.mastery,
            lastReviewed: schedule.lastReviewed,
            nextReview: schedule.nextReview,
            baseVersion: effectiveBaseVersion,
            originSerialized: profile.origin?.serialized,
            serverLabel: profile.name
        )

        let effectiveOnline = isOnline ?? networkOnlineProvider?() ?? lastKnownOnline
        if !effectiveOnline {
            isOfflineMode = true
            let persisted = enqueueOfflineRating(update: update, card: card, profile: profile)
            advanceDeckAfterRating(rating: rating, schedule: schedule, newVersion: effectiveBaseVersion)
            if persisted {
                queuedOfflineCount = studyQueue.pendingCount(forServerID: serverID)
                statusBanner = "Saved offline (\(queuedOfflineCount) queued on disk for sync)."
            } else {
                statusBanner = memoryOnlyBannerMessage()
            }
            return .queuedOffline(schedule, persistedToDisk: persisted)
        }

        isSubmittingRating = true
        defer { isSubmittingRating = false }
        errorMessage = nil

        let outcome = await service.syncMastery(profile: profile, update: update)
        guard !isLocked, stateGeneration == startGen else {
            return .deniedWhileLocked
        }

        switch outcome {
        case .succeeded(let newVersion, let confirmedMastery, let confirmedLast, let confirmedNext):
            isOfflineMode = false
            // Drop any superseded in-memory retry AND any stale disk-queued entry (including
            // parked 409 conflicts) for this exact note BEFORE flushing remaining pending items
            // so an older offline rating can never trigger a spurious conflict or clobber mastery.
            memoryOnlyUnsyncedUpdates.removeAll { $0.noteKey == update.noteKey }
            studyQueue.removeForNote(
                serverId: serverID,
                hostId: card.hostID,
                vaultId: card.vaultID,
                path: card.path
            )
            queuedOfflineCount = offlineCache.isEnabled ? studyQueue.pendingCount(forServerID: serverID) : 0
            updateCardVersionInDeck(noteKey: update.noteKey, serverID: serverID, newVersion: newVersion)
            if offlineCache.isEnabled {
                offlineCache.updateLessonMetadata(
                    forServerID: serverID,
                    hostId: card.hostID,
                    vaultId: card.vaultID,
                    path: card.path,
                    mastery: confirmedMastery,
                    lastReviewed: confirmedLast,
                    nextReview: confirmedNext,
                    version: newVersion
                )
            }
            let confirmedSchedule = StudyScheduleResult(
                mastery: confirmedMastery,
                lastReviewed: confirmedLast ?? schedule.lastReviewed,
                nextReview: confirmedNext ?? schedule.nextReview,
                intervalDays: schedule.intervalDays,
                requeueInSession: schedule.requeueInSession
            )
            syncedOnlineCount += 1
            statusBanner = "Synced L\(confirmedMastery) · Next review \(confirmedSchedule.nextReview)"
            advanceDeckAfterRating(rating: rating, schedule: confirmedSchedule, newVersion: newVersion)
            // Connectivity is confirmed back — flush any earlier unsynced ratings automatically.
            if hasPendingRetryableUpdates {
                _ = await flushPendingUpdates(profile: profile)
                guard !isLocked, stateGeneration == startGen else { return .deniedWhileLocked }
            }
            await prefetchCardContents(around: currentIndex, profile: profile, startGen: startGen)
            return .syncedOnline(confirmedSchedule)

        case .versionConflict(let serverVersion, let actorLabel, let message):
            isOfflineMode = false
            // Never silently overwrite: park in OfflineStudySyncQueue (if opt-in cache is on)
            // with `conflictServerVersion` preserved and present explicit confirmation to the user.
            var queuedID: UUID?
            if offlineCache.isEnabled,
               let enqueued = studyQueue.enqueue(
                   serverId: serverID,
                   hostId: card.hostID,
                   vaultId: card.vaultID,
                   path: card.path,
                   noteTitle: card.title,
                   mastery: schedule.mastery,
                   lastReviewed: schedule.lastReviewed,
                   nextReview: schedule.nextReview,
                   baseVersion: effectiveBaseVersion,
                   originSerialized: profile.origin?.serialized,
                   serverLabel: profile.name
               ) {
                _ = studyQueue.parkConflict(
                    id: enqueued.id,
                    serverVersion: serverVersion,
                    actorLabel: actorLabel,
                    message: message
                )
                queuedID = enqueued.id
                queuedOfflineCount = studyQueue.pendingCount(forServerID: serverID)
            }
            let conflict = StudyDeckConflictState(
                card: card,
                rating: rating,
                schedule: schedule,
                serverVersion: serverVersion,
                actorLabel: actorLabel,
                message: message,
                queuedUpdateID: queuedID,
                memoryUpdateID: nil,
                advanceDeckOnResolve: true
            )
            pendingConflict = conflict
            return .conflict(conflict)

        case .needsAuth:
            clearAll()
            isAuthenticated = false
            errorMessage = "Sign in required to save flashcard progress."
            onUnauthorized?()
            return .unauthorized

        case .connectivityFailure, .retryableFailure:
            isOfflineMode = true
            let persisted = enqueueOfflineRating(update: update, card: card, profile: profile)
            if persisted {
                queuedOfflineCount = studyQueue.pendingCount(forServerID: serverID)
                statusBanner = "Connection lost — queued rating offline (\(queuedOfflineCount) pending on disk)."
            } else {
                statusBanner = memoryOnlyBannerMessage(prefix: "Connection lost — ")
            }
            advanceDeckAfterRating(rating: rating, schedule: schedule, newVersion: effectiveBaseVersion)
            return .queuedOffline(schedule, persistedToDisk: persisted)

        case .permanentFailure(let msg):
            errorMessage = msg
            return .failed(msg)
        }
    }

    /// Explicitly confirms applying the user's rating over a `409 version_conflict`
    /// using the server's reported latest version (`conflict.serverVersion`).
    @discardableResult
    public func resolveConflictApplyMine(profile: ServerProfile?) async -> StudyCardRateOutcome {
        guard AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard let profile, let conflict = pendingConflict else {
            return .failed("No active mastery conflict to resolve.")
        }
        guard let confirmedVersion = OfflineNoteRequestValidator.sanitizeVersion(conflict.serverVersion) else {
            let msg = "Server did not return a current note version. Choose Keep Server to reload before retrying."
            errorMessage = msg
            return .failed(msg)
        }
        let startGen = stateGeneration
        let serverID = profile.id.uuidString.lowercased()

        let retryUpdate = QueuedMasteryUpdate(
            id: conflict.memoryUpdateID ?? UUID(),
            serverId: serverID,
            hostId: conflict.card.hostID,
            vaultId: conflict.card.vaultID,
            path: conflict.card.path,
            noteTitle: conflict.card.title,
            mastery: conflict.schedule.mastery,
            lastReviewed: conflict.schedule.lastReviewed,
            nextReview: conflict.schedule.nextReview,
            baseVersion: confirmedVersion,
            originSerialized: profile.origin?.serialized,
            serverLabel: profile.name
        )

        isSubmittingRating = true
        defer { isSubmittingRating = false }
        errorMessage = nil

        let outcome = await service.syncMastery(profile: profile, update: retryUpdate)
        guard !isLocked, stateGeneration == startGen else { return .deniedWhileLocked }

        switch outcome {
        case .succeeded(let newVersion, let confirmedMastery, let confirmedLast, let confirmedNext):
            isOfflineMode = false
            if let qid = conflict.queuedUpdateID {
                studyQueue.remove(id: qid)
            }
            studyQueue.removeForNote(
                serverId: serverID,
                hostId: conflict.card.hostID,
                vaultId: conflict.card.vaultID,
                path: conflict.card.path
            )
            queuedOfflineCount = offlineCache.isEnabled ? studyQueue.pendingCount(forServerID: serverID) : 0
            if let memID = conflict.memoryUpdateID {
                memoryOnlyUnsyncedUpdates.removeAll { $0.id == memID || $0.noteKey == retryUpdate.noteKey }
            } else {
                memoryOnlyUnsyncedUpdates.removeAll { $0.noteKey == retryUpdate.noteKey }
            }
            updateCardVersionInDeck(noteKey: retryUpdate.noteKey, serverID: serverID, newVersion: newVersion)
            if offlineCache.isEnabled {
                offlineCache.updateLessonMetadata(
                    forServerID: serverID,
                    hostId: conflict.card.hostID,
                    vaultId: conflict.card.vaultID,
                    path: conflict.card.path,
                    mastery: confirmedMastery,
                    lastReviewed: confirmedLast,
                    nextReview: confirmedNext,
                    version: newVersion
                )
            }
            pendingConflict = nil
            syncedOnlineCount += 1
            statusBanner = "Resolved conflict — saved L\(confirmedMastery)."
            if conflict.advanceDeckOnResolve {
                advanceDeckAfterRating(rating: conflict.rating, schedule: conflict.schedule, newVersion: newVersion)
            }
            if hasPendingRetryableUpdates {
                _ = await flushPendingUpdates(profile: profile)
                guard !isLocked, stateGeneration == startGen else { return .deniedWhileLocked }
            }
            await prefetchCardContents(around: currentIndex, profile: profile, startGen: startGen)
            return .syncedOnline(conflict.schedule)

        case .needsAuth:
            clearAll()
            isAuthenticated = false
            errorMessage = "Sign in required to save flashcard progress."
            onUnauthorized?()
            return .unauthorized

        case .connectivityFailure, .retryableFailure:
            pendingConflict = nil
            isOfflineMode = true
            let persisted: Bool
            if offlineCache.isEnabled {
                if let qid = conflict.queuedUpdateID {
                    persisted = studyQueue.resolveConflictApplyMine(
                        id: qid,
                        confirmedServerVersion: confirmedVersion
                    ) != nil
                } else {
                    persisted = studyQueue.enqueue(
                        serverId: serverID,
                        hostId: retryUpdate.hostId,
                        vaultId: retryUpdate.vaultId,
                        path: retryUpdate.path,
                        noteTitle: retryUpdate.noteTitle,
                        mastery: retryUpdate.mastery,
                        lastReviewed: retryUpdate.lastReviewed,
                        nextReview: retryUpdate.nextReview,
                        baseVersion: confirmedVersion,
                        originSerialized: retryUpdate.originSerialized,
                        serverLabel: retryUpdate.serverLabel
                    ) != nil
                }
                if persisted {
                    offlineCache.updateLessonMetadata(
                        forServerID: serverID,
                        hostId: conflict.card.hostID,
                        vaultId: conflict.card.vaultID,
                        path: conflict.card.path,
                        mastery: retryUpdate.mastery,
                        lastReviewed: retryUpdate.lastReviewed,
                        nextReview: retryUpdate.nextReview
                    )
                    queuedOfflineCount = studyQueue.pendingCount(forServerID: serverID)
                    statusBanner = "Connection lost — confirmed rating queued offline (\(queuedOfflineCount) pending on disk)."
                } else {
                    upsertMemoryOnlyUpdate(retryUpdate, overrideBaseVersion: true)
                    statusBanner = memoryOnlyBannerMessage(prefix: "Connection lost — ")
                }
            } else {
                // Opt-in Offline Cache is OFF: never write to disk, and NEVER drop the confirmed
                // rating — hold it in memory with `confirmedVersion` preserved for retry.
                upsertMemoryOnlyUpdate(retryUpdate, overrideBaseVersion: true)
                persisted = false
                statusBanner = memoryOnlyBannerMessage(prefix: "Connection lost — ")
            }
            if conflict.advanceDeckOnResolve {
                advanceDeckAfterRating(rating: conflict.rating, schedule: conflict.schedule, newVersion: confirmedVersion)
            }
            return .queuedOffline(conflict.schedule, persistedToDisk: persisted)

        case .versionConflict(let newerVersion, let actor, let msg):
            isOfflineMode = false
            if let qid = conflict.queuedUpdateID {
                _ = studyQueue.parkConflict(
                    id: qid,
                    serverVersion: newerVersion,
                    actorLabel: actor,
                    message: msg
                )
            }
            let updatedConflict = StudyDeckConflictState(
                card: conflict.card,
                rating: conflict.rating,
                schedule: conflict.schedule,
                serverVersion: newerVersion,
                actorLabel: actor,
                message: msg,
                queuedUpdateID: conflict.queuedUpdateID,
                memoryUpdateID: conflict.memoryUpdateID,
                advanceDeckOnResolve: conflict.advanceDeckOnResolve
            )
            pendingConflict = updatedConflict
            return .conflict(updatedConflict)

        case .permanentFailure(let msg):
            if let qid = conflict.queuedUpdateID {
                studyQueue.remove(id: qid)
            }
            if let memID = conflict.memoryUpdateID {
                memoryOnlyUnsyncedUpdates.removeAll { $0.id == memID }
            }
            pendingConflict = nil
            errorMessage = msg
            return .failed(msg)
        }
    }

    /// Explicitly discards the user's conflicting local rating and reloads the latest server note.
    public func resolveConflictKeepServer(profile: ServerProfile?) async {
        guard !isLocked, let conflict = pendingConflict else { return }
        let startGen = stateGeneration
        if let qid = conflict.queuedUpdateID {
            studyQueue.remove(id: qid)
            if !conflict.advanceDeckOnResolve {
                queuedOfflineCount = max(0, queuedOfflineCount - 1)
            }
        }
        if let memID = conflict.memoryUpdateID {
            memoryOnlyUnsyncedUpdates.removeAll { $0.id == memID }
        }
        pendingConflict = nil
        statusBanner = "Kept server version for \(conflict.card.title)."
        if let profile, let idx = cards.firstIndex(where: { $0.id == conflict.card.id }) {
            await hydrateCard(at: idx, profile: profile, startGen: startGen)
        }
        guard !isLocked, stateGeneration == startGen else { return }
        if let profile, hasPendingRetryableUpdates {
            _ = await flushPendingUpdates(profile: profile)
        }
    }

    /// Retries flushing pending study ratings (in-memory unsynced updates when Offline Cache is OFF,
    /// and/or persisted `OfflineStudySyncQueue` items when Offline Cache is ON), preserving each
    /// item's `baseVersion`, surfacing `409 version_conflict` for explicit user confirmation,
    /// and exiting `isOfflineMode` on success.
    @discardableResult
    public func flushPendingUpdates(profile: ServerProfile?) async -> StudyMemoryFlushReport {
        guard AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: isLocked),
              isAuthenticated,
              let profile else {
            return StudyMemoryFlushReport(
                remainingMemoryUnsynced: memoryOnlyUnsyncedUpdates.count,
                remainingPersistedQueued: queuedOfflineCount
            )
        }
        guard !isFlushingPendingUpdates else {
            return StudyMemoryFlushReport(
                remainingMemoryUnsynced: memoryOnlyUnsyncedUpdates.count,
                remainingPersistedQueued: queuedOfflineCount
            )
        }
        guard pendingConflict == nil else {
            return StudyMemoryFlushReport(
                remainingMemoryUnsynced: memoryOnlyUnsyncedUpdates.count,
                remainingPersistedQueued: queuedOfflineCount
            )
        }

        let startGen = stateGeneration
        let serverID = profile.id.uuidString.lowercased()
        let targetOrigin = profile.origin?.serialized.lowercased()

        isFlushingPendingUpdates = true
        defer { isFlushingPendingUpdates = false }
        errorMessage = nil

        var attempted = 0
        var succeeded = 0
        var conflicts = 0
        var retryableFailures = 0
        var permanentFailures = 0
        var pausedForAuth = false
        var pausedForOffline = false

        // 1. Flush memory-only unsynced ratings sequentially (strictly zero disk writes).
        let candidateIDs = memoryOnlyUnsyncedUpdates.map(\.id)
        for itemID in candidateIDs {
            guard !isLocked, stateGeneration == startGen else { break }
            guard let sentItem = memoryOnlyUnsyncedUpdates.first(where: { $0.id == itemID }) else {
                continue
            }
            // Refuse cross-server / cross-origin flush.
            guard sentItem.serverId == serverID else { continue }
            if let boundOrigin = sentItem.originSerialized, let targetOrigin, boundOrigin != targetOrigin {
                memoryOnlyUnsyncedUpdates.removeAll { $0.id == itemID }
                permanentFailures += 1
                errorMessage = "Discarded unsynced rating for a different server origin."
                continue
            }
            guard OfflineNoteRequestValidator.sanitizeVersion(sentItem.baseVersion) != nil else {
                memoryOnlyUnsyncedUpdates.removeAll { $0.id == itemID }
                permanentFailures += 1
                errorMessage = "Skipped unsynced rating missing a note version."
                continue
            }

            let sentRevision = sentItem.revision
            attempted += 1
            let outcome = await service.syncMastery(profile: profile, update: sentItem)
            guard !isLocked, stateGeneration == startGen else {
                return StudyMemoryFlushReport(
                    attempted: attempted,
                    succeeded: succeeded,
                    conflicts: conflicts,
                    retryableFailures: retryableFailures,
                    permanentFailures: permanentFailures,
                    pausedForAuth: pausedForAuth,
                    pausedForOffline: pausedForOffline,
                    remainingMemoryUnsynced: memoryOnlyUnsyncedUpdates.count,
                    remainingPersistedQueued: queuedOfflineCount
                )
            }

            switch outcome {
            case .succeeded(let newVersion, _, _, _):
                isOfflineMode = false
                succeeded += 1
                syncedOnlineCount += 1
                studyQueue.removeForNote(
                    serverId: serverID,
                    hostId: sentItem.hostId,
                    vaultId: sentItem.vaultId,
                    path: sentItem.path
                )
                updateCardVersionInDeck(noteKey: sentItem.noteKey, serverID: serverID, newVersion: newVersion)
                if let idx = memoryOnlyUnsyncedUpdates.firstIndex(where: { $0.id == sentItem.id }) {
                    if memoryOnlyUnsyncedUpdates[idx].revision == sentRevision {
                        memoryOnlyUnsyncedUpdates.remove(at: idx)
                    } else if !newVersion.isEmpty {
                        // Newer local edit arrived while this PATCH was in flight: advance baseVersion.
                        memoryOnlyUnsyncedUpdates[idx].baseVersion = newVersion
                    }
                }

            case .versionConflict(let serverVersion, let actorLabel, let message):
                isOfflineMode = false
                conflicts += 1
                let conflictCard = cards.first(where: {
                    $0.vaultID == sentItem.vaultId && $0.hostID == sentItem.hostId && $0.path == sentItem.path
                }) ?? StudyFlashcard(
                    vaultID: sentItem.vaultId,
                    vaultName: vaultName.isEmpty ? "Knowledge Studio" : vaultName,
                    hostID: sentItem.hostId,
                    path: sentItem.path,
                    title: sentItem.noteTitle,
                    mastery: sentItem.mastery,
                    lastReviewed: sentItem.lastReviewed,
                    nextReview: sentItem.nextReview,
                    version: sentItem.baseVersion
                )
                let conflictSchedule = StudyScheduleResult(
                    mastery: sentItem.mastery,
                    lastReviewed: sentItem.lastReviewed ?? StudyCardScheduler.formatLocalISODate(),
                    nextReview: sentItem.nextReview ?? StudyCardScheduler.formatLocalISODate(),
                    intervalDays: 1,
                    requeueInSession: false
                )
                pendingConflict = StudyDeckConflictState(
                    card: conflictCard,
                    rating: .good,
                    schedule: conflictSchedule,
                    serverVersion: serverVersion,
                    actorLabel: actorLabel,
                    message: message,
                    queuedUpdateID: nil,
                    memoryUpdateID: sentItem.id,
                    advanceDeckOnResolve: false
                )
                break

            case .needsAuth:
                clearAll()
                isAuthenticated = false
                errorMessage = "Sign in required to save flashcard progress."
                onUnauthorized?()
                pausedForAuth = true

            case .connectivityFailure, .retryableFailure:
                isOfflineMode = true
                retryableFailures += 1
                pausedForOffline = true

            case .permanentFailure(let msg):
                isOfflineMode = false
                memoryOnlyUnsyncedUpdates.removeAll { $0.id == sentItem.id && $0.revision == sentRevision }
                permanentFailures += 1
                errorMessage = msg
            }

            if pausedForAuth || pausedForOffline || pendingConflict != nil {
                break
            }
        }

        // 2. If opt-in Offline Cache is enabled and we did not pause, flush persisted `studyQueue` too.
        if !pausedForAuth && !pausedForOffline && pendingConflict == nil && offlineCache.isEnabled {
            let transport = StudyDeckServiceMasteryTransport(service: service)
            let diskReport = await studyQueue.flush(for: profile, transport: transport, cache: offlineCache)
            guard !isLocked, stateGeneration == startGen else {
                return StudyMemoryFlushReport(
                    attempted: attempted,
                    succeeded: succeeded,
                    conflicts: conflicts,
                    retryableFailures: retryableFailures,
                    permanentFailures: permanentFailures,
                    pausedForAuth: pausedForAuth,
                    pausedForOffline: pausedForOffline,
                    remainingMemoryUnsynced: memoryOnlyUnsyncedUpdates.count,
                    remainingPersistedQueued: queuedOfflineCount
                )
            }
            attempted += diskReport.attempted
            succeeded += diskReport.succeeded
            conflicts += diskReport.conflicts
            retryableFailures += diskReport.retryableFailures
            permanentFailures += diskReport.permanentFailures
            if diskReport.succeeded > 0 {
                syncedOnlineCount += diskReport.succeeded
                queuedOfflineCount = max(0, queuedOfflineCount - diskReport.succeeded)
                isOfflineMode = false
            }
            if diskReport.pausedForAuth {
                clearAll()
                isAuthenticated = false
                errorMessage = "Sign in required to save flashcard progress."
                onUnauthorized?()
                pausedForAuth = true
            } else if diskReport.pausedForOffline {
                isOfflineMode = true
                pausedForOffline = true
            } else if diskReport.conflicts > 0 {
                isOfflineMode = false
                if let conflicted = studyQueue.allItems(forServerID: serverID).first(where: { $0.status == .conflict }) {
                    let conflictCard = cards.first(where: {
                        $0.vaultID == conflicted.vaultId && $0.hostID == conflicted.hostId && $0.path == conflicted.path
                    }) ?? StudyFlashcard(
                        vaultID: conflicted.vaultId,
                        vaultName: vaultName.isEmpty ? "Knowledge Studio" : vaultName,
                        hostID: conflicted.hostId,
                        path: conflicted.path,
                        title: conflicted.noteTitle,
                        mastery: conflicted.mastery,
                        lastReviewed: conflicted.lastReviewed,
                        nextReview: conflicted.nextReview,
                        version: conflicted.baseVersion
                    )
                    let conflictSchedule = StudyScheduleResult(
                        mastery: conflicted.mastery,
                        lastReviewed: conflicted.lastReviewed ?? StudyCardScheduler.formatLocalISODate(),
                        nextReview: conflicted.nextReview ?? StudyCardScheduler.formatLocalISODate(),
                        intervalDays: 1,
                        requeueInSession: false
                    )
                    pendingConflict = StudyDeckConflictState(
                        card: conflictCard,
                        rating: .good,
                        schedule: conflictSchedule,
                        serverVersion: conflicted.conflictServerVersion,
                        actorLabel: conflicted.conflictActorLabel,
                        message: conflicted.lastError ?? "Note changed on the server.",
                        queuedUpdateID: conflicted.id,
                        memoryUpdateID: nil,
                        advanceDeckOnResolve: false
                    )
                }
            }
        }

        let remainingPersisted = offlineCache.isEnabled
            ? studyQueue.allItems(forServerID: serverID).filter {
                $0.status == .pending || $0.status == .failedRetryable
            }.count
            : 0
        if offlineCache.isEnabled {
            queuedOfflineCount = remainingPersisted
        }

        if !pausedForAuth && pendingConflict == nil {
            if pausedForOffline {
                if !memoryOnlyUnsyncedUpdates.isEmpty {
                    statusBanner = memoryOnlyBannerMessage(prefix: "Still offline — ")
                } else if remainingPersisted > 0 {
                    statusBanner = "Still offline — \(remainingPersisted) rating\(remainingPersisted == 1 ? "" : "s") queued on disk for sync."
                }
            } else if succeeded > 0 && memoryOnlyUnsyncedUpdates.isEmpty && remainingPersisted == 0 {
                isOfflineMode = false
                statusBanner = "Synced \(succeeded) pending rating\(succeeded == 1 ? "" : "s")."
            } else if succeeded > 0 {
                isOfflineMode = false
                statusBanner = "Synced \(succeeded) rating\(succeeded == 1 ? "" : "s"); \(memoryOnlyUnsyncedUpdates.count + remainingPersisted) still pending."
            }
        }

        return StudyMemoryFlushReport(
            attempted: attempted,
            succeeded: succeeded,
            conflicts: conflicts,
            retryableFailures: retryableFailures,
            permanentFailures: permanentFailures,
            pausedForAuth: pausedForAuth,
            pausedForOffline: pausedForOffline,
            remainingMemoryUnsynced: memoryOnlyUnsyncedUpdates.count,
            remainingPersistedQueued: remainingPersisted
        )
    }

    /// Responds to network reachability transitions (`NetworkPathObserver`), automatically
    /// flushing pending in-memory or persisted ratings and exiting offline mode when online.
    public func handleNetworkAvailabilityChanged(isOnline: Bool, profile: ServerProfile?) async {
        lastKnownOnline = isOnline
        guard !isLocked, isOnline, let profile else { return }
        let startGen = stateGeneration
        let currentNeedsVersion = currentCard?.canRate == false
        if hasPendingRetryableUpdates {
            _ = await flushPendingUpdates(profile: profile)
            guard !isLocked, stateGeneration == startGen else { return }
        } else if isOfflineMode {
            isOfflineMode = false
            if statusBanner?.localizedCaseInsensitiveContains("offline") == true {
                statusBanner = "Back online — ratings will sync immediately."
            }
        }
        if isOfflineMode || currentNeedsVersion || currentCard?.isContentLoaded == false {
            isOfflineMode = false
            await prefetchCardContents(around: currentIndex, profile: profile, startGen: startGen, retryFailed: true)
        }
    }

    /// Retries fetching the current flashcard's note body and `baseVersion` after a slow or
    /// failed load (or when an offline-cached note was missing a version).
    public func retryCurrentCardLoad(profile: ServerProfile?) async {
        guard !isLocked, let profile, currentIndex >= 0, currentIndex < cards.count else { return }
        let startGen = stateGeneration
        cards[currentIndex].contentLoadError = nil
        errorMessage = nil
        await hydrateCard(at: currentIndex, profile: profile, startGen: startGen)
    }

    /// Restarts the current study deck from card 0 (useful after finishing a session).
    public func restartSession() {
        guard !isLocked, !cards.isEmpty else { return }
        currentIndex = 0
        isCardFlipped = false
        reviewedCount = 0
        ratingCounts = [:]
        statusBanner = nil
    }

    // MARK: - Private Helpers

    private func memoryOnlyBannerMessage(prefix: String = "") -> String {
        let count = memoryOnlyUnsyncedUpdates.count
        let noun = count == 1 ? "rating" : "ratings"
        return "\(prefix)\(count) unsynced \(noun) in memory only (not saved to disk). Retry Sync before closing."
    }

    private func upsertMemoryOnlyUpdate(_ update: QueuedMasteryUpdate, overrideBaseVersion: Bool) {
        if let idx = memoryOnlyUnsyncedUpdates.firstIndex(where: { $0.noteKey == update.noteKey }) {
            var existing = memoryOnlyUnsyncedUpdates[idx]
            existing.noteTitle = update.noteTitle
            existing.mastery = update.mastery
            existing.lastReviewed = update.lastReviewed
            existing.nextReview = update.nextReview
            if overrideBaseVersion {
                existing.baseVersion = update.baseVersion
            } else if existing.baseVersion == nil, let bv = update.baseVersion {
                existing.baseVersion = bv
            }
            if existing.originSerialized == nil {
                existing.originSerialized = update.originSerialized
            }
            if existing.serverLabel == nil {
                existing.serverLabel = update.serverLabel
            }
            existing.revision += 1
            existing.updatedAt = Date()
            memoryOnlyUnsyncedUpdates[idx] = existing
        } else {
            memoryOnlyUnsyncedUpdates.append(update)
        }
    }

    private func updateCardVersionInDeck(noteKey: String, serverID: String, newVersion: String) {
        guard !newVersion.isEmpty else { return }
        for idx in cards.indices {
            let key = "\(serverID)|\(cards[idx].hostID ?? "")|\(cards[idx].vaultID)|\(cards[idx].path)"
            if key == noteKey {
                cards[idx].version = newVersion
            }
        }
    }

    private func enqueueOfflineRating(
        update: QueuedMasteryUpdate,
        card: StudyFlashcard,
        profile: ServerProfile
    ) -> Bool {
        let serverID = profile.id.uuidString.lowercased()
        guard offlineCache.isEnabled else {
            // Strictly obey opt-in disk persistence: keep strictly in memory when toggle is OFF.
            upsertMemoryOnlyUpdate(update, overrideBaseVersion: false)
            return false
        }
        let queued = studyQueue.enqueue(
            serverId: serverID,
            hostId: update.hostId,
            vaultId: update.vaultId,
            path: update.path,
            noteTitle: update.noteTitle,
            mastery: update.mastery,
            lastReviewed: update.lastReviewed,
            nextReview: update.nextReview,
            baseVersion: update.baseVersion,
            originSerialized: update.originSerialized,
            serverLabel: update.serverLabel
        )
        if queued != nil {
            offlineCache.updateLessonMetadata(
                forServerID: serverID,
                hostId: card.hostID,
                vaultId: card.vaultID,
                path: card.path,
                mastery: update.mastery,
                lastReviewed: update.lastReviewed,
                nextReview: update.nextReview
            )
            return true
        }
        return false
    }

    private func advanceDeckAfterRating(
        rating: StudyCardRating,
        schedule: StudyScheduleResult,
        newVersion: String?
    ) {
        guard currentIndex < cards.count else { return }
        var ratedCard = cards[currentIndex]
        ratedCard.mastery = schedule.mastery
        ratedCard.lastReviewed = schedule.lastReviewed
        ratedCard.nextReview = schedule.nextReview
        ratedCard.due = false
        ratedCard.overdueDays = 0
        if let newVersion, !newVersion.isEmpty {
            ratedCard.version = newVersion
        }
        cards[currentIndex] = ratedCard

        reviewedCount += 1
        ratingCounts[rating, default: 0] += 1

        // Re-queue `.again` cards once at the end of the session stack (capped to avoid infinite growth).
        if schedule.requeueInSession && cards.count < initialDeckSize + 20 {
            var repeatCard = ratedCard
            repeatCard.due = true
            cards.append(repeatCard)
        }

        isCardFlipped = false
        currentIndex += 1
    }

    private func buildPrioritizedDeck(
        from status: StudyLearningStatusSnapshot,
        focusPath: String?,
        includePracticeFallback: Bool
    ) -> [StudyFlashcard] {
        var ordered: [StudyFlashcard] = []
        var seenPaths: Set<String> = []

        func appendIfNew(_ card: StudyFlashcard) {
            if seenPaths.insert(card.path).inserted {
                ordered.append(card)
            }
        }

        // 1. Focused lesson first if launched from a specific Due Review row or open note.
        if let focusPath, !focusPath.isEmpty {
            if let focused = status.dueForReview.first(where: { $0.path == focusPath })
                ?? status.allTrackLessons.first(where: { $0.path == focusPath })
                ?? status.unlockedNext.first(where: { $0.path == focusPath }) {
                appendIfNew(focused)
            }
        }

        // 2. Due & overdue lessons sorted most-overdue first.
        let sortedDue = status.dueForReview.sorted { lhs, rhs in
            if lhs.overdueDays != rhs.overdueDays { return lhs.overdueDays > rhs.overdueDays }
            if lhs.mastery != rhs.mastery { return lhs.mastery < rhs.mastery }
            return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
        }
        for card in sortedDue {
            appendIfNew(card)
        }

        // 3. If no due cards exist, fall back to unlocked next / track lessons so study mode is still useful.
        if ordered.isEmpty && includePracticeFallback {
            for card in status.unlockedNext {
                appendIfNew(card)
            }
            for card in status.allTrackLessons {
                appendIfNew(card)
            }
        }

        return Array(ordered.prefix(50))
    }

    private func loadOfflineFallbackDeck(
        profile: ServerProfile,
        vaultID: String?,
        hostID: String?,
        focusPath: String?,
        asOfDate: String,
        banner: String
    ) {
        isOfflineMode = true
        isLoading = false

        guard offlineCache.isEnabled else {
            cards = []
            initialDeckSize = 0
            statusBanner = "Enable \"Cache Recent Notes Offline\" in Settings to study flashcards offline."
            return
        }

        let cachedNotes = offlineCache.notes(forServerID: profile.id.uuidString.lowercased())
        let matching = cachedNotes.filter { note in
            if let vaultID, !vaultID.isEmpty, note.vaultId != vaultID { return false }
            if let hostID, note.hostId != hostID { return false }
            return note.isStudyLesson || note.path == focusPath
        }

        let sourceNotes = matching.isEmpty
            ? cachedNotes.filter { note in
                if let vaultID, !vaultID.isEmpty, note.vaultId != vaultID { return false }
                return true
            }
            : matching

        var built = sourceNotes.map { note -> StudyFlashcard in
            let extracted = StudyFlashcardExtractor.extract(from: note.markdown)
            let isDue: Bool
            if let next = note.nextReview {
                isDue = next <= asOfDate
            } else {
                isDue = note.mastery != nil
            }
            return StudyFlashcard(
                vaultID: note.vaultId,
                vaultName: note.vaultName ?? (vaultName.isEmpty ? "Offline Vault" : vaultName),
                hostID: note.hostId,
                path: note.path,
                title: note.title,
                track: note.track ?? "",
                trackTitle: note.trackTitle ?? note.track ?? "Cached Notes",
                mastery: note.mastery ?? 0,
                lastReviewed: note.lastReviewed,
                nextReview: note.nextReview,
                due: isDue,
                overdueDays: 0,
                unlocked: true,
                version: OfflineNoteRequestValidator.sanitizeVersion(note.version),
                promptCues: extracted.promptCues,
                answerMarkdown: extracted.answerMarkdown,
                isContentLoaded: true,
                isLoadingContent: false,
                contentLoadError: OfflineNoteRequestValidator.sanitizeVersion(note.version) == nil
                    ? "Cached lesson is missing a note version. Reconnect and retry before rating."
                    : nil,
                isOfflineCard: true
            )
        }

        built.sort { lhs, rhs in
            if let focusPath {
                let lFocus = lhs.path == focusPath
                let rFocus = rhs.path == focusPath
                if lFocus != rFocus { return lFocus }
            }
            if lhs.due != rhs.due { return lhs.due }
            if lhs.mastery != rhs.mastery { return lhs.mastery < rhs.mastery }
            return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
        }

        cards = built
        initialDeckSize = built.count
        queuedOfflineCount = studyQueue.pendingCount(forServerID: profile.id.uuidString.lowercased())
        statusBanner = built.isEmpty ? "No cached study lessons available offline yet." : banner
    }

    private func prefetchCardContents(
        around index: Int,
        profile: ServerProfile,
        startGen: UInt64,
        retryFailed: Bool = false
    ) async {
        guard !isLocked, !isOfflineMode, stateGeneration == startGen else { return }
        let targetIndices = [index, index + 1].filter { $0 >= 0 && $0 < cards.count }
        for i in targetIndices {
            guard !isLocked, stateGeneration == startGen else { return }
            let card = cards[i]
            if (!card.isContentLoaded || !card.canRate) && !card.isLoadingContent && (retryFailed || card.contentLoadError == nil) {
                await hydrateCard(at: i, profile: profile, startGen: startGen)
            }
        }
    }

    private func hydrateCard(
        at index: Int,
        profile: ServerProfile,
        startGen: UInt64
    ) async {
        guard index >= 0 && index < cards.count else { return }
        let card = cards[index]
        guard !card.isLoadingContent else { return }
        cards[index].isLoadingContent = true
        cards[index].contentLoadError = nil
        do {
            let doc = try await service.fetchLessonNote(
                profile: profile,
                vaultID: card.vaultID,
                vaultName: card.vaultName,
                path: card.path,
                hostID: card.hostID
            )
            guard !isLocked, stateGeneration == startGen, index < cards.count, cards[index].id == card.id else {
                return
            }
            let extracted = StudyFlashcardExtractor.extract(
                from: doc.content,
                fallbackPrereqs: card.prereqs
            )
            let safeVersion = OfflineNoteRequestValidator.sanitizeVersion(doc.version)
            let versionError = safeVersion == nil
                ? "Server returned no version for this lesson. Retry before rating."
                : nil
            for idx in cards.indices where idx == index || cards[idx].id == card.id {
                cards[idx].version = safeVersion
                cards[idx].promptCues = extracted.promptCues
                cards[idx].answerMarkdown = extracted.answerMarkdown
                cards[idx].isContentLoaded = true
                cards[idx].isLoadingContent = false
                cards[idx].contentLoadError = versionError
            }

            // Persist to opt-in OfflineNotesCache ONLY when toggle is explicitly ON.
            if offlineCache.isEnabled && !isLocked && isAuthenticated {
                let serverID = profile.id.uuidString.lowercased()
                let trimmedBody = String(doc.content.prefix(OfflineNotesLimits.maxBridgeMarkdownBytes / 2))
                let req = OfflineNoteSyncRequest(
                    serverId: serverID,
                    hostId: card.hostID,
                    vaultId: card.vaultID,
                    vaultName: card.vaultName,
                    path: card.path,
                    title: String(card.title.prefix(OfflineNotesLimits.maxTitleLength)),
                    markdown: trimmedBody,
                    version: safeVersion,
                    mastery: card.mastery,
                    lastReviewed: card.lastReviewed,
                    nextReview: card.nextReview,
                    track: card.track.isEmpty ? nil : card.track,
                    trackTitle: card.trackTitle.isEmpty ? nil : card.trackTitle,
                    updatedAtMs: Int64(doc.mtimeMs > 0 ? doc.mtimeMs : Date().timeIntervalSince1970 * 1000),
                    truncated: trimmedBody.utf8.count < doc.content.utf8.count
                )
                _ = offlineCache.upsert(req, forServerID: serverID)
            }
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen, index < cards.count, cards[index].id == card.id else {
                return
            }
            cards[index].isLoadingContent = false
            cards[index].contentLoadError = "Could not load note version (\(error.localizedDescription))."
        }
    }
}

private struct StudyDeckServiceMasteryTransport: StudyMasteryTransport, Sendable {
    let service: NativeStudyDeckService

    func sync(update: QueuedMasteryUpdate, profile: ServerProfile) async -> StudyMasterySyncOutcome {
        guard OfflineNoteRequestValidator.sanitizeVersion(update.baseVersion) != nil else {
            return .permanentFailure("Skipped queued rating missing a note version.")
        }
        return await service.syncMastery(profile: profile, update: update)
    }
}
