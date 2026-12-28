package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.UUID

// ---- Knowledge Studio Spaced-Repetition Flashcard Models (PA-409, mirrors iOS PA-396) ----

/** Explicit Anki-style self-rating buttons for Knowledge Studio flashcard study mode. */
enum class StudyCardRating(val wireValue: String, val title: String) {
    AGAIN("again", "Again"),
    HARD("hard", "Hard"),
    GOOD("good", "Good"),
    EASY("easy", "Easy");
}

/** Request payload used to launch `NativeFlashcardStudyScreen`. */
data class FlashcardStudyRequest(
    val vaultId: String?,
    val vaultName: String,
    val hostId: String? = null,
    val focusPath: String? = null,
)

/**
 * Deterministic spaced-repetition scheduling result mapped onto Knowledge Studio's
 * `NoteMasteryLevel` (`0..4`) + `lastReviewed` / `nextReview` (`YYYY-MM-DD`).
 */
data class StudyScheduleResult(
    val mastery: Int,
    val lastReviewed: String,
    val nextReview: String,
    val intervalDays: Int,
    /** True for [StudyCardRating.AGAIN] so the card re-enters the end of the active session stack. */
    val requeueInSession: Boolean,
) {
    val clampedMastery: Int = mastery.coerceIn(OfflineNotesLimits.MIN_MASTERY_LEVEL, OfflineNotesLimits.MAX_MASTERY_LEVEL)
    val safeIntervalDays: Int = maxOf(1, intervalDays)
}

/**
 * Pure-JVM spaced-repetition scheduler aligned with Knowledge Studio's
 * `MASTERY_LEVELS` (`0..4`: Unseen, Intuition +1d, Core Mechanics +3d, Applied +7d, Teach-ready +21d).
 */
object StudyCardScheduler {
    fun schedule(
        currentMastery: Int,
        rating: StudyCardRating,
        asOfDate: String,
    ): StudyScheduleResult {
        val clamped = currentMastery.coerceIn(OfflineNotesLimits.MIN_MASTERY_LEVEL, OfflineNotesLimits.MAX_MASTERY_LEVEL)
        val nextMastery: Int
        val intervalDays: Int
        val requeue: Boolean

        when (rating) {
            StudyCardRating.AGAIN -> {
                nextMastery = 1
                intervalDays = 1
                requeue = true
            }

            StudyCardRating.HARD -> {
                nextMastery = maxOf(1, clamped)
                intervalDays = when (nextMastery) {
                    1 -> 1
                    2 -> 2
                    3 -> 4
                    else -> 10
                }
                requeue = false
            }

            StudyCardRating.GOOD -> {
                nextMastery = minOf(OfflineNotesLimits.MAX_MASTERY_LEVEL, maxOf(1, clamped + 1))
                intervalDays = when (nextMastery) {
                    1 -> 1
                    2 -> 3
                    3 -> 7
                    else -> 21
                }
                requeue = false
            }

            StudyCardRating.EASY -> {
                nextMastery = minOf(
                    OfflineNotesLimits.MAX_MASTERY_LEVEL,
                    if (clamped <= 2) clamped + 2 else 4,
                )
                intervalDays = when (nextMastery) {
                    1 -> 3
                    2 -> 7
                    3 -> 14
                    else -> 30
                }
                requeue = false
            }
        }

        val cleanAsOf = if (OfflineNoteRequestValidator.isValidIsoDate(asOfDate)) {
            asOfDate
        } else {
            formatLocalIsoDate()
        }
        val nextReview = addDays(intervalDays, cleanAsOf)
        return StudyScheduleResult(
            mastery = nextMastery,
            lastReviewed = cleanAsOf,
            nextReview = nextReview,
            intervalDays = intervalDays,
            requeueInSession = requeue,
        )
    }

    fun previewIntervalLabel(currentMastery: Int, rating: StudyCardRating): String {
        val days = schedule(currentMastery, rating, "2026-01-01").safeIntervalDays
        return "${days}d"
    }

    fun formatLocalIsoDate(): String = LocalDate.now().toString()

    fun addDays(deltaDays: Int, isoDate: String): String = try {
        LocalDate.parse(isoDate).plusDays(deltaDays.toLong()).toString()
    } catch (_: Exception) {
        try {
            LocalDate.now(ZoneOffset.UTC).plusDays(deltaDays.toLong()).toString()
        } catch (_: Exception) {
            isoDate
        }
    }
}

data class StudyCardPrereq(
    val target: String,
    val resolvedPath: String? = null,
    val title: String,
    val mastery: Int? = null,
    val met: Boolean = false,
)

data class StudyFlashcard(
    val vaultId: String,
    val vaultName: String,
    val hostId: String? = null,
    val path: String,
    val title: String,
    val track: String = "",
    val trackTitle: String = track.ifEmpty { "Knowledge Studio" },
    val mastery: Int = 0,
    val lastReviewed: String? = null,
    val nextReview: String? = null,
    val due: Boolean = false,
    val overdueDays: Int = 0,
    val unlocked: Boolean = true,
    val prereqs: List<StudyCardPrereq> = emptyList(),
    /** SHA-256 note content hash sent as `baseVersion` on `PATCH /learning/mastery`. */
    val version: String? = null,
    /** Front-of-card recall prompt cues (headings / questions / prereq hints). */
    val promptCues: List<String> = emptyList(),
    /** Back-of-card rendered Markdown excerpt/body. */
    val answerMarkdown: String? = null,
    val isContentLoaded: Boolean = false,
    val isLoadingContent: Boolean = false,
    val contentLoadError: String? = null,
    val isOfflineCard: Boolean = false,
) {
    val id: String = "${hostId ?: "local"}:$vaultId:$path"
    val clampedMastery: Int = mastery.coerceIn(OfflineNotesLimits.MIN_MASTERY_LEVEL, OfflineNotesLimits.MAX_MASTERY_LEVEL)
    val safeOverdueDays: Int = maxOf(0, overdueDays)
    val displayTrackTitle: String = trackTitle.ifBlank { track.ifBlank { "Knowledge Studio" } }

    /**
     * True strictly when this card carries a validated SHA-256 note `version` suitable for
     * `baseVersion` optimistic concurrency on `PATCH /learning/mastery`. Rating is refused
     * and disabled in the UI until a version is loaded so newer server edits are never
     * silently overwritten without a 409 conflict.
     */
    val canRate: Boolean
        get() = NativeNotesTextUtils.sanitizeVersion(version) != null

    val fullWebHashRoute: String
        get() = AttentionInboxRequestBuilder.buildNoteHashRoute(
            vaultId = vaultId,
            notePath = path,
            hostId = hostId,
        )

    val dueBadgeLabel: String
        get() = when {
            safeOverdueDays > 0 -> "${safeOverdueDays}d overdue"
            due -> "Due today"
            !nextReview.isNullOrBlank() -> "Review $nextReview"
            else -> "Practice"
        }
}

/** Extracts recall prompt cues (front) and clean answer Markdown (back) from a lesson note. */
object StudyFlashcardExtractor {
    const val MAX_ANSWER_CHARS: Int = 6_000
    const val MAX_PROMPT_CUES: Int = 5

    fun extract(
        markdown: String,
        fallbackPrereqs: List<StudyCardPrereq> = emptyList(),
    ): Pair<List<String>, String> {
        val parsed = NativeNoteMarkdownParser.parse(markdown)
        val headingCues = ArrayList<String>()
        val questionCues = ArrayList<String>()

        for (block in parsed.blocks) {
            when (block) {
                is NativeNoteMarkdownBlock.Heading -> {
                    if (block.level in 2..3 && headingCues.size < MAX_PROMPT_CUES) {
                        headingCues.add(block.text)
                    }
                }
                is NativeNoteMarkdownBlock.BulletItem -> {
                    val plain = plainText(block.segments)
                    if (plain.endsWith("?") && questionCues.size < MAX_PROMPT_CUES) {
                        questionCues.add(plain)
                    }
                }
                is NativeNoteMarkdownBlock.ChecklistItem -> {
                    val plain = plainText(block.segments)
                    if (plain.endsWith("?") && questionCues.size < MAX_PROMPT_CUES) {
                        questionCues.add(plain)
                    }
                }
                else -> Unit
            }
        }

        val cues = when {
            questionCues.isNotEmpty() -> questionCues.take(MAX_PROMPT_CUES)
            headingCues.isNotEmpty() -> headingCues.take(MAX_PROMPT_CUES)
            fallbackPrereqs.isNotEmpty() -> fallbackPrereqs.take(MAX_PROMPT_CUES).map { "Builds on: ${it.title}" }
            else -> emptyList()
        }

        val normalized = markdown.replace("\r\n", "\n").replace('\r', '\n')
        val lines = normalized.split('\n')
        val (_, bodyStart) = NativeNoteMarkdownParser.parseFrontmatter(markdown)
        val body = lines.drop(bodyStart).joinToString("\n").trim()
        val boundedAnswer = if (body.length > MAX_ANSWER_CHARS) {
            body.take(MAX_ANSWER_CHARS) + "\n\n…"
        } else {
            body
        }
        return cues to boundedAnswer
    }

    private fun plainText(segments: List<NativeMarkdownInlineSegment>): String =
        segments.joinToString("") { seg ->
            when (seg) {
                is NativeMarkdownInlineSegment.Text -> seg.value
                is NativeMarkdownInlineSegment.Wikilink -> seg.displayText
                is NativeMarkdownInlineSegment.Tag -> "#${seg.value}"
            }
        }.trim()
}

/** Active `409 version_conflict` requiring explicit user confirmation before overwriting. */
data class StudyDeckConflictState(
    val id: String = UUID.randomUUID().toString(),
    val card: StudyFlashcard,
    val rating: StudyCardRating,
    val schedule: StudyScheduleResult,
    val serverVersion: String?,
    val actorLabel: String?,
    val message: String,
    val queuedUpdateId: String? = null,
    val memoryUpdateId: String? = null,
    /**
     * `true` when the conflict occurred while rating the active card (deck has not advanced yet);
     * `false` when it occurred during a flush of an already-advanced rating.
     */
    val advanceDeckOnResolve: Boolean = true,
)

/** Result summary returned by [NativeStudyDeckStore.flushPendingUpdates]. */
data class StudyMemoryFlushReport(
    val attempted: Int = 0,
    val succeeded: Int = 0,
    val conflicts: Int = 0,
    val retryableFailures: Int = 0,
    val permanentFailures: Int = 0,
    val pausedForAuth: Boolean = false,
    val pausedForOffline: Boolean = false,
    val remainingMemoryUnsynced: Int = 0,
    val remainingPersistedQueued: Int = 0,
)

/** Aggregated payload decoded from `GET [/h/<hostId>]/api/notes/vaults/:id/learning/status`. */
data class StudyLearningStatusSnapshot(
    val vaultId: String,
    val asOf: String,
    val totalLessons: Int = 0,
    val masteredCount: Int = 0,
    val dueCount: Int = 0,
    val overdueCount: Int = 0,
    val dueForReview: List<StudyFlashcard> = emptyList(),
    val unlockedNext: List<StudyFlashcard> = emptyList(),
    val allTrackLessons: List<StudyFlashcard> = emptyList(),
)

/** Outcome of rating a card inside [NativeStudyDeckStore]. */
sealed class StudyCardRateOutcome {
    data class SyncedOnline(val schedule: StudyScheduleResult) : StudyCardRateOutcome()
    data class QueuedOffline(val schedule: StudyScheduleResult, val persistedToDisk: Boolean) : StudyCardRateOutcome()
    data class Conflict(val conflict: StudyDeckConflictState) : StudyCardRateOutcome()
    data object DeniedWhileLocked : StudyCardRateOutcome()
    data object Unauthorized : StudyCardRateOutcome()
    data class Failed(val message: String) : StudyCardRateOutcome()
}

// ---- Service Interface & Authenticated Client ----

interface NativeStudyDeckService {
    suspend fun fetchLearningStatus(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String,
        hostId: String?,
        asOfDate: String,
    ): StudyLearningStatusSnapshot

    suspend fun fetchLessonNote(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String,
        path: String,
        hostId: String?,
    ): NativeNoteDocument

    suspend fun syncMastery(
        profile: ServerProfile,
        update: QueuedMasteryUpdate,
    ): StudyMasterySyncOutcome
}

@Serializable
private data class LearningStatusStatsDto(
    val totalLessons: Int? = null,
    val masteredCount: Int? = null,
    val dueCount: Int? = null,
    val overdueCount: Int? = null,
)

@Serializable
private data class LearningPrereqDto(
    val target: String,
    val resolvedPath: String? = null,
    val title: String,
    val mastery: Int? = null,
    val met: Boolean = false,
)

@Serializable
private data class LearningLessonDto(
    val path: String,
    val title: String,
    val track: String = "",
    val trackTitle: String = "",
    val mastery: Int = 0,
    val lastReviewed: String? = null,
    val nextReview: String? = null,
    val due: Boolean = false,
    val overdueDays: Int = 0,
    val unlocked: Boolean = true,
    val prereqs: List<LearningPrereqDto>? = null,
)

@Serializable
private data class LearningTrackDto(val lessons: List<LearningLessonDto> = emptyList())

@Serializable
private data class LearningStatusResponseDto(
    val vaultId: String,
    val asOf: String,
    val stats: LearningStatusStatsDto? = null,
    val tracks: List<LearningTrackDto>? = null,
    val dueForReview: List<LearningLessonDto> = emptyList(),
    val unlockedNext: List<LearningLessonDto>? = null,
)

class NativeStudyDeckClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    masteryTransport: StudyMasteryTransport? = null,
) : NativeStudyDeckService {
    private val json = Json { ignoreUnknownKeys = true }
    private val masteryTransport: StudyMasteryTransport =
        masteryTransport ?: HttpStudyMasteryTransport(transport, cookieHeaderProvider)
    private val notesClient = NativeNotesClient(transport, cookieHeaderProvider)

    override suspend fun fetchLearningStatus(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String,
        hostId: String?,
        asOfDate: String,
    ): StudyLearningStatusSnapshot {
        val origin = profile.origin ?: throw NativeNotesError.NotConfigured
        val guard = OriginGuard.fromUrlString(profile.urlString) ?: throw NativeNotesError.NotConfigured
        val cookie = cookieHeaderProvider(origin)?.takeIf { it.isNotBlank() }
            ?: throw NativeNotesError.Unauthorized
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) {
            throw NativeNotesError.NotConfigured
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encAsOf = AttentionInboxRequestBuilder.encodeQueryValue(asOfDate)
        val req = AttentionInboxRequestBuilder.getRequest(
            baseUrlString = profile.urlString,
            path = "$prefix/api/notes/vaults/$encVault/learning/status?asOf=$encAsOf",
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        if (!guard.isSameOriginNavigation(req.url)) {
            throw NativeNotesError.CrossOriginRedirectRefused
        }
        val resp = try {
            transport.execute(req)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            throw NativeNotesError.CrossOriginRedirectRefused
        } catch (e: SocketTimeoutException) {
            throw NativeNotesError.Offline(e.message ?: "Request timed out.")
        } catch (e: UnknownHostException) {
            throw NativeNotesError.Offline(e.message ?: "Server host could not be resolved.")
        } catch (e: IOException) {
            throw NativeNotesError.Offline(e.message ?: "Network connection unavailable.")
        } catch (e: Exception) {
            throw NativeNotesError.Offline(e.message ?: "Network error.")
        }

        if (resp.statusCode == 401 || resp.statusCode == 403) {
            throw NativeNotesError.Unauthorized
        }
        if (resp.statusCode !in 200..299) {
            throw NativeNotesError.ServerError(resp.statusCode, "Could not load learning status.")
        }
        val decoded = try {
            json.decodeFromString<LearningStatusResponseDto>(resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeNotesError.DecodingError("Could not decode learning status.")
        }

        fun convert(dto: LearningLessonDto): StudyFlashcard? {
            val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(dto.path) ?: return null
            val prereqs = dto.prereqs.orEmpty().map {
                StudyCardPrereq(
                    target = it.target,
                    resolvedPath = it.resolvedPath,
                    title = it.title,
                    mastery = it.mastery,
                    met = it.met,
                )
            }
            return StudyFlashcard(
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                path = cleanPath,
                title = dto.title,
                track = dto.track,
                trackTitle = dto.trackTitle.ifBlank { dto.track.ifBlank { "Knowledge Studio" } },
                mastery = dto.mastery,
                lastReviewed = dto.lastReviewed,
                nextReview = dto.nextReview,
                due = dto.due,
                overdueDays = dto.overdueDays,
                unlocked = dto.unlocked,
                prereqs = prereqs,
                promptCues = prereqs.take(3).map { "Prerequisite: ${it.title}" },
                isContentLoaded = false,
                isOfflineCard = false,
            )
        }

        val due = decoded.dueForReview.mapNotNull(::convert)
        val unlocked = decoded.unlockedNext.orEmpty().mapNotNull(::convert)
        val allTrack = decoded.tracks.orEmpty().flatMap { it.lessons }.mapNotNull(::convert)
        return StudyLearningStatusSnapshot(
            vaultId = decoded.vaultId,
            asOf = decoded.asOf,
            totalLessons = decoded.stats?.totalLessons ?: allTrack.size,
            masteredCount = decoded.stats?.masteredCount ?: 0,
            dueCount = decoded.stats?.dueCount ?: due.size,
            overdueCount = decoded.stats?.overdueCount ?: 0,
            dueForReview = due,
            unlockedNext = unlocked,
            allTrackLessons = allTrack,
        )
    }

    override suspend fun fetchLessonNote(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String,
        path: String,
        hostId: String?,
    ): NativeNoteDocument = notesClient.readNote(profile, vaultId, vaultName, path, hostId)

    override suspend fun syncMastery(
        profile: ServerProfile,
        update: QueuedMasteryUpdate,
    ): StudyMasterySyncOutcome = masteryTransport.sync(update, profile)
}

// ---- Strictly Memory-Only 120 Hz Flashcard Study Deck Store ----

data class NativeStudyDeckUiState(
    val vaultId: String? = null,
    val vaultName: String = "",
    val hostId: String? = null,
    val cards: List<StudyFlashcard> = emptyList(),
    val currentIndex: Int = 0,
    val isCardFlipped: Boolean = false,
    val reviewedCount: Int = 0,
    val initialDeckSize: Int = 0,
    val ratingCounts: Map<StudyCardRating, Int> = emptyMap(),
    val syncedOnlineCount: Int = 0,
    val queuedOfflineCount: Int = 0,
    val isLoading: Boolean = false,
    val isSubmittingRating: Boolean = false,
    val isFlushingPendingUpdates: Boolean = false,
    val isOfflineMode: Boolean = false,
    val pendingConflict: StudyDeckConflictState? = null,
    val statusBanner: String? = null,
    val errorMessage: String? = null,
    val isLocked: Boolean = false,
    val isAuthenticated: Boolean = true,
    /**
     * Memory-only pending retries used strictly when `offlineCache?.isEnabled != true`
     * and a transient network drop happens mid-study (wiped immediately on lock/logout/dismiss).
     */
    val memoryOnlyUnsyncedUpdates: List<QueuedMasteryUpdate> = emptyList(),
    /**
     * Non-sensitive count of memory-only unsynced ratings cleared when App Lock engaged
     * while opt-in Offline Cache was OFF, surfaced to the user only after unlock.
     */
    val unsyncedMemoryDiscardCountOnLastLock: Int = 0,
) {
    val unsyncedMemoryCount: Int get() = memoryOnlyUnsyncedUpdates.size
    val hasUnsyncedMemoryUpdates: Boolean get() = memoryOnlyUnsyncedUpdates.isNotEmpty()
    val currentCard: StudyFlashcard?
        get() = if (!isLocked && currentIndex in cards.indices) cards[currentIndex] else null
    val nextCard: StudyFlashcard?
        get() = if (!isLocked && currentIndex + 1 in cards.indices) cards[currentIndex + 1] else null
    val isDeckComplete: Boolean
        get() = !isLoading && cards.isNotEmpty() && currentIndex >= cards.size
    val progressFraction: Float
        get() = if (cards.isEmpty()) 0f else (currentIndex.toFloat() / cards.size.toFloat()).coerceIn(0f, 1f)
    val remainingCount: Int
        get() = maxOf(0, cards.size - currentIndex)
}

/**
 * Thread-safe `StateFlow` store powering `NativeFlashcardStudyScreen` (`PA-409`, mirrors iOS PA-396).
 *
 * Security & privacy invariants:
 * - **Strictly memory-only** unless PA-379's opt-in **Cache Recent Notes Offline** toggle
 *   (`offlineCache?.isEnabled == true`) is explicitly ON — in which case offline ratings queue
 *   into [OfflineStudySyncQueue] (Tink AEAD-encrypted, backup-excluded) and trigger WorkManager
 *   via [onScheduleDiskSync]. When the opt-in toggle is OFF, ZERO disk writes occur.
 * - **409 `version_conflict`**: never silently overwrites; parks an explicit
 *   [StudyDeckConflictState] requiring human confirmation (**Apply My Rating** vs **Keep Server**).
 * - **Immediate App Lock / logout / switch / delete wipe** with monotonic `stateGeneration`.
 */
class NativeStudyDeckStore(
    private val service: NativeStudyDeckService,
    private val offlineCache: OfflineNotesCache? = null,
    private val studyQueue: OfflineStudySyncQueue? = null,
    initialLocked: Boolean = false,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeStudyDeckUiState(isLocked = initialLocked))
    val state: StateFlow<NativeStudyDeckUiState> = _state.asStateFlow()
    val currentState: NativeStudyDeckUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    @Volatile
    var onScheduleDiskSync: (() -> Unit)? = null

    @Volatile
    var networkOnlineProvider: (() -> Boolean)? = null

    private var stateGeneration: Long = 0L
    private var lastKnownOnline: Boolean = true

    val isOfflineCacheEnabled: Boolean
        get() = offlineCache?.isEnabled == true && studyQueue != null

    fun hasPendingRetryableUpdates(): Boolean = synchronized(lock) {
        val cur = _state.value
        cur.memoryOnlyUnsyncedUpdates.isNotEmpty() || (isOfflineCacheEnabled && cur.queuedOfflineCount > 0)
    }

    fun clearAll() = synchronized(lock) {
        clearAllLocked()
    }

    fun acknowledgeUnsyncedMemoryDiscardNotice() = synchronized(lock) {
        _state.value = _state.value.copy(unsyncedMemoryDiscardCountOnLastLock = 0)
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            val dropped = _state.value.memoryOnlyUnsyncedUpdates.size
            stateGeneration += 1
            _state.value = NativeStudyDeckUiState(
                isLocked = true,
                isAuthenticated = _state.value.isAuthenticated,
                unsyncedMemoryDiscardCountOnLastLock = dropped,
            )
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            stateGeneration += 1
            _state.value = NativeStudyDeckUiState(
                isLocked = _state.value.isLocked,
                isAuthenticated = false,
                unsyncedMemoryDiscardCountOnLastLock = 0,
            )
        } else {
            _state.value = _state.value.copy(isAuthenticated = true)
        }
    }

    fun handleServerSwitched() = synchronized(lock) {
        stateGeneration += 1
        _state.value = NativeStudyDeckUiState(
            isLocked = _state.value.isLocked,
            isAuthenticated = _state.value.isAuthenticated,
        )
    }

    fun handleServerDeleted() = handleServerSwitched()

    fun flipCurrentCard() = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || cur.currentCard == null) return@synchronized
        _state.value = cur.copy(isCardFlipped = !cur.isCardFlipped)
    }

    fun restartSession() = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || cur.cards.isEmpty()) return@synchronized
        _state.value = cur.copy(
            currentIndex = 0,
            isCardFlipped = false,
            reviewedCount = 0,
            ratingCounts = emptyMap(),
            statusBanner = null,
        )
    }

    suspend fun loadDeck(
        profile: ServerProfile?,
        vaultId: String?,
        vaultName: String = "Knowledge Studio",
        hostId: String? = null,
        focusPath: String? = null,
        includePracticeFallback: Boolean = true,
        isOnline: Boolean = true,
        asOfDate: String? = null,
    ) {
        val resolvedProfile = profile ?: run {
            clearAll()
            return
        }
        val today = asOfDate ?: StudyCardScheduler.formatLocalIsoDate()
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsFlashcardStudyPresentation(isLocked = cur.isLocked)) {
                clearAllLocked()
                return
            }
            stateGeneration += 1
            lastKnownOnline = isOnline
            _state.value = NativeStudyDeckUiState(
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                isLoading = true,
                isLocked = false,
                isAuthenticated = cur.isAuthenticated,
                queuedOfflineCount = if (isOfflineCacheEnabled) {
                    studyQueue?.pendingCount(resolvedProfile.id.trim().lowercase()) ?: 0
                } else {
                    0
                },
            )
            stateGeneration
        }

        if (!isOnline || vaultId.isNullOrBlank()) {
            loadOfflineFallbackDeck(
                profile = resolvedProfile,
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                focusPath = focusPath,
                asOfDate = today,
                banner = if (isOnline) "Showing cached lessons." else "Offline study mode — ratings queue for sync.",
                startGen = startGen,
            )
            return
        }

        try {
            val status = service.fetchLearningStatus(
                profile = resolvedProfile,
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                asOfDate = today,
            )
            val deck = buildPrioritizedDeck(status, focusPath, includePracticeFallback).toMutableList()
            val cache = offlineCache
            if (cache != null && cache.isEnabled) {
                val cachedByPath = cache.notes(resolvedProfile.id.trim().lowercase())
                    .filter { it.vaultId == vaultId && it.hostId == hostId }
                    .associateBy { it.path }
                for (i in deck.indices) {
                    val hit = cachedByPath[deck[i].path] ?: continue
                    val (cues, answer) = StudyFlashcardExtractor.extract(hit.markdown, deck[i].prereqs)
                    val safeVersion = NativeNotesTextUtils.sanitizeVersion(hit.version)
                    deck[i] = deck[i].copy(
                        version = safeVersion,
                        promptCues = cues,
                        answerMarkdown = answer,
                        isContentLoaded = true,
                        isLoadingContent = false,
                        contentLoadError = null,
                    )
                }
            }

            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                val banner = when {
                    deck.isEmpty() -> "No Knowledge Studio lessons found in $vaultName."
                    status.dueForReview.isEmpty() -> "All caught up on due reviews — practicing unlocked lessons."
                    else -> null
                }
                _state.value = cur.copy(
                    cards = deck.toList(),
                    initialDeckSize = deck.size,
                    isOfflineMode = false,
                    isLoading = false,
                    statusBanner = banner,
                )
            }
            prefetchCardContents(0, resolvedProfile, startGen)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen) return
                    clearAllLocked(authenticated = false, errorMessage = err.userMessage)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                loadOfflineFallbackDeck(
                    profile = resolvedProfile,
                    vaultId = vaultId,
                    vaultName = vaultName,
                    hostId = hostId,
                    focusPath = focusPath,
                    asOfDate = today,
                    banner = "Offline study mode — ratings will sync on reconnect.",
                    startGen = startGen,
                )
            }
        } catch (_: Exception) {
            loadOfflineFallbackDeck(
                profile = resolvedProfile,
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                focusPath = focusPath,
                asOfDate = today,
                banner = "Offline study mode — ratings will sync on reconnect.",
                startGen = startGen,
            )
        }
    }

    suspend fun rateCurrentCard(
        rating: StudyCardRating,
        profile: ServerProfile?,
        asOfDate: String? = null,
        isOnline: Boolean? = null,
    ): StudyCardRateOutcome {
        val resolvedProfile = profile ?: return StudyCardRateOutcome.Failed("No server configured.")
        val (startGen, card, effectiveOnline) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsFlashcardStudyPresentation(isLocked = cur.isLocked)) {
                return StudyCardRateOutcome.DeniedWhileLocked
            }
            val activeCard = cur.currentCard
                ?: return StudyCardRateOutcome.Failed("No active flashcard to rate.")
            if (cur.isSubmittingRating) {
                return StudyCardRateOutcome.Failed("Rating sync already in progress.")
            }
            val online = isOnline ?: networkOnlineProvider?.invoke() ?: lastKnownOnline
            Triple(stateGeneration, activeCard, online)
        }

        val today = asOfDate ?: StudyCardScheduler.formatLocalIsoDate()
        val schedule = StudyCardScheduler.schedule(card.clampedMastery, rating, today)
        val serverId = resolvedProfile.id.trim().lowercase()
        val effectiveBaseVersion = NativeNotesTextUtils.sanitizeVersion(card.version) ?: if (offlineCache?.isEnabled == true) {
            NativeNotesTextUtils.sanitizeVersion(
                offlineCache.cachedVersion(serverId, card.hostId, card.vaultId, card.path),
            )
        } else {
            null
        }
        if (effectiveBaseVersion == null) {
            val message = "Cannot rate until the latest note version is loaded."
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    val updatedCards = cur.cards.mapIndexed { idx, c ->
                        if (idx == cur.currentIndex && c.id == card.id && !c.isLoadingContent) {
                            c.copy(contentLoadError = c.contentLoadError ?: "Note version unavailable — tap Retry before rating.")
                        } else {
                            c
                        }
                    }
                    _state.value = cur.copy(cards = updatedCards, errorMessage = message)
                }
            }
            return StudyCardRateOutcome.Failed(message)
        }
        val now = clockMs()
        val update = QueuedMasteryUpdate(
            serverId = serverId,
            hostId = card.hostId,
            vaultId = card.vaultId,
            path = card.path,
            noteTitle = card.title,
            mastery = schedule.clampedMastery,
            lastReviewed = schedule.lastReviewed,
            nextReview = schedule.nextReview,
            baseVersion = effectiveBaseVersion,
            createdAtEpochMs = now,
            updatedAtEpochMs = now,
            originSerialized = resolvedProfile.origin?.serialized?.lowercase(),
            serverLabel = resolvedProfile.name,
        )

        if (!effectiveOnline) {
            val persisted = enqueueOfflineRating(update, card, resolvedProfile)
            val diskPendingAfter = if (isOfflineCacheEnabled) studyQueue?.pendingCount(serverId) ?: 0 else 0
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return StudyCardRateOutcome.DeniedWhileLocked
                val nextQueued = if (persisted) diskPendingAfter else cur.queuedOfflineCount
                val advanced = advanceDeckState(cur, rating, schedule, effectiveBaseVersion)
                val banner = if (persisted) {
                    "Saved offline ($nextQueued queued on disk for sync)."
                } else {
                    memoryOnlyBannerMessage(advanced.memoryOnlyUnsyncedUpdates.size)
                }
                _state.value = advanced.copy(
                    isOfflineMode = true,
                    queuedOfflineCount = nextQueued,
                    statusBanner = banner,
                )
            }
            if (persisted) onScheduleDiskSync?.invoke()
            return StudyCardRateOutcome.QueuedOffline(schedule, persistedToDisk = persisted)
        }

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGen) return StudyCardRateOutcome.DeniedWhileLocked
            _state.value = cur.copy(isSubmittingRating = true, errorMessage = null)
        }

        val outcome = try {
            service.syncMastery(resolvedProfile, update)
        } finally {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isSubmittingRating) {
                    _state.value = cur.copy(isSubmittingRating = false)
                }
            }
        }

        val stillValid = synchronized(lock) { !_state.value.isLocked && stateGeneration == startGen }
        if (!stillValid) return StudyCardRateOutcome.DeniedWhileLocked

        return when (outcome) {
            is StudyMasterySyncOutcome.Succeeded -> {
                // Remove any superseded disk-queued update (including parked 409 conflicts) for
                // this note BEFORE flushing remaining pending items so an older offline rating
                // can never trigger a spurious conflict or overwrite this newer mastery.
                pruneDiskQueueForNote(serverId, card.hostId, card.vaultId, card.path)
                val diskPendingAfter = if (isOfflineCacheEnabled) studyQueue?.pendingCount(serverId) ?: 0 else 0
                if (offlineCache?.isEnabled == true) {
                    offlineCache.updateLessonMetadata(
                        serverId = serverId,
                        hostId = card.hostId,
                        vaultId = card.vaultId,
                        path = card.path,
                        mastery = outcome.mastery,
                        lastReviewed = outcome.lastReviewed,
                        nextReview = outcome.nextReview,
                        version = outcome.newVersion,
                    )
                }
                val confirmedSchedule = StudyScheduleResult(
                    mastery = outcome.mastery,
                    lastReviewed = outcome.lastReviewed ?: schedule.lastReviewed,
                    nextReview = outcome.nextReview ?: schedule.nextReview,
                    intervalDays = schedule.safeIntervalDays,
                    requeueInSession = schedule.requeueInSession,
                )
                val nextIdx = synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != startGen) return StudyCardRateOutcome.DeniedWhileLocked
                    val prunedMem = cur.memoryOnlyUnsyncedUpdates.filterNot { it.noteKey == update.noteKey }
                    val updatedCards = updateCardVersionInList(cur.cards, update.noteKey, serverId, outcome.newVersion)
                    val base = cur.copy(
                        cards = updatedCards,
                        memoryOnlyUnsyncedUpdates = prunedMem,
                        isOfflineMode = false,
                        syncedOnlineCount = cur.syncedOnlineCount + 1,
                        queuedOfflineCount = diskPendingAfter,
                        statusBanner = "Synced L${outcome.mastery} · Next review ${confirmedSchedule.nextReview}",
                    )
                    val advanced = advanceDeckState(base, rating, confirmedSchedule, outcome.newVersion)
                    _state.value = advanced
                    advanced.currentIndex
                }
                if (hasPendingRetryableUpdates()) {
                    flushPendingUpdates(resolvedProfile)
                    val ok = synchronized(lock) { !_state.value.isLocked && stateGeneration == startGen }
                    if (!ok) return StudyCardRateOutcome.DeniedWhileLocked
                }
                prefetchCardContents(nextIdx, resolvedProfile, startGen)
                StudyCardRateOutcome.SyncedOnline(confirmedSchedule)
            }

            is StudyMasterySyncOutcome.VersionConflict -> {
                var queuedId: String? = null
                if (isOfflineCacheEnabled) {
                    val q = studyQueue?.enqueue(
                        serverId = serverId,
                        hostId = card.hostId,
                        vaultId = card.vaultId,
                        path = card.path,
                        noteTitle = card.title,
                        mastery = schedule.clampedMastery,
                        lastReviewed = schedule.lastReviewed,
                        nextReview = schedule.nextReview,
                        baseVersion = effectiveBaseVersion,
                        originSerialized = resolvedProfile.origin?.serialized?.lowercase(),
                        serverLabel = resolvedProfile.name,
                    )
                    if (q != null) {
                        studyQueue.parkConflict(
                            id = q.id,
                            serverVersion = outcome.serverVersion,
                            actorLabel = outcome.actorLabel,
                            message = outcome.message,
                        )
                        queuedId = q.id
                    }
                }
                val conflict = StudyDeckConflictState(
                    card = card,
                    rating = rating,
                    schedule = schedule,
                    serverVersion = outcome.serverVersion,
                    actorLabel = outcome.actorLabel,
                    message = outcome.message,
                    queuedUpdateId = queuedId,
                    memoryUpdateId = null,
                    advanceDeckOnResolve = true,
                )
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != startGen) return StudyCardRateOutcome.DeniedWhileLocked
                    _state.value = cur.copy(isOfflineMode = false, pendingConflict = conflict)
                }
                StudyCardRateOutcome.Conflict(conflict)
            }

            StudyMasterySyncOutcome.NeedsAuth -> {
                synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen) return StudyCardRateOutcome.DeniedWhileLocked
                    clearAllLocked(authenticated = false, errorMessage = "Sign in required to save flashcard progress.")
                }
                onUnauthorized?.invoke()
                StudyCardRateOutcome.Unauthorized
            }

            is StudyMasterySyncOutcome.ConnectivityFailure,
            is StudyMasterySyncOutcome.RetryableFailure,
            -> {
                val persisted = enqueueOfflineRating(update, card, resolvedProfile)
                val diskPendingAfter = if (isOfflineCacheEnabled) studyQueue?.pendingCount(serverId) ?: 0 else 0
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != startGen) return StudyCardRateOutcome.DeniedWhileLocked
                    val nextQueued = if (persisted) diskPendingAfter else cur.queuedOfflineCount
                    val advanced = advanceDeckState(cur, rating, schedule, effectiveBaseVersion)
                    val banner = if (persisted) {
                        "Connection lost — queued rating offline ($nextQueued pending on disk)."
                    } else {
                        memoryOnlyBannerMessage(advanced.memoryOnlyUnsyncedUpdates.size, prefix = "Connection lost — ")
                    }
                    _state.value = advanced.copy(
                        isOfflineMode = true,
                        queuedOfflineCount = nextQueued,
                        statusBanner = banner,
                    )
                }
                if (persisted) onScheduleDiskSync?.invoke()
                StudyCardRateOutcome.QueuedOffline(schedule, persistedToDisk = persisted)
            }

            is StudyMasterySyncOutcome.PermanentFailure -> {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(errorMessage = outcome.message)
                    }
                }
                StudyCardRateOutcome.Failed(outcome.message)
            }
        }
    }

    suspend fun resolveConflictApplyMine(profile: ServerProfile?): StudyCardRateOutcome {
        val resolvedProfile = profile ?: return StudyCardRateOutcome.Failed("No server configured.")
        val (startGen, conflict) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsFlashcardStudyPresentation(isLocked = cur.isLocked)) {
                return StudyCardRateOutcome.DeniedWhileLocked
            }
            val activeConflict = cur.pendingConflict
                ?: return StudyCardRateOutcome.Failed("No active mastery conflict to resolve.")
            val confirmedVersion = NativeNotesTextUtils.sanitizeVersion(activeConflict.serverVersion)
            if (confirmedVersion == null) {
                val msg = "Server did not return a current note version. Tap Keep Server to reload before retrying."
                _state.value = cur.copy(errorMessage = msg)
                return StudyCardRateOutcome.Failed(msg)
            }
            _state.value = cur.copy(isSubmittingRating = true, errorMessage = null)
            stateGeneration to activeConflict
        }

        val serverId = resolvedProfile.id.trim().lowercase()
        val now = clockMs()
        val retryUpdate = QueuedMasteryUpdate(
            id = conflict.memoryUpdateId ?: UUID.randomUUID().toString(),
            serverId = serverId,
            hostId = conflict.card.hostId,
            vaultId = conflict.card.vaultId,
            path = conflict.card.path,
            noteTitle = conflict.card.title,
            mastery = conflict.schedule.clampedMastery,
            lastReviewed = conflict.schedule.lastReviewed,
            nextReview = conflict.schedule.nextReview,
            baseVersion = NativeNotesTextUtils.sanitizeVersion(conflict.serverVersion),
            createdAtEpochMs = now,
            updatedAtEpochMs = now,
            originSerialized = resolvedProfile.origin?.serialized?.lowercase(),
            serverLabel = resolvedProfile.name,
        )

        val outcome = try {
            service.syncMastery(resolvedProfile, retryUpdate)
        } finally {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isSubmittingRating) {
                    _state.value = cur.copy(isSubmittingRating = false)
                }
            }
        }

        val stillValid = synchronized(lock) { !_state.value.isLocked && stateGeneration == startGen }
        if (!stillValid) return StudyCardRateOutcome.DeniedWhileLocked

        return when (outcome) {
            is StudyMasterySyncOutcome.Succeeded -> {
                conflict.queuedUpdateId?.let { studyQueue?.remove(it) }
                pruneDiskQueueForNote(serverId, conflict.card.hostId, conflict.card.vaultId, conflict.card.path)
                val diskPendingAfter = if (isOfflineCacheEnabled) studyQueue?.pendingCount(serverId) ?: 0 else 0
                if (offlineCache?.isEnabled == true) {
                    offlineCache.updateLessonMetadata(
                        serverId = serverId,
                        hostId = conflict.card.hostId,
                        vaultId = conflict.card.vaultId,
                        path = conflict.card.path,
                        mastery = outcome.mastery,
                        lastReviewed = outcome.lastReviewed,
                        nextReview = outcome.nextReview,
                        version = outcome.newVersion,
                    )
                }
                val nextIdx = synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != startGen) return StudyCardRateOutcome.DeniedWhileLocked
                    val prunedMem = cur.memoryOnlyUnsyncedUpdates.filterNot {
                        (conflict.memoryUpdateId != null && it.id == conflict.memoryUpdateId) ||
                            it.noteKey == retryUpdate.noteKey
                    }
                    val updatedCards = updateCardVersionInList(cur.cards, retryUpdate.noteKey, serverId, outcome.newVersion)
                    val base = cur.copy(
                        cards = updatedCards,
                        memoryOnlyUnsyncedUpdates = prunedMem,
                        isOfflineMode = false,
                        pendingConflict = null,
                        syncedOnlineCount = cur.syncedOnlineCount + 1,
                        queuedOfflineCount = diskPendingAfter,
                        statusBanner = "Resolved conflict — saved L${outcome.mastery}.",
                    )
                    val finalState = if (conflict.advanceDeckOnResolve) {
                        advanceDeckState(base, conflict.rating, conflict.schedule, outcome.newVersion)
                    } else {
                        base
                    }
                    _state.value = finalState
                    finalState.currentIndex
                }
                if (hasPendingRetryableUpdates()) {
                    flushPendingUpdates(resolvedProfile)
                    val ok = synchronized(lock) { !_state.value.isLocked && stateGeneration == startGen }
                    if (!ok) return StudyCardRateOutcome.DeniedWhileLocked
                }
                prefetchCardContents(nextIdx, resolvedProfile, startGen)
                StudyCardRateOutcome.SyncedOnline(conflict.schedule)
            }

            StudyMasterySyncOutcome.NeedsAuth -> {
                synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen) return StudyCardRateOutcome.DeniedWhileLocked
                    clearAllLocked(authenticated = false, errorMessage = "Sign in required to save flashcard progress.")
                }
                onUnauthorized?.invoke()
                StudyCardRateOutcome.Unauthorized
            }

            is StudyMasterySyncOutcome.ConnectivityFailure,
            is StudyMasterySyncOutcome.RetryableFailure,
            -> {
                val persisted: Boolean
                if (isOfflineCacheEnabled) {
                    val qid = conflict.queuedUpdateId
                    persisted = if (qid != null) {
                        studyQueue?.resolveConflictApplyMine(qid, confirmedServerVersion = conflict.serverVersion) != null
                    } else {
                        studyQueue?.enqueue(
                            serverId = serverId,
                            hostId = retryUpdate.hostId,
                            vaultId = retryUpdate.vaultId,
                            path = retryUpdate.path,
                            noteTitle = retryUpdate.noteTitle,
                            mastery = retryUpdate.mastery,
                            lastReviewed = retryUpdate.lastReviewed,
                            nextReview = retryUpdate.nextReview,
                            baseVersion = NativeNotesTextUtils.sanitizeVersion(conflict.serverVersion),
                            originSerialized = retryUpdate.originSerialized,
                            serverLabel = retryUpdate.serverLabel,
                        ) != null
                    }
                    if (persisted) {
                        offlineCache?.updateLessonMetadata(
                            serverId = serverId,
                            hostId = conflict.card.hostId,
                            vaultId = conflict.card.vaultId,
                            path = conflict.card.path,
                            mastery = retryUpdate.mastery,
                            lastReviewed = retryUpdate.lastReviewed,
                            nextReview = retryUpdate.nextReview,
                        )
                    } else {
                        synchronized(lock) {
                            _state.value = _state.value.copy(
                                memoryOnlyUnsyncedUpdates = upsertMemoryOnlyList(
                                    _state.value.memoryOnlyUnsyncedUpdates,
                                    retryUpdate,
                                    overrideBaseVersion = true,
                                ),
                            )
                        }
                    }
                } else {
                    synchronized(lock) {
                        _state.value = _state.value.copy(
                            memoryOnlyUnsyncedUpdates = upsertMemoryOnlyList(
                                _state.value.memoryOnlyUnsyncedUpdates,
                                retryUpdate,
                                overrideBaseVersion = true,
                            ),
                        )
                    }
                    persisted = false
                }
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != startGen) return StudyCardRateOutcome.DeniedWhileLocked
                    val nextQueued = if (persisted && conflict.advanceDeckOnResolve) {
                        cur.queuedOfflineCount + 1
                    } else {
                        cur.queuedOfflineCount
                    }
                    val banner = if (persisted) {
                        "Connection lost — confirmed rating queued offline ($nextQueued pending on disk)."
                    } else {
                        memoryOnlyBannerMessage(cur.memoryOnlyUnsyncedUpdates.size, prefix = "Connection lost — ")
                    }
                    val base = cur.copy(
                        pendingConflict = null,
                        isOfflineMode = true,
                        queuedOfflineCount = nextQueued,
                        statusBanner = banner,
                    )
                    _state.value = if (conflict.advanceDeckOnResolve) {
                        advanceDeckState(base, conflict.rating, conflict.schedule, conflict.serverVersion)
                    } else {
                        base
                    }
                }
                if (persisted) onScheduleDiskSync?.invoke()
                StudyCardRateOutcome.QueuedOffline(conflict.schedule, persistedToDisk = persisted)
            }

            is StudyMasterySyncOutcome.VersionConflict -> {
                conflict.queuedUpdateId?.let { qid ->
                    studyQueue?.parkConflict(qid, outcome.serverVersion, outcome.actorLabel, outcome.message)
                }
                val updatedConflict = conflict.copy(
                    id = UUID.randomUUID().toString(),
                    serverVersion = outcome.serverVersion,
                    actorLabel = outcome.actorLabel,
                    message = outcome.message,
                )
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != startGen) return StudyCardRateOutcome.DeniedWhileLocked
                    _state.value = cur.copy(isOfflineMode = false, pendingConflict = updatedConflict)
                }
                StudyCardRateOutcome.Conflict(updatedConflict)
            }

            is StudyMasterySyncOutcome.PermanentFailure -> {
                conflict.queuedUpdateId?.let { studyQueue?.remove(it) }
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(
                            memoryOnlyUnsyncedUpdates = cur.memoryOnlyUnsyncedUpdates.filterNot {
                                conflict.memoryUpdateId != null && it.id == conflict.memoryUpdateId
                            },
                            pendingConflict = null,
                            errorMessage = outcome.message,
                        )
                    }
                }
                StudyCardRateOutcome.Failed(outcome.message)
            }
        }
    }

    suspend fun resolveConflictKeepServer(profile: ServerProfile?) {
        val (startGen, conflict, cardIdx) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return
            val activeConflict = cur.pendingConflict ?: return
            activeConflict.queuedUpdateId?.let { studyQueue?.remove(it) }
            val nextQueued = if (activeConflict.queuedUpdateId != null && !activeConflict.advanceDeckOnResolve) {
                maxOf(0, cur.queuedOfflineCount - 1)
            } else {
                cur.queuedOfflineCount
            }
            _state.value = cur.copy(
                memoryOnlyUnsyncedUpdates = cur.memoryOnlyUnsyncedUpdates.filterNot {
                    activeConflict.memoryUpdateId != null && it.id == activeConflict.memoryUpdateId
                },
                pendingConflict = null,
                queuedOfflineCount = nextQueued,
                statusBanner = "Kept server version for ${activeConflict.card.title}.",
            )
            Triple(stateGeneration, activeConflict, cur.cards.indexOfFirst { it.id == activeConflict.card.id })
        }
        if (profile != null && cardIdx >= 0) {
            hydrateCard(cardIdx, profile, startGen)
        }
        val ok = synchronized(lock) { !_state.value.isLocked && stateGeneration == startGen }
        if (ok && profile != null && hasPendingRetryableUpdates()) {
            flushPendingUpdates(profile)
        }
    }

    suspend fun flushPendingUpdates(profile: ServerProfile?): StudyMemoryFlushReport {
        val resolvedProfile = profile ?: return snapshotEmptyFlushReport()
        val (startGen, candidateIds) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsFlashcardStudyPresentation(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                cur.isFlushingPendingUpdates ||
                cur.pendingConflict != null
            ) {
                return StudyMemoryFlushReport(
                    remainingMemoryUnsynced = cur.memoryOnlyUnsyncedUpdates.size,
                    remainingPersistedQueued = cur.queuedOfflineCount,
                )
            }
            _state.value = cur.copy(isFlushingPendingUpdates = true, errorMessage = null)
            stateGeneration to cur.memoryOnlyUnsyncedUpdates.map { it.id }
        }

        val serverId = resolvedProfile.id.trim().lowercase()
        val targetOrigin = resolvedProfile.origin?.serialized?.lowercase()
        var attempted = 0
        var succeeded = 0
        var conflicts = 0
        var retryableFailures = 0
        var permanentFailures = 0
        var pausedForAuth = false
        var pausedForOffline = false

        try {
            // 1. Flush memory-only unsynced ratings sequentially (strictly zero disk writes).
            for (itemId in candidateIds) {
                val sentItem = synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != startGen) null
                    else cur.memoryOnlyUnsyncedUpdates.firstOrNull { it.id == itemId }
                } ?: continue
                if (sentItem.serverId != serverId) continue
                val boundOrigin = sentItem.originSerialized
                if (boundOrigin != null && targetOrigin != null && boundOrigin != targetOrigin) {
                    synchronized(lock) {
                        _state.value = _state.value.copy(
                            memoryOnlyUnsyncedUpdates = _state.value.memoryOnlyUnsyncedUpdates.filterNot { it.id == itemId },
                            errorMessage = "Discarded unsynced rating for a different server origin.",
                        )
                    }
                    permanentFailures += 1
                    continue
                }

                if (NativeNotesTextUtils.sanitizeVersion(sentItem.baseVersion) == null) {
                    synchronized(lock) {
                        _state.value = _state.value.copy(
                            memoryOnlyUnsyncedUpdates = _state.value.memoryOnlyUnsyncedUpdates.filterNot { it.id == itemId },
                            errorMessage = "Skipped unsynced rating missing a note version.",
                        )
                    }
                    permanentFailures += 1
                    continue
                }

                val sentRevision = sentItem.revision
                attempted += 1
                val outcome = service.syncMastery(resolvedProfile, sentItem)
                val stillValid = synchronized(lock) { !_state.value.isLocked && stateGeneration == startGen }
                if (!stillValid) break

                when (outcome) {
                    is StudyMasterySyncOutcome.Succeeded -> {
                        pruneDiskQueueForNote(serverId, sentItem.hostId, sentItem.vaultId, sentItem.path)
                        succeeded += 1
                        synchronized(lock) {
                            val cur = _state.value
                            val updatedMem = cur.memoryOnlyUnsyncedUpdates.mapNotNull { item ->
                                when {
                                    item.id != sentItem.id -> item
                                    item.revision == sentRevision -> null
                                    outcome.newVersion.isNotEmpty() -> item.copy(baseVersion = outcome.newVersion)
                                    else -> item
                                }
                            }
                            _state.value = cur.copy(
                                isOfflineMode = false,
                                syncedOnlineCount = cur.syncedOnlineCount + 1,
                                cards = updateCardVersionInList(cur.cards, sentItem.noteKey, serverId, outcome.newVersion),
                                memoryOnlyUnsyncedUpdates = updatedMem,
                            )
                        }
                    }

                    is StudyMasterySyncOutcome.VersionConflict -> {
                        conflicts += 1
                        synchronized(lock) {
                            val cur = _state.value
                            val conflictCard = cur.cards.firstOrNull {
                                it.vaultId == sentItem.vaultId && it.hostId == sentItem.hostId && it.path == sentItem.path
                            } ?: StudyFlashcard(
                                vaultId = sentItem.vaultId,
                                vaultName = cur.vaultName.ifEmpty { "Knowledge Studio" },
                                hostId = sentItem.hostId,
                                path = sentItem.path,
                                title = sentItem.noteTitle,
                                mastery = sentItem.mastery,
                                lastReviewed = sentItem.lastReviewed,
                                nextReview = sentItem.nextReview,
                                version = sentItem.baseVersion,
                            )
                            val conflictSchedule = StudyScheduleResult(
                                mastery = sentItem.mastery,
                                lastReviewed = sentItem.lastReviewed ?: StudyCardScheduler.formatLocalIsoDate(),
                                nextReview = sentItem.nextReview ?: StudyCardScheduler.formatLocalIsoDate(),
                                intervalDays = 1,
                                requeueInSession = false,
                            )
                            _state.value = cur.copy(
                                isOfflineMode = false,
                                pendingConflict = StudyDeckConflictState(
                                    card = conflictCard,
                                    rating = StudyCardRating.GOOD,
                                    schedule = conflictSchedule,
                                    serverVersion = outcome.serverVersion,
                                    actorLabel = outcome.actorLabel,
                                    message = outcome.message,
                                    queuedUpdateId = null,
                                    memoryUpdateId = sentItem.id,
                                    advanceDeckOnResolve = false,
                                ),
                            )
                        }
                        break
                    }

                    StudyMasterySyncOutcome.NeedsAuth -> {
                        synchronized(lock) {
                            clearAllLocked(authenticated = false, errorMessage = "Sign in required to save flashcard progress.")
                        }
                        onUnauthorized?.invoke()
                        pausedForAuth = true
                        break
                    }

                    is StudyMasterySyncOutcome.ConnectivityFailure,
                    is StudyMasterySyncOutcome.RetryableFailure,
                    -> {
                        synchronized(lock) { _state.value = _state.value.copy(isOfflineMode = true) }
                        retryableFailures += 1
                        pausedForOffline = true
                        break
                    }

                    is StudyMasterySyncOutcome.PermanentFailure -> {
                        synchronized(lock) {
                            val cur = _state.value
                            _state.value = cur.copy(
                                isOfflineMode = false,
                                memoryOnlyUnsyncedUpdates = cur.memoryOnlyUnsyncedUpdates.filterNot {
                                    it.id == sentItem.id && it.revision == sentRevision
                                },
                                errorMessage = outcome.message,
                            )
                        }
                        permanentFailures += 1
                    }
                }
            }

            // 2. Flush persisted `OfflineStudySyncQueue` when opt-in cache is enabled.
            val canFlushDisk = synchronized(lock) {
                !pausedForAuth && !pausedForOffline && !_state.value.isLocked &&
                    stateGeneration == startGen && _state.value.pendingConflict == null &&
                    isOfflineCacheEnabled
            }
            if (canFlushDisk) {
                val queue = studyQueue!!
                val adapter = object : StudyMasteryTransport {
                    override suspend fun sync(
                        update: QueuedMasteryUpdate,
                        profile: ServerProfile,
                    ): StudyMasterySyncOutcome {
                        if (NativeNotesTextUtils.sanitizeVersion(update.baseVersion) == null) {
                            return StudyMasterySyncOutcome.PermanentFailure(
                                "Skipped queued rating missing a note version.",
                            )
                        }
                        return service.syncMastery(profile, update)
                    }
                }
                val diskReport = queue.flush(resolvedProfile, adapter, offlineCache)
                val stillValid = synchronized(lock) { !_state.value.isLocked && stateGeneration == startGen }
                if (stillValid) {
                    attempted += diskReport.attempted
                    succeeded += diskReport.succeeded
                    conflicts += diskReport.conflicts
                    retryableFailures += diskReport.retryableFailures
                    permanentFailures += diskReport.permanentFailures
                    if (diskReport.succeeded > 0 || diskReport.permanentFailures > 0 || diskReport.conflicts > 0) {
                        val remainingPending = queue.pendingCount(serverId)
                        synchronized(lock) {
                            val cur = _state.value
                            _state.value = cur.copy(
                                syncedOnlineCount = cur.syncedOnlineCount + diskReport.succeeded,
                                queuedOfflineCount = remainingPending,
                                isOfflineMode = if (diskReport.succeeded > 0) false else cur.isOfflineMode,
                            )
                        }
                    }
                    when {
                        diskReport.pausedForAuth -> {
                            synchronized(lock) {
                                clearAllLocked(authenticated = false, errorMessage = "Sign in required to save flashcard progress.")
                            }
                            onUnauthorized?.invoke()
                            pausedForAuth = true
                        }
                        diskReport.pausedForOffline -> {
                            synchronized(lock) { _state.value = _state.value.copy(isOfflineMode = true) }
                            pausedForOffline = true
                        }
                        diskReport.conflicts > 0 -> {
                            val conflicted = queue.allItems(serverId).firstOrNull {
                                it.status == OfflineStudySyncStatus.CONFLICT
                            }
                            synchronized(lock) {
                                val cur = _state.value
                                val conflictState = conflicted?.let { item ->
                                    val conflictCard = cur.cards.firstOrNull {
                                        it.vaultId == item.vaultId && it.hostId == item.hostId && it.path == item.path
                                    } ?: StudyFlashcard(
                                        vaultId = item.vaultId,
                                        vaultName = cur.vaultName.ifEmpty { "Knowledge Studio" },
                                        hostId = item.hostId,
                                        path = item.path,
                                        title = item.noteTitle,
                                        mastery = item.mastery,
                                        lastReviewed = item.lastReviewed,
                                        nextReview = item.nextReview,
                                        version = item.baseVersion,
                                    )
                                    StudyDeckConflictState(
                                        card = conflictCard,
                                        rating = StudyCardRating.GOOD,
                                        schedule = StudyScheduleResult(
                                            mastery = item.mastery,
                                            lastReviewed = item.lastReviewed ?: StudyCardScheduler.formatLocalIsoDate(),
                                            nextReview = item.nextReview ?: StudyCardScheduler.formatLocalIsoDate(),
                                            intervalDays = 1,
                                            requeueInSession = false,
                                        ),
                                        serverVersion = item.conflictServerVersion,
                                        actorLabel = item.conflictActorLabel,
                                        message = item.lastError ?: "Note changed on the server.",
                                        queuedUpdateId = item.id,
                                        memoryUpdateId = null,
                                        advanceDeckOnResolve = false,
                                    )
                                }
                                _state.value = cur.copy(
                                    isOfflineMode = false,
                                    pendingConflict = conflictState,
                                )
                            }
                        }
                    }
                }
            }

            val remainingPersisted = if (isOfflineCacheEnabled) studyQueue?.pendingCount(serverId) ?: 0 else 0
            val remainingMem = synchronized(lock) {
                val cur = _state.value
                val memCount = cur.memoryOnlyUnsyncedUpdates.size
                if (!cur.isLocked && stateGeneration == startGen) {
                    val updatedQueued = if (isOfflineCacheEnabled) remainingPersisted else cur.queuedOfflineCount
                    val nextBanner = when {
                        pausedForAuth || cur.pendingConflict != null -> cur.statusBanner
                        pausedForOffline && memCount > 0 -> memoryOnlyBannerMessage(memCount, prefix = "Still offline — ")
                        pausedForOffline && remainingPersisted > 0 ->
                            "Still offline — $remainingPersisted rating${if (remainingPersisted == 1) "" else "s"} queued on disk for sync."
                        succeeded > 0 && memCount == 0 && remainingPersisted == 0 ->
                            "Synced $succeeded pending rating${if (succeeded == 1) "" else "s"}."
                        succeeded > 0 ->
                            "Synced $succeeded rating${if (succeeded == 1) "" else "s"}; ${memCount + remainingPersisted} still pending."
                        else -> cur.statusBanner
                    }
                    _state.value = cur.copy(
                        queuedOfflineCount = updatedQueued,
                        isOfflineMode = if (!pausedForOffline && succeeded > 0) false else cur.isOfflineMode,
                        statusBanner = nextBanner,
                    )
                }
                memCount
            }

            return StudyMemoryFlushReport(
                attempted = attempted,
                succeeded = succeeded,
                conflicts = conflicts,
                retryableFailures = retryableFailures,
                permanentFailures = permanentFailures,
                pausedForAuth = pausedForAuth,
                pausedForOffline = pausedForOffline,
                remainingMemoryUnsynced = remainingMem,
                remainingPersistedQueued = remainingPersisted,
            )
        } finally {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isFlushingPendingUpdates) {
                    _state.value = cur.copy(isFlushingPendingUpdates = false)
                }
            }
        }
    }

    suspend fun handleNetworkAvailabilityChanged(isOnline: Boolean, profile: ServerProfile?) {
        val (shouldFlush, shouldPrefetch, startGen, idx) = synchronized(lock) {
            lastKnownOnline = isOnline
            val cur = _state.value
            if (cur.isLocked || !isOnline || profile == null) return
            val pending = cur.memoryOnlyUnsyncedUpdates.isNotEmpty() || (isOfflineCacheEnabled && cur.queuedOfflineCount > 0)
            val currentNeedsVersion = cur.currentCard?.canRate == false
            if (pending) {
                Quad(true, currentNeedsVersion, stateGeneration, cur.currentIndex)
            } else if (cur.isOfflineMode || currentNeedsVersion) {
                val banner = if (cur.isOfflineMode && cur.statusBanner?.contains("offline", ignoreCase = true) == true) {
                    "Back online — ratings will sync immediately."
                } else {
                    cur.statusBanner
                }
                _state.value = cur.copy(isOfflineMode = false, statusBanner = banner)
                Quad(false, true, stateGeneration, cur.currentIndex)
            } else {
                Quad(false, false, stateGeneration, cur.currentIndex)
            }
        }
        if (shouldFlush && profile != null) {
            flushPendingUpdates(profile)
        }
        if (shouldPrefetch && profile != null) {
            prefetchCardContents(idx, profile, startGen, retryFailed = true)
        }
    }

    /**
     * Retries fetching the current flashcard's note body and `baseVersion` after a slow or
     * failed load (or when an offline-cached note was missing a version).
     */
    suspend fun retryCurrentCardLoad(profile: ServerProfile?) {
        val resolvedProfile = profile ?: return
        val (startGen, idx) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || cur.currentIndex !in cur.cards.indices) return
            val updated = cur.cards.toMutableList()
            updated[cur.currentIndex] = updated[cur.currentIndex].copy(
                contentLoadError = null,
            )
            _state.value = cur.copy(cards = updated, errorMessage = null)
            stateGeneration to cur.currentIndex
        }
        hydrateCard(idx, resolvedProfile, startGen)
    }

    private fun pruneDiskQueueForNote(
        serverId: String,
        hostId: String?,
        vaultId: String,
        path: String,
    ) {
        studyQueue?.removeForNote(
            serverId = serverId,
            hostId = hostId,
            vaultId = vaultId,
            path = path,
        )
    }

    private fun clearAllLocked(authenticated: Boolean = _state.value.isAuthenticated, errorMessage: String? = null) {
        stateGeneration += 1
        _state.value = NativeStudyDeckUiState(
            isLocked = _state.value.isLocked,
            isAuthenticated = authenticated,
            errorMessage = errorMessage,
        )
    }

    private fun snapshotEmptyFlushReport(): StudyMemoryFlushReport = synchronized(lock) {
        StudyMemoryFlushReport(
            remainingMemoryUnsynced = _state.value.memoryOnlyUnsyncedUpdates.size,
            remainingPersistedQueued = _state.value.queuedOfflineCount,
        )
    }

    private fun memoryOnlyBannerMessage(count: Int, prefix: String = ""): String {
        val noun = if (count == 1) "rating" else "ratings"
        return "$prefix$count unsynced $noun in memory only (not saved to disk). Retry Sync before closing."
    }

    private fun upsertMemoryOnlyList(
        existing: List<QueuedMasteryUpdate>,
        update: QueuedMasteryUpdate,
        overrideBaseVersion: Boolean,
    ): List<QueuedMasteryUpdate> {
        val idx = existing.indexOfFirst { it.noteKey == update.noteKey }
        if (idx < 0) return existing + update
        val prev = existing[idx]
        val merged = prev.copy(
            noteTitle = update.noteTitle,
            mastery = update.mastery,
            lastReviewed = update.lastReviewed,
            nextReview = update.nextReview,
            baseVersion = if (overrideBaseVersion) update.baseVersion else (prev.baseVersion ?: update.baseVersion),
            originSerialized = prev.originSerialized ?: update.originSerialized,
            serverLabel = prev.serverLabel ?: update.serverLabel,
            revision = prev.revision + 1,
            updatedAtEpochMs = clockMs(),
        )
        return existing.toMutableList().apply { this[idx] = merged }
    }

    private fun updateCardVersionInList(
        cards: List<StudyFlashcard>,
        noteKey: String,
        serverId: String,
        newVersion: String,
    ): List<StudyFlashcard> {
        if (newVersion.isEmpty()) return cards
        return cards.map { c ->
            val key = "$serverId|${c.hostId.orEmpty()}|${c.vaultId}|${c.path}"
            if (key == noteKey) c.copy(version = newVersion) else c
        }
    }

    private fun enqueueOfflineRating(
        update: QueuedMasteryUpdate,
        card: StudyFlashcard,
        profile: ServerProfile,
    ): Boolean {
        val serverId = profile.id.trim().lowercase()
        if (!isOfflineCacheEnabled) {
            synchronized(lock) {
                val cur = _state.value
                _state.value = cur.copy(
                    memoryOnlyUnsyncedUpdates = upsertMemoryOnlyList(
                        cur.memoryOnlyUnsyncedUpdates,
                        update,
                        overrideBaseVersion = false,
                    ),
                )
            }
            return false
        }
        val queued = studyQueue?.enqueue(
            serverId = serverId,
            hostId = update.hostId,
            vaultId = update.vaultId,
            path = update.path,
            noteTitle = update.noteTitle,
            mastery = update.mastery,
            lastReviewed = update.lastReviewed,
            nextReview = update.nextReview,
            baseVersion = update.baseVersion,
            originSerialized = update.originSerialized,
            serverLabel = update.serverLabel,
        )
        if (queued != null) {
            offlineCache?.updateLessonMetadata(
                serverId = serverId,
                hostId = card.hostId,
                vaultId = card.vaultId,
                path = card.path,
                mastery = update.mastery,
                lastReviewed = update.lastReviewed,
                nextReview = update.nextReview,
            )
            return true
        }
        return false
    }

    private fun advanceDeckState(
        state: NativeStudyDeckUiState,
        rating: StudyCardRating,
        schedule: StudyScheduleResult,
        newVersion: String?,
    ): NativeStudyDeckUiState {
        if (state.currentIndex !in state.cards.indices) return state
        val mutable = state.cards.toMutableList()
        val ratedCard = mutable[state.currentIndex].copy(
            mastery = schedule.clampedMastery,
            lastReviewed = schedule.lastReviewed,
            nextReview = schedule.nextReview,
            due = false,
            overdueDays = 0,
            version = if (!newVersion.isNullOrEmpty()) newVersion else mutable[state.currentIndex].version,
        )
        mutable[state.currentIndex] = ratedCard
        if (schedule.requeueInSession && mutable.size < state.initialDeckSize + 20) {
            mutable.add(ratedCard.copy(due = true))
        }
        val nextCounts = state.ratingCounts.toMutableMap()
        nextCounts[rating] = (nextCounts[rating] ?: 0) + 1
        return state.copy(
            cards = mutable,
            reviewedCount = state.reviewedCount + 1,
            ratingCounts = nextCounts,
            isCardFlipped = false,
            currentIndex = state.currentIndex + 1,
        )
    }

    private fun buildPrioritizedDeck(
        status: StudyLearningStatusSnapshot,
        focusPath: String?,
        includePracticeFallback: Boolean,
    ): List<StudyFlashcard> {
        val ordered = ArrayList<StudyFlashcard>()
        val seen = HashSet<String>()
        fun appendIfNew(card: StudyFlashcard) {
            if (seen.add(card.path)) ordered.add(card)
        }
        if (!focusPath.isNullOrBlank()) {
            val focused = status.dueForReview.firstOrNull { it.path == focusPath }
                ?: status.allTrackLessons.firstOrNull { it.path == focusPath }
                ?: status.unlockedNext.firstOrNull { it.path == focusPath }
            if (focused != null) appendIfNew(focused)
        }
        val sortedDue = status.dueForReview.sortedWith(
            compareByDescending<StudyFlashcard> { it.safeOverdueDays }
                .thenBy { it.clampedMastery }
                .thenBy { it.title.lowercase() },
        )
        sortedDue.forEach(::appendIfNew)
        if (ordered.isEmpty() && includePracticeFallback) {
            status.unlockedNext.forEach(::appendIfNew)
            status.allTrackLessons.forEach(::appendIfNew)
        }
        return ordered.take(50)
    }

    private fun loadOfflineFallbackDeck(
        profile: ServerProfile,
        vaultId: String?,
        vaultName: String,
        hostId: String?,
        focusPath: String?,
        asOfDate: String,
        banner: String,
        startGen: Long,
    ) {
        val cache = offlineCache
        if (cache == null || !cache.isEnabled) {
            synchronized(lock) {
                if (_state.value.isLocked || stateGeneration != startGen) return
                _state.value = _state.value.copy(
                    isOfflineMode = true,
                    isLoading = false,
                    cards = emptyList(),
                    initialDeckSize = 0,
                    statusBanner = "Enable \"Cache Recent Notes Offline\" in Settings to study flashcards offline.",
                )
            }
            return
        }

        val cachedNotes = cache.notes(profile.id.trim().lowercase())
        val matching = cachedNotes.filter { note ->
            if (!vaultId.isNullOrBlank() && note.vaultId != vaultId) return@filter false
            if (hostId != null && note.hostId != hostId) return@filter false
            note.isStudyLesson || note.path == focusPath
        }
        val sourceNotes = matching.ifEmpty {
            cachedNotes.filter { note ->
                if (!vaultId.isNullOrBlank() && note.vaultId != vaultId) return@filter false
                if (hostId != null && note.hostId != hostId) return@filter false
                true
            }
        }
        val built = sourceNotes.map { note ->
            val (cues, answer) = StudyFlashcardExtractor.extract(note.markdown)
            val isDue = if (note.nextReview != null) note.nextReview <= asOfDate else note.mastery != null
            StudyFlashcard(
                vaultId = note.vaultId,
                vaultName = note.vaultName ?: vaultName.ifEmpty { "Offline Vault" },
                hostId = note.hostId,
                path = note.path,
                title = note.title,
                track = note.track.orEmpty(),
                trackTitle = note.trackTitle ?: note.track ?: "Cached Notes",
                mastery = note.mastery ?: 0,
                lastReviewed = note.lastReviewed,
                nextReview = note.nextReview,
                due = isDue,
                overdueDays = 0,
                unlocked = true,
                version = NativeNotesTextUtils.sanitizeVersion(note.version),
                promptCues = cues,
                answerMarkdown = answer,
                isContentLoaded = true,
                isLoadingContent = false,
                contentLoadError = if (NativeNotesTextUtils.sanitizeVersion(note.version) == null) {
                    "Cached lesson is missing a note version. Reconnect and retry before rating."
                } else {
                    null
                },
                isOfflineCard = true,
            )
        }.sortedWith { lhs, rhs ->
            if (focusPath != null) {
                val lf = lhs.path == focusPath
                val rf = rhs.path == focusPath
                if (lf != rf) return@sortedWith if (lf) -1 else 1
            }
            if (lhs.due != rhs.due) return@sortedWith if (lhs.due) -1 else 1
            if (lhs.clampedMastery != rhs.clampedMastery) return@sortedWith lhs.clampedMastery.compareTo(rhs.clampedMastery)
            lhs.title.compareTo(rhs.title, ignoreCase = true)
        }

        synchronized(lock) {
            if (_state.value.isLocked || stateGeneration != startGen) return
            _state.value = _state.value.copy(
                isOfflineMode = true,
                isLoading = false,
                cards = built,
                initialDeckSize = built.size,
                statusBanner = if (built.isEmpty()) "No cached study lessons available offline yet." else banner,
            )
        }
    }

    private suspend fun prefetchCardContents(
        index: Int,
        profile: ServerProfile,
        startGen: Long,
        retryFailed: Boolean = false,
    ) {
        val indicesToLoad = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || cur.isOfflineMode || stateGeneration != startGen) return
            listOf(index, index + 1).filter { i ->
                if (i !in cur.cards.indices) return@filter false
                val c = cur.cards[i]
                (!c.isContentLoaded || !c.canRate) && !c.isLoadingContent && (retryFailed || c.contentLoadError == null)
            }
        }
        for (i in indicesToLoad) {
            hydrateCard(i, profile, startGen)
        }
    }

    private suspend fun hydrateCard(index: Int, profile: ServerProfile, startGen: Long) {
        val card = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGen || index !in cur.cards.indices) return
            val target = cur.cards[index]
            if (target.isLoadingContent) return
            val updated = cur.cards.toMutableList()
            updated[index] = target.copy(isLoadingContent = true, contentLoadError = null)
            _state.value = cur.copy(cards = updated)
            target
        }
        try {
            val doc = service.fetchLessonNote(profile, card.vaultId, card.vaultName, card.path, card.hostId)
            val (cues, answer) = StudyFlashcardExtractor.extract(doc.content, card.prereqs)
            val safeVersion = NativeNotesTextUtils.sanitizeVersion(doc.version)
            val versionError = if (safeVersion == null) {
                "Server returned no version for this lesson. Retry before rating."
            } else {
                null
            }
            val shouldPersist = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen || index !in cur.cards.indices || cur.cards[index].id != card.id) {
                    return
                }
                val updated = cur.cards.mapIndexed { idx, c ->
                    if (idx == index || c.id == card.id) {
                        c.copy(
                            version = safeVersion,
                            promptCues = cues,
                            answerMarkdown = answer,
                            isContentLoaded = true,
                            isLoadingContent = false,
                            contentLoadError = versionError,
                        )
                    } else {
                        c
                    }
                }
                _state.value = cur.copy(cards = updated)
                cur.isAuthenticated
            }
            val cache = offlineCache
            if (shouldPersist && cache != null && cache.isEnabled) {
                val serverId = profile.id.trim().lowercase()
                val (bounded, truncated) = NativeNotesTextUtils.sanitizeAndTruncateUtf8(
                    doc.content,
                    OfflineNotesLimits.MAX_BRIDGE_MARKDOWN_BYTES,
                )
                val req = OfflineNoteSyncRequest(
                    serverId = serverId,
                    hostId = card.hostId,
                    vaultId = card.vaultId,
                    vaultName = NativeNotesTextUtils.sanitizeSingleLine(card.vaultName, OfflineNotesLimits.MAX_VAULT_NAME_LENGTH, "")
                        .ifEmpty { null },
                    path = card.path,
                    title = NativeNotesTextUtils.sanitizeSingleLine(card.title, OfflineNotesLimits.MAX_TITLE_LENGTH),
                    markdown = bounded,
                    version = NativeNotesTextUtils.sanitizeVersion(doc.version),
                    mastery = card.clampedMastery,
                    lastReviewed = card.lastReviewed,
                    nextReview = card.nextReview,
                    track = card.track.ifEmpty { null }?.let {
                        NativeNotesTextUtils.sanitizeSingleLine(it, OfflineNotesLimits.MAX_TRACK_LENGTH, "").ifEmpty { null }
                    },
                    trackTitle = card.displayTrackTitle.let {
                        NativeNotesTextUtils.sanitizeSingleLine(it, OfflineNotesLimits.MAX_TRACK_LENGTH, "").ifEmpty { null }
                    },
                    updatedAtMs = if (doc.mtimeMs > 0.0) doc.mtimeMs.toLong() else clockMs(),
                    truncated = truncated,
                )
                cache.upsert(req, serverId = serverId)
            }
        } catch (ce: CancellationException) {
            synchronized(lock) {
                val cur = _state.value
                if (stateGeneration == startGen && index in cur.cards.indices && cur.cards[index].id == card.id) {
                    val updated = cur.cards.toMutableList()
                    updated[index] = updated[index].copy(isLoadingContent = false)
                    _state.value = cur.copy(cards = updated)
                }
            }
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen) return
                    clearAllLocked(authenticated = false, errorMessage = err.userMessage)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen && index in cur.cards.indices && cur.cards[index].id == card.id) {
                        val updated = cur.cards.toMutableList()
                        updated[index] = updated[index].copy(
                            isLoadingContent = false,
                            contentLoadError = "Could not load note version (${err.userMessage}).",
                        )
                        _state.value = cur.copy(cards = updated)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen && index in cur.cards.indices && cur.cards[index].id == card.id) {
                    val reason = err.message?.takeIf { it.isNotBlank() } ?: "network error"
                    val updated = cur.cards.toMutableList()
                    updated[index] = updated[index].copy(
                        isLoadingContent = false,
                        contentLoadError = "Could not load note version ($reason).",
                    )
                    _state.value = cur.copy(cards = updated)
                }
            }
        }
    }

    private data class Quad<A, B, C, D>(val a: A, val b: B, val c: C, val d: D)
}
