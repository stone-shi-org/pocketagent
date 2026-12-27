package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.URLEncoder
import java.nio.file.AccessDeniedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.GeneralSecurityException
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Base64
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

// ---- Limits & Configuration ----

/**
 * Safety bounds and encoding settings for PA-389 crash-safe long-form meeting
 * and lecture recording (mirrors iOS PA-363 `MeetingRecorderLimits`).
 *
 * Privacy & safety invariants:
 * - Meeting audio lives strictly in app-private encrypted staging (`noBackupFilesDir`,
 *   excluded from Android Auto Backup & device transfer) — never in shared storage,
 *   cloud backup, AppSearch, or logs.
 * - Local audio chunk files are deleted immediately once server upload & Notes save
 *   are confirmed, or upon explicit user discard.
 * - Never auto-approves edits or tool calls when triggering optional Pocket Agent
 *   follow-up summaries.
 */
object MeetingRecorderLimits {
    /** Default sequential chunk duration (5 minutes = 300 s; ~2.4 MB AAC at 64 kbps,
     *  and 9.6 MB decoded 16 kHz mono PCM16 — safely under server's 10 MiB `MAX_VOICE_AUDIO_BYTES`). */
    const val DEFAULT_CHUNK_DURATION_SECONDS: Double = 5.0 * 60.0

    /** Hard total duration cap per recording session (120 minutes = 7,200 s). */
    const val MAX_TOTAL_DURATION_SECONDS: Double = 120.0 * 60.0

    /** Bounded total on-disk staging budget across all pending recordings (128 MiB). */
    const val MAX_TOTAL_DISK_BYTES: Long = 128L * 1024L * 1024L

    /** Maximum byte size permitted for a single audio chunk file (20 MiB). */
    const val MAX_SINGLE_CHUNK_BYTES: Long = 20L * 1024L * 1024L

    /** Maximum simultaneous pending/failed recordings kept in staging. */
    const val MAX_PENDING_RECORDINGS: Int = 24

    /** Maximum title length (Unicode code points). */
    const val MAX_TITLE_CODE_POINTS: Int = 120

    /** Maximum follow-up prompt length (Unicode code points). */
    const val MAX_FOLLOW_UP_PROMPT_CODE_POINTS: Int = 600

    /** Maximum continuity tail forwarded as `prompt` to `POST /api/voice/transcribe`
     *  (well under the server's 500-char cap). */
    const val MAX_CONTINUITY_PROMPT_CHARS: Int = 240

    /**
     * Truncation-tolerant AAC-ADTS recording parameters (unlike plain MP4/M4A whose `moov`
     * atom is written only on clean `MediaRecorder.stop()`, ADTS AAC prefixes every frame
     * with a 7-byte sync header so segments interrupted by process kill or battery drop remain
     * decodable up to the last flushed AAC frame; `.m4a` chunks are also decoded seamlessly).
     */
    const val SAMPLE_RATE: Int = 44_100
    const val CHANNEL_COUNT: Int = 1
    const val BIT_RATE: Int = 64_000
    const val MIME_TYPE: String = "audio/aac"
    const val FILE_EXTENSION: String = "aac"

    /** Wire format expected by `POST /api/voice/transcribe` (`VoiceAudioUpload`). */
    const val TRANSCRIBE_SAMPLE_RATE_HZ: Int = 16_000
    const val TRANSCRIBE_BYTES_PER_SECOND: Int = 32_000 // 16 kHz * mono * 16-bit PCM

    /** Max raw PCM16 bytes per single `POST /api/voice/transcribe` request (~5 min = 9.6 MB < 10 MiB cap). */
    const val MAX_SINGLE_TRANSCRIBE_PCM_BYTES: Int = 9_600_000

    /** Fallback slice size (~20 s = 640 KB raw -> ~853 KB base64) if an older server returns HTTP 413. */
    const val FALLBACK_413_SLICE_PCM_BYTES: Int = 640_000

    /** Maximum UTF-16 code units per `POST /api/notes/vaults/:id/capture` request
     *  (safely below server `LIMITS.maxInputChars = 128 * 1024 = 131_072` JS characters). */
    const val MAX_CAPTURE_PART_UTF16_LENGTH: Int = 120_000

    /** Maximum title characters accepted by `NoteCaptureRequest.title`. */
    const val MAX_CAPTURE_TITLE_CHARS: Int = 120

    const val STAGING_DIRECTORY_NAME: String = "meeting-recorder-staging"
    const val MANIFEST_FILE_NAME: String = "manifest.json"
    const val CORRUPT_MANIFEST_PREFIX: String = "manifest.corrupt-"
    const val DEFAULT_FOLLOW_UP_PROMPT: String =
        "Summarize this meeting transcript, list key decisions, and extract action items with owners and next steps."
}

/**
 * Pure-JVM classifier distinguishing genuine header-only empty audio containers
 * from larger files holding real audio payload bytes that must be treated as corrupt
 * if they report zero frames or fail to decode.
 */
object MeetingEmptySegmentClassifier {
    /** Maximum on-disk byte size for a genuine header-only AAC/M4A segment (32 KiB). */
    const val MAX_HEADER_ONLY_FILE_BYTES: Long = 32L * 1024L

    fun isHeaderOnly(fileSizeBytes: Long): Boolean =
        fileSizeBytes in 0L..MAX_HEADER_ONLY_FILE_BYTES
}

/**
 * Encryption seam for app-private meeting staging (`manifest.json` and closed audio chunks).
 *
 * In `:app`, backed by Android Keystore + Tink AEAD (`AES256_GCM`) inside `noBackupFilesDir`.
 * In `:core:test`, [PlaintextMeetingStagingCipher] enables deterministic raw-file tests.
 */
interface MeetingStagingCipher {
    val isEncrypted: Boolean
    fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray
    fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray
}

object PlaintextMeetingStagingCipher : MeetingStagingCipher {
    override val isEncrypted: Boolean = false
    override fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray = plaintext.copyOf()
    override fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray = ciphertext.copyOf()
}

// ---- Domain Types ----

/** Target inside the chosen Notes vault where the stitched transcript lands. */
@Serializable
enum class MeetingNotesDestination(
    val wireValue: String,
    val displayName: String,
) {
    @SerialName("daily")
    DAILY_NOTE("daily", "Daily Note"),

    @SerialName("inbox")
    INBOX_NOTE("inbox", "Notes Inbox"),

    @SerialName("knowledge-raw")
    KNOWLEDGE_RAW("knowledge-raw", "Knowledge Studio (raw/)");

    companion object {
        fun fromWire(raw: String?): MeetingNotesDestination? =
            entries.firstOrNull { it.wireValue == raw?.trim()?.lowercase(Locale.US) }
    }
}

/** Per-chunk lifecycle state persisted atomically in the staging manifest. */
@Serializable
enum class MeetingChunkStatus {
    /** Currently open and being written by the ForegroundService recorder. */
    @SerialName("recording")
    RECORDING,

    /** Closed cleanly (or crash-recovered) on disk and ready for transcription upload. */
    @SerialName("staged")
    STAGED,

    /** Confirmed transcribed by `POST /api/voice/transcribe` (skipped on retry). */
    @SerialName("transcribed")
    TRANSCRIBED,

    /** Crash-recovered segment failed decoding due to confirmed content corruption;
     *  replaced with `"[audio segment N unrecoverable]"` when sibling segments decode. */
    @SerialName("unrecoverable")
    UNRECOVERABLE,

    /** Header-only container with zero decodable audio frames; omitted neutrally and
     *  deleted only together with the session after confirmed Notes ingest. */
    @SerialName("empty")
    EMPTY,

    /** Last transcription attempt failed (retried idempotently on next upload). */
    @SerialName("failed")
    FAILED,
}

/** Overall lifecycle state of a crash-safe meeting recording session. */
@Serializable
enum class MeetingRecordingState {
    @SerialName("recording")
    RECORDING,

    @SerialName("paused_interruption")
    PAUSED_INTERRUPTION,

    @SerialName("paused_focus_loss")
    PAUSED_FOCUS_LOSS,

    @SerialName("paused_user")
    PAUSED_USER,

    @SerialName("pending_upload")
    PENDING_UPLOAD,

    @SerialName("uploading")
    UPLOADING,

    @SerialName("failed")
    FAILED,

    @SerialName("completed")
    COMPLETED;

    val isActiveSession: Boolean
        get() = this == RECORDING ||
            this == PAUSED_INTERRUPTION ||
            this == PAUSED_FOCUS_LOSS ||
            this == PAUSED_USER
}

/** Typed errors surfaced by [MeetingRecorderStore] and [MeetingRecorderUploader]. */
sealed class MeetingRecorderError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : MeetingRecorderError("Unlock PocketAgent to use the meeting recorder.")
    data object ProtectedDataUnavailable :
        MeetingRecorderError("Unlock your device to read and upload protected meeting recordings.")

    data object SignedOut : MeetingRecorderError("Sign in to PocketAgent to upload meeting transcripts.")
    data object NotConfigured : MeetingRecorderError("Connect a PocketAgent server before uploading.")
    data object ServerProfileMismatch :
        MeetingRecorderError("This recording belongs to a different server. Switch to its original server to upload.")

    data object InvalidServerUrl : MeetingRecorderError("The configured server URL is invalid.")
    data object CrossOriginRedirectRefused :
        MeetingRecorderError("Refused an unexpected cross-origin redirect from the server.")

    data object AlreadyRecording : MeetingRecorderError("Another meeting recording is already active.")
    data object SessionNotFound : MeetingRecorderError("Meeting recording could not be found.")
    data object ChunkNotFound : MeetingRecorderError("Audio segment could not be found.")
    data class InvalidState(val detail: String) : MeetingRecorderError(detail)
    data class DurationCapReached(val maxMinutes: Int) :
        MeetingRecorderError("Reached the $maxMinutes-minute recording limit. Saved all completed segments.")

    data class DiskBudgetExceeded(val maxMegabytes: Int) :
        MeetingRecorderError("Reached the $maxMegabytes MB local recording budget. Upload or delete pending recordings to free space.")

    data class MaxPendingRecordingsReached(val maxCount: Int) :
        MeetingRecorderError("Maximum of $maxCount pending recordings reached. Upload or delete an older recording first.")

    data object UnsafePath : MeetingRecorderError("Refused access outside the meeting staging directory.")
    data object EmptyAudio : MeetingRecorderError("Recording contained no audio data.")
    data object EmptyAudioSegment : MeetingRecorderError("Audio segment contained no recorded audio frames.")
    data class FileAccessUnavailable(val detail: String = "") : MeetingRecorderError(
        detail.ifBlank { "Audio segment is temporarily inaccessible while the device is locked — will retry after unlock." },
    )

    data class CorruptAudioSegment(val detail: String = "") : MeetingRecorderError(
        detail.ifBlank { "Audio segment was corrupted and could not be decoded." },
    )

    data object NoDecodableAudio :
        MeetingRecorderError("No audio segments could be decoded. Export the audio or delete this pending recording.")

    data object NoVaultAvailable : MeetingRecorderError("Select a Notes vault before uploading.")
    data class TranscriptionFailed(val detail: String = "") :
        MeetingRecorderError(detail.ifBlank { "Audio transcription failed." })

    data class NotesSaveFailed(val detail: String = "") :
        MeetingRecorderError(detail.ifBlank { "Could not save transcript to Notes." })

    data class FollowUpFailed(val detail: String = "") :
        MeetingRecorderError(detail.ifBlank { "Saved transcript, but follow-up agent prompt failed." })

    data class IoFailed(val detail: String = "") :
        MeetingRecorderError(detail.ifBlank { "Local staging storage error." })

    companion object {
        /**
         * Returns `true` when [error] (or a cause in its chain) represents a retryable
         * file-open, permission, or device-locked keystore/storage failure rather than
         * malformed audio content.
         */
        fun isRetryableFileAccessError(error: Throwable): Boolean {
            var current: Throwable? = error
            var depth = 0
            while (current != null && depth < 6) {
                depth += 1
                when (current) {
                    is ProtectedDataUnavailable,
                    is FileAccessUnavailable,
                    is AccessDeniedException,
                    is SecurityException,
                    -> return true

                    is GeneralSecurityException -> return true
                }
                val msg = current.message?.lowercase(Locale.US).orEmpty()
                if (msg.contains("permission denied") ||
                    msg.contains("eacces") ||
                    msg.contains("eperm") ||
                    msg.contains("ebusy") ||
                    msg.contains("keystore") ||
                    msg.contains("user not authenticated")
                ) {
                    return true
                }
                current = current.cause
            }
            return false
        }
    }
}

/**
 * Pure-JVM seam reporting whether credential-encrypted device storage & Android Keystore
 * are currently unlocked (wired to `UserManager.isUserUnlocked` in `:app`).
 */
fun interface ProtectedDataAvailabilityChecker {
    fun isProtectedDataAvailable(): Boolean
}

class StaticProtectedDataAvailabilityChecker(
    private val available: Boolean,
) : ProtectedDataAvailabilityChecker {
    override fun isProtectedDataAvailable(): Boolean = available
}

/** One sequential bounded audio segment belonging to a [MeetingRecordingSession]. */
@Serializable
data class MeetingAudioChunk(
    val id: String = UUID.randomUUID().toString(),
    val index: Int,
    val fileName: String,
    /** Stable client idempotency key sent on `POST /api/voice/transcribe` (`Idempotency-Key` header). */
    val idempotencyKey: String,
    /** Cumulative start time from the beginning of the meeting (seconds). */
    val startOffsetSeconds: Double,
    val durationSeconds: Double = 0.0,
    val byteCount: Long = 0L,
    val status: MeetingChunkStatus = MeetingChunkStatus.RECORDING,
    /** True when this segment was still `RECORDING` during an OS kill / battery drop and
     *  recovered on relaunch without a clean `MediaRecorder.stop()`. */
    val recoveredFromCrash: Boolean = false,
    /** True when the on-disk chunk file is AEAD-encrypted via [MeetingStagingCipher]. */
    val encrypted: Boolean = false,
    /** Transient transcribed text stored only until confirmed Notes save or discard. */
    val transcriptText: String? = null,
    val lastError: String? = null,
    val createdAtEpochMs: Long = System.currentTimeMillis(),
    val closedAtEpochMs: Long? = null,
) {
    val endOffsetSeconds: Double
        get() = max(0.0, startOffsetSeconds) + max(0.0, durationSeconds)

    /** Human-readable placeholder inserted when a crash-corrupted segment cannot be decoded. */
    val unrecoverablePlaceholder: String
        get() = "[audio segment ${index + 1} unrecoverable]"
}

/** Persistent manifest record for one crash-safe meeting or lecture recording. */
@Serializable
data class MeetingRecordingSession(
    val id: String = UUID.randomUUID().toString(),
    val profileId: String,
    val hostId: String? = null,
    val vaultId: String? = null,
    val vaultName: String? = null,
    val title: String,
    val destination: MeetingNotesDestination = MeetingNotesDestination.INBOX_NOTE,
    /** Opt-in follow-up prompt sent to the vault's Pocket Agent after transcript ingest.
     *  Never auto-approves edits. */
    val triggerFollowUpAgent: Boolean = false,
    val followUpWorkspaceId: String? = null,
    val followUpPrompt: String = MeetingRecorderLimits.DEFAULT_FOLLOW_UP_PROMPT,
    /** Deterministic client idempotency key forwarded to `POST /api/notes/vaults/:id/capture`. */
    val captureId: String = "meeting-${id.lowercase(Locale.US)}",
    /** Deterministic vault-relative path when saving into Knowledge Studio `raw/`. */
    val plannedRawNotePath: String? = null,
    val savedNotePath: String? = null,
    /** Number of ordered `/capture` parts already confirmed saved during a multi-part upload. */
    val savedCapturePartCount: Int = 0,
    val followUpChatId: String? = null,
    val followUpSent: Boolean = false,
    val state: MeetingRecordingState = MeetingRecordingState.RECORDING,
    val chunks: List<MeetingAudioChunk> = emptyList(),
    val createdAtEpochMs: Long = System.currentTimeMillis(),
    val updatedAtEpochMs: Long = createdAtEpochMs,
    val endedAtEpochMs: Long? = null,
    val lastError: String? = null,
    val interruptionCount: Int = 0,
    val hitDurationCap: Boolean = false,
    val hitDiskCap: Boolean = false,
    /** Normalized origin (`scheme://host[:port]`) where this recording started, preventing
     *  uploads to a different origin if the profile's URL is later edited. */
    val originSerialized: String? = null,
    /** Non-secret display label of the server where this recording started. */
    val serverLabel: String? = null,
    /** Non-null when the originating server was removed or changed origin. */
    val detachedFromServerReason: String? = null,
) {
    val isDetachedFromServer: Boolean
        get() = detachedFromServerReason != null

    val totalDurationSeconds: Double
        get() = chunks.sumOf { max(0.0, it.durationSeconds) }

    val totalByteCount: Long
        get() = chunks.sumOf { max(0L, it.byteCount) }

    val transcribedChunkCount: Int
        get() = chunks.count { it.status == MeetingChunkStatus.TRANSCRIBED }

    val unrecoverableChunkCount: Int
        get() = chunks.count { it.status == MeetingChunkStatus.UNRECOVERABLE }

    val emptyChunkCount: Int
        get() = chunks.count { it.status == MeetingChunkStatus.EMPTY }

    val activeRecordingChunk: MeetingAudioChunk?
        get() = chunks.lastOrNull { it.status == MeetingChunkStatus.RECORDING }

    val canUpload: Boolean
        get() = (state == MeetingRecordingState.PENDING_UPLOAD || state == MeetingRecordingState.FAILED) &&
            chunks.isNotEmpty() && !isDetachedFromServer

    companion object {
        private val fallbackTitleFormatter: DateTimeFormatter =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm", Locale.US).withZone(ZoneOffset.UTC)

        fun sanitizeTitle(raw: String, fallbackEpochMs: Long = System.currentTimeMillis()): String {
            val cleaned = stripControlChars(raw.replace('\r', ' ').replace('\n', ' ')).trim()
            if (cleaned.isNotEmpty()) {
                return AppSearchRequestValidator.truncateSafeUnicode(
                    cleaned,
                    MeetingRecorderLimits.MAX_TITLE_CODE_POINTS,
                ).trim()
            }
            return "Meeting ${fallbackTitleFormatter.format(Instant.ofEpochMilli(fallbackEpochMs))}"
        }

        fun sanitizeFollowUpPrompt(raw: String): String {
            val cleaned = raw.replace("\u0000", "").trim()
            return AppSearchRequestValidator.truncateSafeUnicode(
                cleaned,
                MeetingRecorderLimits.MAX_FOLLOW_UP_PROMPT_CODE_POINTS,
            ).trim()
        }

        fun cleanOptionalId(raw: String?): String? {
            val trimmed = raw?.trim().orEmpty()
            return trimmed.ifEmpty { null }
        }

        fun cleanOptionalLabel(raw: String?): String? {
            val cleaned = stripControlChars(raw.orEmpty()).trim()
            if (cleaned.isEmpty()) return null
            return AppSearchRequestValidator.truncateSafeUnicode(cleaned, 120).trim().ifEmpty { null }
        }

        private fun stripControlChars(value: String): String {
            val sb = StringBuilder(value.length)
            var i = 0
            while (i < value.length) {
                val cp = value.codePointAt(i)
                val step = Character.charCount(cp)
                if (!Character.isISOControl(cp) && cp !in 0xD800..0xDFFF) {
                    sb.appendCodePoint(cp)
                }
                i += step
            }
            return sb.toString()
        }
    }
}

/** Outcome returned when rolling over from the current chunk to the next segment. */
sealed class MeetingRolloverOutcome {
    data class Continued(val nextChunk: MeetingAudioChunk, val nextFile: File) : MeetingRolloverOutcome()
    data class StoppedAtDurationCap(val session: MeetingRecordingSession) : MeetingRolloverOutcome()
    data class StoppedAtDiskCap(val session: MeetingRecordingSession) : MeetingRolloverOutcome()
}

/** Outcome returned when handling an Android AudioFocus interruption end. */
sealed class MeetingInterruptionEndOutcome {
    data class Resumed(val nextChunk: MeetingAudioChunk, val nextFile: File) : MeetingInterruptionEndOutcome()
    data class StayedPaused(val session: MeetingRecordingSession) : MeetingInterruptionEndOutcome()
    data class StoppedAtCap(val session: MeetingRecordingSession) : MeetingInterruptionEndOutcome()
}

/** Root atomic manifest JSON stored at `<stagingDirectory>/manifest.json`. */
@Serializable
data class MeetingRecorderManifest(
    val version: Int = CURRENT_VERSION,
    val sessions: List<MeetingRecordingSession> = emptyList(),
    val updatedAtEpochMs: Long = System.currentTimeMillis(),
) {
    companion object {
        const val CURRENT_VERSION: Int = 1
    }
}

// ---- Transcript Stitching & Deterministic Multi-Part Splitting ----

/**
 * One ordered chunk of a stitched transcript sized strictly within the server's
 * `POST /api/notes/vaults/:id/capture` `128 Ki` character (`maxInputChars`) cap.
 */
data class MeetingCapturePart(
    val partIndex: Int,
    val totalParts: Int,
    val captureId: String,
    val title: String,
    val text: String,
)

/**
 * Pure-JVM formatter stitching chronologically transcribed chunks into clean
 * timestamped Markdown for Daily Note, Inbox, or Knowledge Studio `raw/`.
 */
object MeetingTranscriptStitcher {
    private val utcDateFormatter: DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd", Locale.US).withZone(ZoneOffset.UTC)

    /** Formats an elapsed offset as `MM:SS` (under 1 hour) or `H:MM:SS` (1 hour+). */
    fun formatTimestamp(seconds: Double): String {
        if (!seconds.isFinite() || seconds <= 0.0) return "00:00"
        val whole = seconds.toInt()
        val hours = whole / 3600
        val minutes = (whole % 3600) / 60
        val secs = whole % 60
        return if (hours > 0) {
            String.format(Locale.US, "%d:%02d:%02d", hours, minutes, secs)
        } else {
            String.format(Locale.US, "%02d:%02d", minutes, secs)
        }
    }

    /** Formats a human-readable duration such as `12m 34s` or `1h 05m`. */
    fun formatHumanDuration(seconds: Double): String {
        if (!seconds.isFinite() || seconds <= 0.0) return "0s"
        val whole = seconds.toInt()
        val hours = whole / 3600
        val minutes = (whole % 3600) / 60
        val secs = whole % 60
        return when {
            hours > 0 -> String.format(Locale.US, "%dh %02dm", hours, minutes)
            minutes > 0 -> String.format(Locale.US, "%dm %02ds", minutes, secs)
            else -> "${secs}s"
        }
    }

    /** Stitches all chronologically ordered chunks into a timestamped Markdown document. */
    fun stitchMarkdown(
        session: MeetingRecordingSession,
        includeFrontmatter: Boolean = false,
    ): String {
        val ordered = session.chunks.sortedBy { it.index }
        val nonEmptyChunks = ordered.filter { it.status != MeetingChunkStatus.EMPTY }
        val displayChunkCount = if (nonEmptyChunks.isEmpty()) ordered.size else nonEmptyChunks.size
        val totalDuration = session.totalDurationSeconds
        val recordedIso = Instant.ofEpochMilli(session.createdAtEpochMs).toString()

        val lines = ArrayList<String>()
        if (includeFrontmatter) {
            val escapedTitle = session.title
                .replace("\\", "\\\\")
                .replace("\"", "\\\"")
            lines.add("---")
            lines.add("title: \"$escapedTitle\"")
            lines.add("source: meeting-recorder")
            lines.add("recorded_at: $recordedIso")
            lines.add("duration_seconds: ${totalDuration.roundToInt()}")
            lines.add("chunks: $displayChunkCount")
            lines.add("status: raw")
            lines.add("---")
            lines.add("")
        }

        lines.add("# ${session.title}")
        lines.add("")
        val segWord = if (displayChunkCount == 1) "segment" else "segments"
        lines.add("_Recorded $recordedIso · Duration ${formatHumanDuration(totalDuration)} · $displayChunkCount $segWord" + "_")
        lines.add("")

        var nonEmptySegmentCount = 0
        for (chunk in ordered) {
            if (chunk.status == MeetingChunkStatus.EMPTY) continue
            val rawText = if (chunk.status == MeetingChunkStatus.UNRECOVERABLE) {
                chunk.unrecoverablePlaceholder
            } else {
                (chunk.transcriptText ?: "")
                    .replace("\r\n", "\n")
                    .replace('\r', '\n')
                    .trim()
            }
            if (rawText.isEmpty()) continue
            nonEmptySegmentCount += 1
            val startStamp = formatTimestamp(chunk.startOffsetSeconds)
            val endStamp = formatTimestamp(max(chunk.startOffsetSeconds, chunk.endOffsetSeconds))
            lines.add("### [$startStamp – $endStamp]")
            lines.add("")
            lines.add(rawText)
            lines.add("")
        }

        if (nonEmptySegmentCount == 0) {
            lines.add("_(No speech detected in this recording.)_")
            lines.add("")
        }

        return lines.joinToString("\n").trim() + "\n"
    }

    /**
     * Splits a stitched Markdown transcript into ordered parts that each fit strictly
     * within [maxUtf16Length] UTF-16 code units (matching JavaScript `string.length`
     * validated by `NoteCaptureRequest.text.max(128 * 1024)`).
     *
     * - Single-part transcripts return a 1-element list with `captureId == baseCaptureId`.
     * - Multi-part transcripts emit deterministic per-part `captureId`s
     *   (`"<baseCaptureId>-part-<i>-of-<n>"`), bounded titles (`<= 120` chars with
     *   `"(part i/n)"`), and `"(part i/n)"` headings without splitting inside surrogate pairs.
     */
    fun splitMarkdownForCapture(
        markdown: String,
        title: String,
        baseCaptureId: String,
        maxUtf16Length: Int = MeetingRecorderLimits.MAX_CAPTURE_PART_UTF16_LENGTH,
    ): List<MeetingCapturePart> {
        val safeCap = max(256, maxUtf16Length)
        val boundedTitle = formatPartTitle(base = title, partIndex = null, totalParts = 1)
        if (markdown.length <= safeCap) {
            return listOf(
                MeetingCapturePart(
                    partIndex = 1,
                    totalParts = 1,
                    captureId = baseCaptureId,
                    title = boundedTitle,
                    text = markdown,
                ),
            )
        }

        val expectedHeading = "# $title\n"
        val bodySource = if (markdown.startsWith(expectedHeading)) {
            markdown.removePrefix(expectedHeading).trim('\n', '\r')
        } else {
            markdown.trim('\n', '\r')
        }

        val worstCaseHeading = "# ${formatPartTitle(base = title, partIndex = 9999, totalParts = 9999)}\n\n"
        val headerReserve = min(safeCap / 2, worstCaseHeading.length + 2)
        val bodyBudget = max(64, safeCap - headerReserve)
        val bodyChunks = splitTextByUtf16Budget(bodySource, maxUtf16 = bodyBudget)
        val total = max(1, bodyChunks.size)

        return bodyChunks.mapIndexed { idx, chunkBody ->
            val partNumber = idx + 1
            val partTitle = formatPartTitle(base = title, partIndex = partNumber, totalParts = total)
            val heading = "# $partTitle\n\n"
            val remaining = max(16, safeCap - heading.length - 1)
            val fittedBody = truncateByUtf16Safe(chunkBody, maxUtf16 = remaining)
            val fullText = "$heading$fittedBody\n"
            val idSuffix = "-part-$partNumber-of-$total"
            val baseIdBudget = max(1, 128 - idSuffix.length)
            val trimmedBaseId = baseCaptureId.take(baseIdBudget)
            MeetingCapturePart(
                partIndex = partNumber,
                totalParts = total,
                captureId = "$trimmedBaseId$idSuffix",
                title = partTitle,
                text = fullText,
            )
        }
    }

    /** Builds a deterministic, path-safe Knowledge Studio `raw/` Markdown path for a recording. */
    fun buildKnowledgeRawNotePath(
        title: String,
        sessionId: String,
        rawFolder: String = "raw",
        epochMs: Long = System.currentTimeMillis(),
    ): String {
        val safeFolder = sanitizeRawFolder(rawFolder)
        val datePrefix = utcDateFormatter.format(Instant.ofEpochMilli(epochMs))
        val slug = slugify(title)
        val shortId = sessionId.lowercase(Locale.US).replace("-", "").take(8).ifEmpty { "00000000" }
        val fileName = "$datePrefix-meeting-$slug-$shortId.md"
        return if (safeFolder.isEmpty()) fileName else "$safeFolder/$fileName"
    }

    /**
     * Extracts a bounded continuity prompt (`<= 240` chars) from the tail of the previous
     * chunk's transcript to improve cross-boundary Whisper/STT accuracy.
     */
    fun buildContinuityPrompt(
        previousTranscript: String?,
        title: String,
    ): String? {
        val cleanPrev = (previousTranscript ?: "")
            .replace('\r', ' ')
            .replace('\n', ' ')
            .trim()
        val combined = if (cleanPrev.isNotEmpty()) {
            val tail = if (cleanPrev.length > MeetingRecorderLimits.MAX_CONTINUITY_PROMPT_CHARS) {
                var start = cleanPrev.length - MeetingRecorderLimits.MAX_CONTINUITY_PROMPT_CHARS
                if (start < cleanPrev.length && Character.isLowSurrogate(cleanPrev[start])) {
                    start += 1
                }
                cleanPrev.substring(start)
            } else {
                cleanPrev
            }
            tail.trim()
        } else {
            truncateByUtf16Safe(title.trim(), 120).trim()
        }
        if (combined.isEmpty()) return null
        return truncateByUtf16Safe(combined, MeetingRecorderLimits.MAX_CONTINUITY_PROMPT_CHARS)
    }

    /** Builds the optional user-selected follow-up prompt sent to the vault's Pocket Agent
     *  (never auto-approving edits). */
    fun buildFollowUpPrompt(
        session: MeetingRecordingSession,
        savedNotePath: String,
    ): String {
        val cleanInstruction = MeetingRecordingSession.sanitizeFollowUpPrompt(session.followUpPrompt)
        val instruction = cleanInstruction.ifEmpty { MeetingRecorderLimits.DEFAULT_FOLLOW_UP_PROMPT }
        return "A meeting transcript (\"${session.title}\") was saved to `$savedNotePath`.\n\n$instruction"
    }

    private fun formatPartTitle(base: String, partIndex: Int?, totalParts: Int): String {
        val maxUtf16 = MeetingRecorderLimits.MAX_CAPTURE_TITLE_CHARS
        if (partIndex == null || totalParts <= 1) {
            return truncateByUtf16Safe(base, maxUtf16)
        }
        val suffix = " (part $partIndex/$totalParts)"
        val baseLimit = max(1, maxUtf16 - suffix.length)
        val trimmedBase = truncateByUtf16Safe(base, baseLimit).trim()
        return "${trimmedBase.ifEmpty { "Meeting" }}$suffix"
    }

    private fun splitTextByUtf16Budget(text: String, maxUtf16: Int): List<String> {
        if (text.isEmpty()) return listOf("")
        val blocks = text.split("\n\n")
        val parts = ArrayList<String>()
        var current = ""

        fun flushCurrent() {
            val trimmed = current.trim()
            if (trimmed.isNotEmpty()) parts.add(trimmed)
            current = ""
        }

        for (rawBlock in blocks) {
            val block = rawBlock.trim('\n', '\r')
            if (block.isEmpty()) continue
            if (block.length <= maxUtf16) {
                val candidate = if (current.isEmpty()) block else "$current\n\n$block"
                if (candidate.length <= maxUtf16) {
                    current = candidate
                } else {
                    flushCurrent()
                    current = block
                }
            } else {
                flushCurrent()
                for (line in block.split('\n')) {
                    if (line.length <= maxUtf16) {
                        val candidate = if (current.isEmpty()) line else "$current\n$line"
                        if (candidate.length <= maxUtf16) {
                            current = candidate
                        } else {
                            flushCurrent()
                            current = line
                        }
                    } else {
                        flushCurrent()
                        parts.addAll(sliceOversizedLine(line, maxUtf16))
                    }
                }
                flushCurrent()
            }
        }
        flushCurrent()
        return if (parts.isEmpty()) listOf(truncateByUtf16Safe(text, maxUtf16)) else parts
    }

    private fun sliceOversizedLine(line: String, maxUtf16: Int): List<String> {
        val result = ArrayList<String>()
        var sliceStart = 0
        while (sliceStart < line.length) {
            var cursor = sliceStart
            var used = 0
            var lastWhitespace = -1

            while (cursor < line.length) {
                val cp = line.codePointAt(cursor)
                val step = Character.charCount(cp)
                if (used + step > maxUtf16) break
                if (Character.isWhitespace(cp)) {
                    lastWhitespace = cursor
                }
                used += step
                cursor += step
            }

            if (cursor == sliceStart) {
                // Defensive: advance by one code point.
                cursor += Character.charCount(line.codePointAt(sliceStart))
            } else if (cursor < line.length && lastWhitespace > sliceStart) {
                cursor = lastWhitespace
            }

            val segment = line.substring(sliceStart, cursor).trim()
            if (segment.isNotEmpty()) {
                result.add(segment)
            }
            sliceStart = cursor
            while (sliceStart < line.length && Character.isWhitespace(line.codePointAt(sliceStart))) {
                sliceStart += Character.charCount(line.codePointAt(sliceStart))
            }
        }
        return result
    }

    private fun truncateByUtf16Safe(text: String, maxUtf16: Int): String {
        if (text.length <= maxUtf16) return text
        if (maxUtf16 <= 0) return ""
        var end = 0
        while (end < text.length) {
            val step = Character.charCount(text.codePointAt(end))
            if (end + step > maxUtf16) break
            end += step
        }
        return text.substring(0, end)
    }

    private fun sanitizeRawFolder(raw: String): String {
        val replaced = raw.replace('\\', '/').trim('/', ' ', '\t', '\r', '\n')
        if (replaced.isEmpty()) return "raw"
        val segments = replaced.split('/')
        val valid = segments.isNotEmpty() && segments.all { seg ->
            seg.isNotEmpty() &&
                seg != "." &&
                seg != ".." &&
                !seg.equals(".obsidian", ignoreCase = true) &&
                !seg.equals(".git", ignoreCase = true) &&
                seg.none { Character.isISOControl(it.code) }
        }
        return if (valid) segments.joinToString("/") else "raw"
    }

    private fun slugify(raw: String): String {
        val lowered = raw.lowercase(Locale.US)
        val out = StringBuilder()
        var lastWasDash = false
        for (ch in lowered) {
            val isAlnum = (ch in '0'..'9') || (ch in 'a'..'z')
            if (isAlnum) {
                out.append(ch)
                lastWasDash = false
            } else if (!lastWasDash && out.isNotEmpty()) {
                out.append('-')
                lastWasDash = true
            }
            if (out.length >= 40) break
        }
        return out.toString().trim('-').ifEmpty { "recording" }
    }
}

// ---- Crash-Safe App-Private Staging Store ----

/**
 * Crash-safe staging store for long-form background Meeting & Lecture audio recordings (`PA-389`).
 *
 * Key guarantees:
 * - Lives strictly in app-private `noBackupFilesDir/meeting-recorder-staging/` (excluded from
 *   Android Auto Backup & device transfer), with optional Tink AEAD encryption on `manifest.json`
 *   and closed audio chunks via [cipher].
 * - Writes `manifest.json` atomically (`tmp` + `fsync` + `ATOMIC_MOVE`) BEFORE starting each
 *   segment and on every rollover, interruption pause/resume, upload step, and cleanup.
 * - Defers manifest reads cleanly without quarantining or sweeping orphans whenever protected
 *   device storage is unavailable or IO read fails (`isManifestReadDeferred == true`).
 * - Quarantines `manifest.corrupt-<epochMs>-<shortId>.json` strictly on JSON decode failure,
 *   never discarding healthy audio chunk directories while any quarantined manifest exists.
 * - Enforces bounded total duration (120 min) and disk budget (128 MiB).
 * - Deletes every local audio chunk immediately upon confirmed server Notes save or explicit discard.
 */
class MeetingRecorderStore(
    val stagingDirectory: File,
    val chunkDurationSeconds: Double = MeetingRecorderLimits.DEFAULT_CHUNK_DURATION_SECONDS,
    val maxTotalDurationSeconds: Double = MeetingRecorderLimits.MAX_TOTAL_DURATION_SECONDS,
    val maxTotalDiskBytes: Long = MeetingRecorderLimits.MAX_TOTAL_DISK_BYTES,
    val maxPendingRecordings: Int = MeetingRecorderLimits.MAX_PENDING_RECORDINGS,
    val cipher: MeetingStagingCipher = PlaintextMeetingStagingCipher,
    val protectedDataChecker: ProtectedDataAvailabilityChecker = StaticProtectedDataAvailabilityChecker(true),
    private val manifestBytesReader: ((File) -> ByteArray)? = null,
) {
    private val lock = ReentrantLock()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private var manifest: MeetingRecorderManifest = MeetingRecorderManifest()
    private var quarantinedFileName: String? = null
    private var manifestReadDeferred: Boolean = false

    val manifestFile: File
        get() = File(stagingDirectory, MeetingRecorderLimits.MANIFEST_FILE_NAME)

    val lastManifestQuarantineFileName: String?
        get() = lock.withLock { quarantinedFileName }

    val isManifestReadDeferred: Boolean
        get() = lock.withLock { manifestReadDeferred }

    init {
        require(chunkDurationSeconds >= 1.0) { "chunkDurationSeconds must be >= 1" }
        require(maxTotalDurationSeconds >= chunkDurationSeconds) { "maxTotalDurationSeconds must be >= chunkDurationSeconds" }
        require(maxTotalDiskBytes >= 1024L) { "maxTotalDiskBytes must be >= 1024" }
        require(maxPendingRecordings >= 1) { "maxPendingRecordings must be >= 1" }
        reloadAndRecoverFromCrash()
    }

    // ---- Queries ----

    fun allSessions(): List<MeetingRecordingSession> = lock.withLock { manifest.sessions }

    fun sessions(profileId: String): List<MeetingRecordingSession> = lock.withLock {
        manifest.sessions.filter { it.profileId == profileId }
    }

    fun session(id: String): MeetingRecordingSession? = lock.withLock {
        manifest.sessions.firstOrNull { it.id == id }
    }

    fun activeSession(): MeetingRecordingSession? = lock.withLock {
        manifest.sessions.firstOrNull { it.state.isActiveSession }
    }

    fun pendingUploadSessions(
        profileId: String,
        origin: Origin? = null,
    ): List<MeetingRecordingSession> = lock.withLock {
        val expectedOrigin = origin?.serialized?.lowercase(Locale.US)
        manifest.sessions.filter { s ->
            if (s.profileId != profileId || s.isDetachedFromServer) return@filter false
            if (s.state != MeetingRecordingState.PENDING_UPLOAD && s.state != MeetingRecordingState.FAILED) {
                return@filter false
            }
            if (expectedOrigin != null && s.originSerialized != null && s.originSerialized != expectedOrigin) {
                return@filter false
            }
            true
        }
    }

    fun detachedSessions(): List<MeetingRecordingSession> = lock.withLock {
        manifest.sessions.filter { it.isDetachedFromServer && !it.state.isActiveSession }
    }

    fun totalStagedDiskBytes(): Long = lock.withLock { computeTotalDiskBytesLocked() }

    fun quarantinedManifestFiles(): List<File> = lock.withLock { quarantinedManifestFilesLocked() }

    @Throws(MeetingRecorderError::class)
    fun chunkFile(sessionId: String, fileName: String): File = lock.withLock {
        chunkFileLocked(sessionId, fileName)
    }

    /**
     * Reads decrypted bytes of a staged chunk file for transcoding or export.
     * Classifies file-open/permission/keystore errors as retryable [MeetingRecorderError.FileAccessUnavailable].
     */
    @Throws(MeetingRecorderError::class)
    fun readDecryptedChunkBytes(sessionId: String, chunk: MeetingAudioChunk): ByteArray {
        val file = chunkFile(sessionId, chunk.fileName)
        val raw = try {
            file.readBytes()
        } catch (err: Exception) {
            throw MeetingRecorderError.FileAccessUnavailable(err.message.orEmpty())
        }
        if (raw.isEmpty()) throw MeetingRecorderError.EmptyAudioSegment
        return if (chunk.encrypted) {
            try {
                cipher.decrypt(raw, chunkAssociatedData(sessionId, chunk.id))
            } catch (err: Exception) {
                if (MeetingRecorderError.isRetryableFileAccessError(err)) {
                    throw MeetingRecorderError.FileAccessUnavailable(err.message.orEmpty())
                }
                throw MeetingRecorderError.CorruptAudioSegment(err.message.orEmpty())
            }
        } else {
            raw
        }
    }

    /**
     * Returns all existing on-disk audio chunks in chronological order for explicit user
     * audio export. Strictly refused while App Lock is active.
     */
    @Throws(MeetingRecorderError::class)
    fun exportableChunks(
        sessionId: String,
        isLocked: Boolean,
    ): List<Pair<MeetingAudioChunk, File>> {
        if (!AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = isLocked)) {
            throw MeetingRecorderError.AppLocked
        }
        return lock.withLock {
            val session = manifest.sessions.firstOrNull { it.id == sessionId }
                ?: throw MeetingRecorderError.SessionNotFound
            val out = ArrayList<Pair<MeetingAudioChunk, File>>()
            for (chunk in session.chunks.sortedBy { it.index }) {
                val file = chunkFileLocked(sessionId, chunk.fileName)
                if (file.exists() && file.isFile) {
                    out.add(chunk to file)
                }
            }
            out
        }
    }

    // ---- Crash Recovery ----

    /**
     * Reloads `manifest.json` from disk and recovers any in-flight `RECORDING`,
     * `PAUSED_*`, or `UPLOADING` sessions left behind by an OS kill or battery drop.
     *
     * - If protected data is unavailable or `manifest.json` cannot be read/decrypted,
     *   the manifest is NOT quarantined or modified, orphan sweep is skipped, and
     *   [isManifestReadDeferred] is set to `true`.
     * - Strictly when readable manifest bytes fail JSON decoding (`SerializationException`),
     *   quarantines `manifest.corrupt-<epochMs>-<shortId>.json` and skips orphan directory
     *   sweeps so healthy audio chunk directories are never discarded.
     */
    fun reloadAndRecoverFromCrash(nowEpochMs: Long = System.currentTimeMillis()): List<MeetingRecordingSession> =
        lock.withLock { reloadAndRecoverFromCrashLocked(nowEpochMs) }

    fun reloadIfManifestDeferred(nowEpochMs: Long = System.currentTimeMillis()): Boolean = lock.withLock {
        if (!manifestReadDeferred) return@withLock false
        reloadAndRecoverFromCrashLocked(nowEpochMs)
        !manifestReadDeferred
    }

    private fun reloadAndRecoverFromCrashLocked(nowEpochMs: Long): List<MeetingRecordingSession> {
        if (!protectedDataChecker.isProtectedDataAvailable() &&
            (manifestFile.exists() || stagingDirectory.exists())
        ) {
            manifestReadDeferred = true
            return manifest.sessions
        }

        if (!manifestFile.exists()) {
            manifestReadDeferred = false
            manifest = MeetingRecorderManifest(sessions = emptyList(), updatedAtEpochMs = nowEpochMs)
            return emptyList()
        }

        val rawBytes = try {
            manifestBytesReader?.invoke(manifestFile) ?: manifestFile.readBytes()
        } catch (_: Exception) {
            // Read failure (protected data unavailable / permission denied / transient IO):
            // NEVER quarantine or overwrite manifest.json, and NEVER run orphan sweep.
            manifestReadDeferred = true
            return manifest.sessions
        }

        val jsonBytes = if (cipher.isEncrypted) {
            try {
                cipher.decrypt(rawBytes, MANIFEST_AAD)
            } catch (_: Exception) {
                // Keystore/decryption error: defer cleanly without quarantining or discarding chunks.
                manifestReadDeferred = true
                return manifest.sessions
            }
        } else {
            rawBytes
        }

        val decoded = try {
            json.decodeFromString<MeetingRecorderManifest>(jsonBytes.toString(Charsets.UTF_8))
        } catch (_: SerializationException) {
            // Strictly on JSON decode failure: quarantine corrupt manifest and preserve all chunk folders.
            quarantinedFileName = quarantineCorruptManifestLocked(nowEpochMs)
            manifestReadDeferred = false
            manifest = MeetingRecorderManifest(sessions = emptyList(), updatedAtEpochMs = nowEpochMs)
            return emptyList()
        } catch (_: IllegalArgumentException) {
            quarantinedFileName = quarantineCorruptManifestLocked(nowEpochMs)
            manifestReadDeferred = false
            manifest = MeetingRecorderManifest(sessions = emptyList(), updatedAtEpochMs = nowEpochMs)
            return emptyList()
        }

        manifestReadDeferred = false

        val recoveredSessions = ArrayList<MeetingRecordingSession>()
        var mutated = false

        for (session in decoded.sessions) {
            val updatedChunks = ArrayList<MeetingAudioChunk>()
            for (chunk in session.chunks.sortedBy { it.index }) {
                val file = try {
                    chunkFileLocked(session.id, chunk.fileName)
                } catch (_: MeetingRecorderError) {
                    mutated = true
                    continue
                }
                val exists = file.exists() && file.isFile
                val diskBytes = if (exists) max(0L, file.length()) else 0L

                when (chunk.status) {
                    MeetingChunkStatus.RECORDING -> {
                        mutated = true
                        if (exists && diskBytes > 0L) {
                            val estDuration = if (chunk.durationSeconds > 0.0) {
                                chunk.durationSeconds
                            } else {
                                val est = diskBytes.toDouble() / max(1, MeetingRecorderLimits.BIT_RATE / 8).toDouble()
                                est.coerceIn(1.0, chunkDurationSeconds)
                            }
                            val (finalSize, isEnc) = encryptChunkInPlaceIfNeededLocked(
                                sessionId = session.id,
                                chunk = chunk,
                                file = file,
                                alreadyEncrypted = chunk.encrypted,
                            )
                            updatedChunks.add(
                                chunk.copy(
                                    byteCount = finalSize,
                                    durationSeconds = estDuration,
                                    status = MeetingChunkStatus.STAGED,
                                    recoveredFromCrash = true,
                                    encrypted = isEnc,
                                    closedAtEpochMs = nowEpochMs,
                                ),
                            )
                        } else if (exists) {
                            file.delete()
                        }
                    }

                    MeetingChunkStatus.TRANSCRIBED,
                    MeetingChunkStatus.UNRECOVERABLE,
                    MeetingChunkStatus.EMPTY,
                    -> {
                        updatedChunks.add(
                            if (exists) chunk.copy(byteCount = diskBytes) else chunk,
                        )
                    }

                    MeetingChunkStatus.STAGED,
                    MeetingChunkStatus.FAILED,
                    -> {
                        if (exists && diskBytes > 0L) {
                            updatedChunks.add(chunk.copy(byteCount = diskBytes))
                        } else {
                            mutated = true
                            if (exists) file.delete()
                        }
                    }
                }
            }

            when (session.state) {
                MeetingRecordingState.RECORDING,
                MeetingRecordingState.PAUSED_INTERRUPTION,
                MeetingRecordingState.PAUSED_FOCUS_LOSS,
                MeetingRecordingState.PAUSED_USER,
                -> {
                    mutated = true
                    if (updatedChunks.isEmpty()) {
                        removeSessionDirectoryLocked(session.id)
                    } else {
                        recoveredSessions.add(
                            session.copy(
                                chunks = updatedChunks,
                                state = MeetingRecordingState.PENDING_UPLOAD,
                                endedAtEpochMs = session.endedAtEpochMs ?: nowEpochMs,
                                updatedAtEpochMs = nowEpochMs,
                            ),
                        )
                    }
                }

                MeetingRecordingState.UPLOADING -> {
                    mutated = true
                    if (updatedChunks.isEmpty()) {
                        removeSessionDirectoryLocked(session.id)
                    } else {
                        recoveredSessions.add(
                            session.copy(
                                chunks = updatedChunks,
                                state = MeetingRecordingState.PENDING_UPLOAD,
                                updatedAtEpochMs = nowEpochMs,
                            ),
                        )
                    }
                }

                MeetingRecordingState.COMPLETED -> {
                    mutated = true
                    removeSessionDirectoryLocked(session.id)
                }

                MeetingRecordingState.PENDING_UPLOAD,
                MeetingRecordingState.FAILED,
                -> {
                    if (updatedChunks.isEmpty()) {
                        mutated = true
                        removeSessionDirectoryLocked(session.id)
                    } else {
                        recoveredSessions.add(session.copy(chunks = updatedChunks))
                    }
                }
            }
        }

        // Sweep orphaned session directories ONLY when no quarantined corrupt manifests exist.
        if (quarantinedManifestFilesLocked().isEmpty()) {
            val validDirNames = recoveredSessions.mapTo(HashSet()) { it.id.lowercase(Locale.US) }
            stagingDirectory.listFiles()?.forEach { entry ->
                val name = entry.name
                if (name == MeetingRecorderLimits.MANIFEST_FILE_NAME ||
                    name.startsWith(MeetingRecorderLimits.CORRUPT_MANIFEST_PREFIX) ||
                    name.startsWith(".")
                ) {
                    return@forEach
                }
                if (entry.isDirectory && name.lowercase(Locale.US) !in validDirNames) {
                    entry.deleteRecursively()
                }
            }
        }

        manifest = MeetingRecorderManifest(sessions = recoveredSessions, updatedAtEpochMs = nowEpochMs)
        if (mutated) {
            try {
                persistManifestLocked(nowEpochMs)
            } catch (_: Exception) {
            }
        }
        return recoveredSessions
    }

    // ---- Recording Lifecycle ----

    data class BegunSession(
        val session: MeetingRecordingSession,
        val chunk: MeetingAudioChunk,
        val file: File,
    )

    @Throws(MeetingRecorderError::class)
    fun beginSession(
        profileId: String,
        hostId: String? = null,
        vaultId: String? = null,
        vaultName: String? = null,
        title: String = "",
        destination: MeetingNotesDestination = MeetingNotesDestination.INBOX_NOTE,
        triggerFollowUpAgent: Boolean = false,
        followUpWorkspaceId: String? = null,
        followUpPrompt: String = MeetingRecorderLimits.DEFAULT_FOLLOW_UP_PROMPT,
        originSerialized: String? = null,
        serverLabel: String? = null,
        isLocked: Boolean,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): BegunSession {
        if (!AppLockPolicy.allowsMeetingRecordingStart(isLocked = isLocked)) {
            throw MeetingRecorderError.AppLocked
        }
        return lock.withLock {
            if (manifestReadDeferred) {
                reloadAndRecoverFromCrashLocked(nowEpochMs)
                if (manifestReadDeferred) {
                    throw MeetingRecorderError.ProtectedDataUnavailable
                }
            }
            if (manifest.sessions.any { it.state.isActiveSession }) {
                throw MeetingRecorderError.AlreadyRecording
            }
            if (manifest.sessions.size >= maxPendingRecordings) {
                throw MeetingRecorderError.MaxPendingRecordingsReached(maxPendingRecordings)
            }
            if (computeTotalDiskBytesLocked() >= maxTotalDiskBytes) {
                throw MeetingRecorderError.DiskBudgetExceeded(max(1, (maxTotalDiskBytes / (1024L * 1024L)).toInt()))
            }

            ensureStagingDirectoryLocked()
            val sessionId = UUID.randomUUID().toString()
            val sessionDir = sessionDirectoryLocked(sessionId)
            if (!sessionDir.exists() && !sessionDir.mkdirs()) {
                throw MeetingRecorderError.IoFailed("Could not create recording staging directory.")
            }

            val chunk = makeChunk(sessionId = sessionId, index = 0, startOffsetSeconds = 0.0, nowEpochMs = nowEpochMs)
            val chunkFile = chunkFileLocked(sessionId, chunk.fileName)
            val cleanPrompt = MeetingRecordingSession.sanitizeFollowUpPrompt(followUpPrompt)
                .ifEmpty { MeetingRecorderLimits.DEFAULT_FOLLOW_UP_PROMPT }

            val session = MeetingRecordingSession(
                id = sessionId,
                profileId = profileId,
                hostId = MeetingRecordingSession.cleanOptionalId(hostId),
                vaultId = MeetingRecordingSession.cleanOptionalId(vaultId),
                vaultName = MeetingRecordingSession.cleanOptionalLabel(vaultName),
                title = MeetingRecordingSession.sanitizeTitle(title, fallbackEpochMs = nowEpochMs),
                destination = destination,
                triggerFollowUpAgent = triggerFollowUpAgent,
                followUpWorkspaceId = MeetingRecordingSession.cleanOptionalId(followUpWorkspaceId),
                followUpPrompt = cleanPrompt,
                captureId = "meeting-${sessionId.lowercase(Locale.US)}",
                state = MeetingRecordingState.RECORDING,
                chunks = listOf(chunk),
                createdAtEpochMs = nowEpochMs,
                updatedAtEpochMs = nowEpochMs,
                originSerialized = originSerialized?.trim()?.lowercase(Locale.US)?.ifEmpty { null },
                serverLabel = MeetingRecordingSession.cleanOptionalLabel(serverLabel),
            )

            manifest = manifest.copy(sessions = listOf(session) + manifest.sessions)
            persistManifestLocked(nowEpochMs)
            BegunSession(session = session, chunk = chunk, file = chunkFile)
        }
    }

    /**
     * Remaining seconds allowed before [maxTotalDurationSeconds] is reached.
     */
    fun remainingDurationSeconds(completedDurationSeconds: Double): Double =
        max(0.0, maxTotalDurationSeconds - max(0.0, completedDurationSeconds))

    /**
     * Returns `true` when the active chunk should roll over (reached [chunkDurationSeconds])
     * OR immediately stop at the session cap (`completedDurationBeforeChunkSeconds + elapsedChunkSeconds >= maxTotalDurationSeconds`),
     * preventing pauses from pushing a session past the 120-minute cap.
     */
    fun shouldRolloverOrCapChunk(
        completedDurationBeforeChunkSeconds: Double,
        elapsedChunkSeconds: Double,
    ): Boolean {
        val safeElapsed = max(0.0, elapsedChunkSeconds)
        if (safeElapsed >= chunkDurationSeconds) return true
        return max(0.0, completedDurationBeforeChunkSeconds) + safeElapsed >= maxTotalDurationSeconds
    }

    /**
     * Closes the active chunk (encrypting it at rest when [cipher] is active) and atomically
     * allocates the next sequential chunk, or transitions cleanly to `PENDING_UPLOAD` when
     * `maxTotalDurationSeconds` (120 min) or `maxTotalDiskBytes` (128 MiB) is reached.
     *
     * Safe to invoke while screen/App Lock is active for an already-running ForegroundService recording.
     */
    @Throws(MeetingRecorderError::class)
    fun rolloverActiveChunk(
        sessionId: String,
        chunkId: String,
        durationSeconds: Double,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingRolloverOutcome = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        var session = manifest.sessions[sIdx]
        if (session.state != MeetingRecordingState.RECORDING) {
            throw MeetingRecorderError.InvalidState("Cannot roll over chunk while session is ${session.state}.")
        }

        session = finalizeChunkLocked(session, chunkId, durationSeconds, nowEpochMs)

        if (session.totalDurationSeconds >= maxTotalDurationSeconds) {
            val capped = session.copy(
                hitDurationCap = true,
                state = MeetingRecordingState.PENDING_UPLOAD,
                endedAtEpochMs = nowEpochMs,
                updatedAtEpochMs = nowEpochMs,
            )
            replaceSessionLocked(sIdx, capped, nowEpochMs)
            return@withLock MeetingRolloverOutcome.StoppedAtDurationCap(capped)
        }

        replaceSessionInMemoryLocked(sIdx, session)
        if (computeTotalDiskBytesLocked() >= maxTotalDiskBytes) {
            val capped = session.copy(
                hitDiskCap = true,
                state = MeetingRecordingState.PENDING_UPLOAD,
                endedAtEpochMs = nowEpochMs,
                updatedAtEpochMs = nowEpochMs,
            )
            replaceSessionLocked(sIdx, capped, nowEpochMs)
            return@withLock MeetingRolloverOutcome.StoppedAtDiskCap(capped)
        }

        val nextIndex = (session.chunks.maxOfOrNull { it.index } ?: -1) + 1
        val nextChunk = makeChunk(
            sessionId = session.id,
            index = nextIndex,
            startOffsetSeconds = session.totalDurationSeconds,
            nowEpochMs = nowEpochMs,
        )
        val nextFile = chunkFileLocked(session.id, nextChunk.fileName)
        val updated = session.copy(
            chunks = session.chunks + nextChunk,
            updatedAtEpochMs = nowEpochMs,
        )
        replaceSessionLocked(sIdx, updated, nowEpochMs)
        MeetingRolloverOutcome.Continued(nextChunk = nextChunk, nextFile = nextFile)
    }

    // ---- Interruption & Pause/Resume State Transitions ----

    @Throws(MeetingRecorderError::class)
    fun handleInterruptionBegan(
        sessionId: String,
        activeChunkId: String?,
        elapsedChunkSeconds: Double,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingRecordingSession = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        var session = manifest.sessions[sIdx]
        if (session.state != MeetingRecordingState.RECORDING) return@withLock session

        if (activeChunkId != null) {
            session = finalizeChunkLocked(session, activeChunkId, elapsedChunkSeconds, nowEpochMs)
        }
        val paused = session.copy(
            state = MeetingRecordingState.PAUSED_INTERRUPTION,
            interruptionCount = session.interruptionCount + 1,
            updatedAtEpochMs = nowEpochMs,
        )
        replaceSessionLocked(sIdx, paused, nowEpochMs)
        paused
    }

    /**
     * Handles permanent AudioFocus loss (`AudioManager.AUDIOFOCUS_LOSS`), where Android does
     * not deliver a subsequent `AUDIOFOCUS_GAIN`. Finalizes any active chunk and enters
     * [MeetingRecordingState.PAUSED_FOCUS_LOSS] so the user is alerted to tap Resume manually
     * with no auto-resume expectation.
     */
    @Throws(MeetingRecorderError::class)
    fun handlePermanentFocusLoss(
        sessionId: String,
        activeChunkId: String?,
        elapsedChunkSeconds: Double,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingRecordingSession = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        var session = manifest.sessions[sIdx]
        if (session.state != MeetingRecordingState.RECORDING &&
            session.state != MeetingRecordingState.PAUSED_INTERRUPTION
        ) {
            return@withLock session
        }

        val wasRecording = session.state == MeetingRecordingState.RECORDING
        if (wasRecording && activeChunkId != null) {
            session = finalizeChunkLocked(session, activeChunkId, elapsedChunkSeconds, nowEpochMs)
        }
        val paused = session.copy(
            state = MeetingRecordingState.PAUSED_FOCUS_LOSS,
            interruptionCount = if (wasRecording) session.interruptionCount + 1 else session.interruptionCount,
            updatedAtEpochMs = nowEpochMs,
        )
        replaceSessionLocked(sIdx, paused, nowEpochMs)
        paused
    }

    @Throws(MeetingRecorderError::class)
    fun handleInterruptionEnded(
        sessionId: String,
        shouldResume: Boolean,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingInterruptionEndOutcome = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        val session = manifest.sessions[sIdx]
        if (session.state != MeetingRecordingState.PAUSED_INTERRUPTION) {
            return@withLock MeetingInterruptionEndOutcome.StayedPaused(session)
        }
        if (!shouldResume) {
            val touched = session.copy(updatedAtEpochMs = nowEpochMs)
            replaceSessionLocked(sIdx, touched, nowEpochMs)
            return@withLock MeetingInterruptionEndOutcome.StayedPaused(touched)
        }
        if (session.totalDurationSeconds >= maxTotalDurationSeconds) {
            val capped = session.copy(
                hitDurationCap = true,
                state = MeetingRecordingState.PENDING_UPLOAD,
                endedAtEpochMs = nowEpochMs,
                updatedAtEpochMs = nowEpochMs,
            )
            replaceSessionLocked(sIdx, capped, nowEpochMs)
            return@withLock MeetingInterruptionEndOutcome.StoppedAtCap(capped)
        }
        if (computeTotalDiskBytesLocked() >= maxTotalDiskBytes) {
            val capped = session.copy(
                hitDiskCap = true,
                state = MeetingRecordingState.PENDING_UPLOAD,
                endedAtEpochMs = nowEpochMs,
                updatedAtEpochMs = nowEpochMs,
            )
            replaceSessionLocked(sIdx, capped, nowEpochMs)
            return@withLock MeetingInterruptionEndOutcome.StoppedAtCap(capped)
        }

        val nextIndex = (session.chunks.maxOfOrNull { it.index } ?: -1) + 1
        val nextChunk = makeChunk(
            sessionId = session.id,
            index = nextIndex,
            startOffsetSeconds = session.totalDurationSeconds,
            nowEpochMs = nowEpochMs,
        )
        val nextFile = chunkFileLocked(session.id, nextChunk.fileName)
        val resumed = session.copy(
            chunks = session.chunks + nextChunk,
            state = MeetingRecordingState.RECORDING,
            updatedAtEpochMs = nowEpochMs,
        )
        replaceSessionLocked(sIdx, resumed, nowEpochMs)
        MeetingInterruptionEndOutcome.Resumed(nextChunk = nextChunk, nextFile = nextFile)
    }

    @Throws(MeetingRecorderError::class)
    fun pauseByUser(
        sessionId: String,
        activeChunkId: String?,
        elapsedChunkSeconds: Double,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingRecordingSession = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        var session = manifest.sessions[sIdx]
        if (session.state != MeetingRecordingState.RECORDING) return@withLock session

        if (activeChunkId != null) {
            session = finalizeChunkLocked(session, activeChunkId, elapsedChunkSeconds, nowEpochMs)
        }
        val paused = session.copy(
            state = MeetingRecordingState.PAUSED_USER,
            updatedAtEpochMs = nowEpochMs,
        )
        replaceSessionLocked(sIdx, paused, nowEpochMs)
        paused
    }

    @Throws(MeetingRecorderError::class)
    fun discardFailedStartChunk(
        sessionId: String,
        chunkId: String,
        fallbackState: MeetingRecordingState = MeetingRecordingState.PAUSED_USER,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingRecordingSession = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        val session = manifest.sessions[sIdx]
        val targetChunk = session.chunks.firstOrNull { it.id == chunkId }
        if (targetChunk != null) {
            try {
                val file = chunkFileLocked(session.id, targetChunk.fileName)
                if (file.exists()) file.delete()
            } catch (_: Exception) {
            }
        }
        val updated = session.copy(
            chunks = session.chunks.filterNot { it.id == chunkId },
            state = fallbackState,
            updatedAtEpochMs = nowEpochMs,
        )
        replaceSessionLocked(sIdx, updated, nowEpochMs)
        updated
    }

    @Throws(MeetingRecorderError::class)
    fun resumeByUser(
        sessionId: String,
        isLocked: Boolean,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): BegunSession {
        if (!AppLockPolicy.allowsMeetingRecordingStart(isLocked = isLocked)) {
            throw MeetingRecorderError.AppLocked
        }
        return lock.withLock {
            val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
            if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
            val session = manifest.sessions[sIdx]
            if (session.state != MeetingRecordingState.PAUSED_USER &&
                session.state != MeetingRecordingState.PAUSED_INTERRUPTION &&
                session.state != MeetingRecordingState.PAUSED_FOCUS_LOSS
            ) {
                throw MeetingRecorderError.InvalidState("Recording is not paused.")
            }
            if (session.totalDurationSeconds >= maxTotalDurationSeconds) {
                throw MeetingRecorderError.DurationCapReached((maxTotalDurationSeconds / 60.0).toInt())
            }
            if (computeTotalDiskBytesLocked() >= maxTotalDiskBytes) {
                throw MeetingRecorderError.DiskBudgetExceeded(max(1, (maxTotalDiskBytes / (1024L * 1024L)).toInt()))
            }

            val nextIndex = (session.chunks.maxOfOrNull { it.index } ?: -1) + 1
            val nextChunk = makeChunk(
                sessionId = session.id,
                index = nextIndex,
                startOffsetSeconds = session.totalDurationSeconds,
                nowEpochMs = nowEpochMs,
            )
            val nextFile = chunkFileLocked(session.id, nextChunk.fileName)
            val updated = session.copy(
                chunks = session.chunks + nextChunk,
                state = MeetingRecordingState.RECORDING,
                updatedAtEpochMs = nowEpochMs,
            )
            replaceSessionLocked(sIdx, updated, nowEpochMs)
            BegunSession(session = updated, chunk = nextChunk, file = nextFile)
        }
    }

    @Throws(MeetingRecorderError::class)
    fun stopSession(
        sessionId: String,
        activeChunkId: String?,
        elapsedChunkSeconds: Double,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingRecordingSession? = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        var session = manifest.sessions[sIdx]
        if (activeChunkId != null) {
            session = finalizeChunkLocked(session, activeChunkId, elapsedChunkSeconds, nowEpochMs)
        }
        val keptChunks = session.chunks.filterNot { it.status == MeetingChunkStatus.RECORDING }
        if (keptChunks.isEmpty()) {
            val remaining = manifest.sessions.toMutableList().apply { removeAt(sIdx) }
            manifest = manifest.copy(sessions = remaining)
            removeSessionDirectoryLocked(session.id)
            persistManifestLocked(nowEpochMs)
            return@withLock null
        }
        val finalized = session.copy(
            chunks = keptChunks,
            state = MeetingRecordingState.PENDING_UPLOAD,
            endedAtEpochMs = nowEpochMs,
            updatedAtEpochMs = nowEpochMs,
            lastError = null,
        )
        replaceSessionLocked(sIdx, finalized, nowEpochMs)
        finalized
    }

    // ---- Upload Progress & Guaranteed Local Audio Cleanup ----

    @Throws(MeetingRecorderError::class)
    fun markUploading(
        sessionId: String,
        expectedProfileId: String? = null,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingRecordingSession = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        val session = manifest.sessions[sIdx]
        if (expectedProfileId != null && session.profileId != expectedProfileId) {
            throw MeetingRecorderError.ServerProfileMismatch
        }
        if (session.state != MeetingRecordingState.PENDING_UPLOAD &&
            session.state != MeetingRecordingState.FAILED
        ) {
            throw MeetingRecorderError.InvalidState("Recording is currently ${session.state}.")
        }
        val updated = session.copy(
            state = MeetingRecordingState.UPLOADING,
            lastError = null,
            updatedAtEpochMs = nowEpochMs,
        )
        replaceSessionLocked(sIdx, updated, nowEpochMs)
        updated
    }

    fun markPausedForLock(sessionId: String, nowEpochMs: Long = System.currentTimeMillis()) = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) return@withLock
        val session = manifest.sessions[sIdx]
        if (session.state == MeetingRecordingState.UPLOADING) {
            val updated = session.copy(
                state = MeetingRecordingState.PENDING_UPLOAD,
                lastError = null,
                updatedAtEpochMs = nowEpochMs,
            )
            try {
                replaceSessionLocked(sIdx, updated, nowEpochMs)
            } catch (_: Exception) {
            }
        }
    }

    @Throws(MeetingRecorderError::class)
    fun recordChunkTranscribed(
        sessionId: String,
        chunkId: String,
        transcriptText: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingRecordingSession = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        val session = manifest.sessions[sIdx]
        val cIdx = session.chunks.indexOfFirst { it.id == chunkId }
        if (cIdx < 0) throw MeetingRecorderError.ChunkNotFound
        val nextChunks = session.chunks.toMutableList()
        nextChunks[cIdx] = nextChunks[cIdx].copy(
            status = MeetingChunkStatus.TRANSCRIBED,
            transcriptText = transcriptText,
            lastError = null,
        )
        val updated = session.copy(chunks = nextChunks, updatedAtEpochMs = nowEpochMs)
        replaceSessionLocked(sIdx, updated, nowEpochMs)
        updated
    }

    @Throws(MeetingRecorderError::class)
    fun recordChunkUnrecoverable(
        sessionId: String,
        chunkId: String,
        error: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingRecordingSession = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        val session = manifest.sessions[sIdx]
        val cIdx = session.chunks.indexOfFirst { it.id == chunkId }
        if (cIdx < 0) throw MeetingRecorderError.ChunkNotFound
        val chunk = session.chunks[cIdx]
        val nextChunks = session.chunks.toMutableList()
        nextChunks[cIdx] = chunk.copy(
            status = MeetingChunkStatus.UNRECOVERABLE,
            transcriptText = chunk.unrecoverablePlaceholder,
            lastError = error,
        )
        val updated = session.copy(chunks = nextChunks, updatedAtEpochMs = nowEpochMs)
        replaceSessionLocked(sIdx, updated, nowEpochMs)
        updated
    }

    @Throws(MeetingRecorderError::class)
    fun recordChunkEmpty(
        sessionId: String,
        chunkId: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): MeetingRecordingSession = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) throw MeetingRecorderError.SessionNotFound
        val session = manifest.sessions[sIdx]
        val cIdx = session.chunks.indexOfFirst { it.id == chunkId }
        if (cIdx < 0) throw MeetingRecorderError.ChunkNotFound
        val nextChunks = session.chunks.toMutableList()
        nextChunks[cIdx] = nextChunks[cIdx].copy(
            status = MeetingChunkStatus.EMPTY,
            transcriptText = null,
            lastError = null,
        )
        val updated = session.copy(chunks = nextChunks, updatedAtEpochMs = nowEpochMs)
        replaceSessionLocked(sIdx, updated, nowEpochMs)
        updated
    }

    fun recordCapturePartSaved(
        sessionId: String,
        completedPartCount: Int,
        nowEpochMs: Long = System.currentTimeMillis(),
    ) = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) return@withLock
        val session = manifest.sessions[sIdx]
        val updated = session.copy(
            savedCapturePartCount = max(session.savedCapturePartCount, completedPartCount),
            updatedAtEpochMs = nowEpochMs,
        )
        try {
            replaceSessionLocked(sIdx, updated, nowEpochMs)
        } catch (_: Exception) {
        }
    }

    fun recordChunkFailed(
        sessionId: String,
        chunkId: String,
        error: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ) = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) return@withLock
        val session = manifest.sessions[sIdx]
        val nextChunks = session.chunks.map { chunk ->
            if (chunk.id == chunkId) {
                chunk.copy(status = MeetingChunkStatus.FAILED, lastError = error)
            } else {
                chunk
            }
        }
        val updated = session.copy(
            chunks = nextChunks,
            state = MeetingRecordingState.FAILED,
            lastError = error,
            updatedAtEpochMs = nowEpochMs,
        )
        try {
            replaceSessionLocked(sIdx, updated, nowEpochMs)
        } catch (_: Exception) {
        }
    }

    fun recordPlannedRawNotePath(
        sessionId: String,
        path: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ) = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) return@withLock
        val updated = manifest.sessions[sIdx].copy(
            plannedRawNotePath = path,
            updatedAtEpochMs = nowEpochMs,
        )
        try {
            replaceSessionLocked(sIdx, updated, nowEpochMs)
        } catch (_: Exception) {
        }
    }

    /**
     * Records the server-confirmed Notes path and IMMEDIATELY deletes every local audio
     * chunk file for this session so no audio persists after confirmed upload.
     */
    fun recordNotesSavedAndDeleteLocalAudio(
        sessionId: String,
        savedNotePath: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): Int = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) return@withLock 0
        val session = manifest.sessions[sIdx]
        var deletedFiles = 0
        for (chunk in session.chunks) {
            try {
                val file = chunkFileLocked(sessionId, chunk.fileName)
                if (file.exists() && file.delete()) {
                    deletedFiles += 1
                }
            } catch (_: Exception) {
            }
        }
        val clearedChunks = session.chunks.map { it.copy(byteCount = 0L) }
        val updated = session.copy(
            chunks = clearedChunks,
            savedNotePath = savedNotePath,
            updatedAtEpochMs = nowEpochMs,
        )
        try {
            replaceSessionLocked(sIdx, updated, nowEpochMs)
        } catch (_: Exception) {
        }
        deletedFiles
    }

    fun recordFollowUpChatId(
        sessionId: String,
        chatId: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ) = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) return@withLock
        val updated = manifest.sessions[sIdx].copy(
            followUpChatId = chatId,
            updatedAtEpochMs = nowEpochMs,
        )
        try {
            replaceSessionLocked(sIdx, updated, nowEpochMs)
        } catch (_: Exception) {
        }
    }

    fun markUploadFailed(
        sessionId: String,
        error: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ) = lock.withLock {
        val sIdx = manifest.sessions.indexOfFirst { it.id == sessionId }
        if (sIdx < 0) return@withLock
        val updated = manifest.sessions[sIdx].copy(
            state = MeetingRecordingState.FAILED,
            lastError = error,
            updatedAtEpochMs = nowEpochMs,
        )
        try {
            replaceSessionLocked(sIdx, updated, nowEpochMs)
        } catch (_: Exception) {
        }
    }

    fun completeAndCleanupSession(
        sessionId: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ) = lock.withLock {
        manifest = manifest.copy(sessions = manifest.sessions.filterNot { it.id == sessionId })
        removeSessionDirectoryLocked(sessionId)
        try {
            persistManifestLocked(nowEpochMs)
        } catch (_: Exception) {
        }
    }

    fun discardSession(
        id: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): Boolean = lock.withLock {
        val existed = manifest.sessions.any { it.id == id }
        manifest = manifest.copy(sessions = manifest.sessions.filterNot { it.id == id })
        removeSessionDirectoryLocked(id)
        try {
            persistManifestLocked(nowEpochMs)
        } catch (_: Exception) {
        }
        existed
    }

    /**
     * Detaches all non-completed recordings bound to [profileId] when that server is removed
     * or its URL origin changes. NEVER stops an active recording and NEVER silently deletes audio.
     */
    fun detachSessionsFromServer(
        profileId: String,
        previousProfileName: String,
        previousOrigin: Origin?,
        reason: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): Int = lock.withLock {
        var detachedCount = 0
        val next = manifest.sessions.map { s ->
            if (s.profileId == profileId &&
                s.state != MeetingRecordingState.COMPLETED &&
                !s.isDetachedFromServer
            ) {
                detachedCount += 1
                s.copy(
                    originSerialized = s.originSerialized ?: previousOrigin?.serialized?.lowercase(Locale.US),
                    serverLabel = s.serverLabel ?: previousProfileName,
                    detachedFromServerReason = reason,
                    lastError = reason,
                    updatedAtEpochMs = nowEpochMs,
                )
            } else {
                s
            }
        }
        if (detachedCount > 0) {
            manifest = manifest.copy(sessions = next)
            try {
                persistManifestLocked(nowEpochMs)
            } catch (_: Exception) {
            }
        }
        detachedCount
    }

    // ---- Private Helpers ----

    private fun makeChunk(
        sessionId: String,
        index: Int,
        startOffsetSeconds: Double,
        nowEpochMs: Long,
    ): MeetingAudioChunk {
        val padded = String.format(Locale.US, "%04d", max(0, index))
        val fileName = "chunk-$padded.${MeetingRecorderLimits.FILE_EXTENSION}"
        val key = "meeting-${sessionId.lowercase(Locale.US)}-chunk-$index"
        return MeetingAudioChunk(
            index = max(0, index),
            fileName = fileName,
            idempotencyKey = key,
            startOffsetSeconds = max(0.0, startOffsetSeconds),
            durationSeconds = 0.0,
            byteCount = 0L,
            status = MeetingChunkStatus.RECORDING,
            encrypted = false,
            createdAtEpochMs = nowEpochMs,
        )
    }

    private fun finalizeChunkLocked(
        session: MeetingRecordingSession,
        chunkId: String,
        durationSeconds: Double,
        nowEpochMs: Long,
    ): MeetingRecordingSession {
        val cIdx = session.chunks.indexOfFirst { it.id == chunkId }
        if (cIdx < 0) return session
        val chunk = session.chunks[cIdx]
        val file = chunkFileLocked(session.id, chunk.fileName)
        val exists = file.exists() && file.isFile
        val size = if (exists) max(0L, file.length()) else 0L

        if (!exists || size <= 0L) {
            if (exists) file.delete()
            return session.copy(chunks = session.chunks.filterNot { it.id == chunkId })
        }

        val (finalSize, isEnc) = encryptChunkInPlaceIfNeededLocked(
            sessionId = session.id,
            chunk = chunk,
            file = file,
            alreadyEncrypted = chunk.encrypted,
        )
        val nextChunks = session.chunks.toMutableList()
        nextChunks[cIdx] = chunk.copy(
            byteCount = finalSize,
            durationSeconds = max(0.1, durationSeconds),
            status = MeetingChunkStatus.STAGED,
            encrypted = isEnc,
            closedAtEpochMs = nowEpochMs,
        )
        return session.copy(chunks = nextChunks)
    }

    private fun encryptChunkInPlaceIfNeededLocked(
        sessionId: String,
        chunk: MeetingAudioChunk,
        file: File,
        alreadyEncrypted: Boolean,
    ): Pair<Long, Boolean> {
        if (!cipher.isEncrypted || alreadyEncrypted) {
            return max(0L, file.length()) to alreadyEncrypted
        }
        return try {
            val plaintext = file.readBytes()
            val ciphertext = cipher.encrypt(plaintext, chunkAssociatedData(sessionId, chunk.id))
            atomicWriteBytes(file, ciphertext)
            ciphertext.size.toLong() to true
        } catch (_: Exception) {
            // Preserve audio intact if encryption cannot run right now (e.g. device locked).
            max(0L, file.length()) to false
        }
    }

    private fun replaceSessionInMemoryLocked(index: Int, updated: MeetingRecordingSession) {
        val list = manifest.sessions.toMutableList()
        list[index] = updated
        manifest = manifest.copy(sessions = list)
    }

    private fun replaceSessionLocked(index: Int, updated: MeetingRecordingSession, nowEpochMs: Long) {
        replaceSessionInMemoryLocked(index, updated)
        persistManifestLocked(nowEpochMs)
    }

    private fun ensureStagingDirectoryLocked() {
        if (!stagingDirectory.exists() && !stagingDirectory.mkdirs()) {
            throw MeetingRecorderError.IoFailed("Could not create meeting staging directory.")
        }
    }

    private fun sessionDirectoryLocked(sessionId: String): File {
        val safeId = sessionId.trim().lowercase(Locale.US)
        if (safeId.isEmpty() || safeId.contains('/') || safeId.contains('\\') || safeId.contains("..")) {
            throw MeetingRecorderError.UnsafePath
        }
        val dir = File(stagingDirectory, safeId)
        if (!isContainedLocked(dir, stagingDirectory)) {
            throw MeetingRecorderError.UnsafePath
        }
        return dir
    }

    private fun chunkFileLocked(sessionId: String, fileName: String): File {
        val safeName = FilenameSanitizer.sanitize(fileName, fallback = "")
        if (safeName.isEmpty() ||
            safeName.contains('/') ||
            safeName.contains('\\') ||
            safeName == "." ||
            safeName == ".."
        ) {
            throw MeetingRecorderError.UnsafePath
        }
        val sessionDir = sessionDirectoryLocked(sessionId)
        val candidate = File(sessionDir, safeName)
        if (!isContainedLocked(candidate, sessionDir)) {
            throw MeetingRecorderError.UnsafePath
        }
        return candidate
    }

    private fun isContainedLocked(candidate: File, parent: File): Boolean {
        val name = candidate.name
        if (name.isEmpty() || name == "." || name == ".." || name.contains('/') || name.contains('\\')) {
            return false
        }
        return try {
            val resolvedParent = parent.canonicalFile.path
            val resolvedCandidate = candidate.canonicalFile.path
            val prefix = if (resolvedParent.endsWith(File.separator)) resolvedParent else "$resolvedParent${File.separator}"
            resolvedCandidate.startsWith(prefix)
        } catch (_: Exception) {
            false
        }
    }

    private fun removeSessionDirectoryLocked(sessionId: String) {
        try {
            sessionDirectoryLocked(sessionId).deleteRecursively()
        } catch (_: Exception) {
        }
    }

    private fun computeTotalDiskBytesLocked(): Long {
        var total = 0L
        for (session in manifest.sessions) {
            for (chunk in session.chunks) {
                val file = try {
                    chunkFileLocked(session.id, chunk.fileName)
                } catch (_: Exception) {
                    null
                }
                total += if (file != null && file.exists() && file.isFile) {
                    max(0L, file.length())
                } else {
                    max(0L, chunk.byteCount)
                }
            }
        }
        return total
    }

    private fun persistManifestLocked(nowEpochMs: Long) {
        if (manifestReadDeferred) {
            throw MeetingRecorderError.ProtectedDataUnavailable
        }
        ensureStagingDirectoryLocked()
        manifest = manifest.copy(updatedAtEpochMs = nowEpochMs)
        val rawJson = json.encodeToString(manifest).toByteArray(Charsets.UTF_8)
        val bytesToWrite = if (cipher.isEncrypted) {
            try {
                cipher.encrypt(rawJson, MANIFEST_AAD)
            } catch (err: Exception) {
                throw MeetingRecorderError.IoFailed(err.message.orEmpty())
            }
        } else {
            rawJson
        }
        try {
            atomicWriteBytes(manifestFile, bytesToWrite)
        } catch (err: Exception) {
            throw MeetingRecorderError.IoFailed(err.message.orEmpty())
        }
    }

    private fun atomicWriteBytes(target: File, bytes: ByteArray) {
        val parent = target.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val tmp = File(parent, ".${target.name}.${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.fd.sync()
            }
            try {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: Exception) {
                Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (err: Exception) {
            tmp.delete()
            throw err
        }
    }

    private fun quarantineCorruptManifestLocked(nowEpochMs: Long): String? {
        if (!manifestFile.exists()) return null
        val shortId = UUID.randomUUID().toString().lowercase(Locale.US).take(8)
        val name = "${MeetingRecorderLimits.CORRUPT_MANIFEST_PREFIX}$nowEpochMs-$shortId.json"
        val dest = File(stagingDirectory, name)
        return try {
            Files.move(manifestFile.toPath(), dest.toPath(), StandardCopyOption.REPLACE_EXISTING)
            name
        } catch (_: Exception) {
            null
        }
    }

    private fun quarantinedManifestFilesLocked(): List<File> =
        stagingDirectory.listFiles()
            ?.filter { it.name.startsWith(MeetingRecorderLimits.CORRUPT_MANIFEST_PREFIX) }
            ?.sortedBy { it.name }
            .orEmpty()

    companion object {
        private val MANIFEST_AAD = "com.shifamily.pocketagent.meeting_manifest.v1".toByteArray(Charsets.UTF_8)

        fun chunkAssociatedData(sessionId: String, chunkId: String): ByteArray =
            "com.shifamily.pocketagent.meeting_chunk.v1:$sessionId:$chunkId".toByteArray(Charsets.UTF_8)
    }
}

// ---- Audio Transcoder Seam & Request Builders ----

data class DecodedPcmAudio(
    val pcmData: ByteArray,
    val durationMs: Int,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is DecodedPcmAudio) return false
        return durationMs == other.durationMs && pcmData.contentEquals(other.pcmData)
    }

    override fun hashCode(): Int = 31 * pcmData.contentHashCode() + durationMs
}

/**
 * Seam converting a staged audio chunk (`.aac` / `.m4a`, optionally encrypted) into raw
 * 16 kHz mono signed 16-bit little-endian PCM bytes expected by `POST /api/voice/transcribe`.
 */
fun interface MeetingAudioTranscoder {
    @Throws(MeetingRecorderError::class)
    suspend fun decodeToPCM16Mono16kHz(
        file: File,
        sessionId: String,
        chunk: MeetingAudioChunk,
    ): DecodedPcmAudio
}

/** Pure request builders for meeting chunk transcription, Notes ingest, and vault follow-up prompts. */
object MeetingRecorderRequestBuilder {
    private val json = Json { encodeDefaults = false }

    @Serializable
    private data class AudioPayload(
        val data: String,
        val durationMs: Int,
    )

    @Serializable
    private data class TranscribeBody(
        val audio: AudioPayload,
        val target: String,
        val prompt: String? = null,
    )

    @Serializable
    private data class CreateNoteBody(
        val path: String,
        val content: String,
    )

    @Serializable
    private data class CreateVaultPlannerChatBody(
        val workspaceId: String? = null,
        val docWorkspaceId: String,
        val title: String,
    )

    fun transcribeChunkRequest(
        baseUrlString: String,
        hostId: String?,
        pcmData: ByteArray,
        durationMs: Int,
        idempotencyKey: String,
        continuityPrompt: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = normalizeBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(normalized) ?: return null
        val b64 = Base64.getEncoder().encodeToString(pcmData)
        val body = json.encodeToString(
            TranscribeBody(
                audio = AudioPayload(data = b64, durationMs = max(0, durationMs)),
                target = "note",
                prompt = continuityPrompt,
            ),
        )
        return HttpRequest(
            url = "$normalized${CaptureRequestBuilder.hostPrefix(hostId)}/api/voice/transcribe",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
                "Idempotency-Key" to idempotencyKey,
            ),
            body = body.toByteArray(Charsets.UTF_8),
        )
    }

    fun vaultConfigRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = normalizeBase(baseUrlString) ?: return null
        return HttpRequest(
            url = "$normalized${CaptureRequestBuilder.hostPrefix(hostId)}/api/notes/vaults/${encodeSegment(vaultId)}/config",
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    fun createNoteRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        content: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = normalizeBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(normalized) ?: return null
        val body = json.encodeToString(CreateNoteBody(path = path, content = content))
        return HttpRequest(
            url = "$normalized${CaptureRequestBuilder.hostPrefix(hostId)}/api/notes/vaults/${encodeSegment(vaultId)}/note",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = body.toByteArray(Charsets.UTF_8),
        )
    }

    fun createVaultPlannerChatRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        workspaceId: String?,
        title: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = normalizeBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(normalized) ?: return null
        val body = json.encodeToString(
            CreateVaultPlannerChatBody(
                workspaceId = workspaceId,
                docWorkspaceId = vaultId,
                title = title.take(200),
            ),
        )
        return HttpRequest(
            url = "$normalized${CaptureRequestBuilder.hostPrefix(hostId)}/api/planner/chats",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = body.toByteArray(Charsets.UTF_8),
        )
    }

    private fun normalizeBase(raw: String): String? = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        null
    }

    private fun encodeSegment(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")
}

// ---- Sequential Upload & Notes Auto-Ingest Pipeline ----

/** Confirmed result of uploading a meeting recording and ingesting its transcript into Notes. */
data class MeetingUploadResult(
    val sessionId: String,
    val savedNotePath: String,
    val transcribedChunkCount: Int,
    val unrecoverableChunkCount: Int = 0,
    val emptyChunkCount: Int = 0,
    val totalChunkCount: Int,
    val savedPartCount: Int = 1,
    val localAudioFilesDeleted: Int,
    val followUpChatId: String? = null,
    val followUpSent: Boolean = false,
    val deduplicated: Boolean = false,
)

/**
 * Coordinates sequential chronological chunk transcription (`POST /api/voice/transcribe`),
 * timestamped transcript stitching, Notes vault ingest (`capture` with deterministic
 * multi-part splitting under 128 Ki chars, or Knowledge Studio `raw/`), guaranteed immediate
 * local audio deletion on confirmed upload, and optional non-auto-approving Pocket Agent
 * follow-up prompt (`PA-389`).
 */
class MeetingRecorderUploader(
    val store: MeetingRecorderStore,
    val transport: HeadlessHttpTransport,
    val cookieHeaderProvider: (Origin) -> String?,
    val lockChecker: HeadlessAppLockChecker,
    val transcoder: MeetingAudioTranscoder,
    val hintsProvider: HeadlessTargetHintsProvider? = null,
    val maxCapturePartUtf16Length: Int = MeetingRecorderLimits.MAX_CAPTURE_PART_UTF16_LENGTH,
    val protectedDataChecker: ProtectedDataAvailabilityChecker = store.protectedDataChecker,
    val timeZoneIdProvider: () -> String = { TimeZone.getDefault().id },
    val timezoneOffsetMinutesProvider: () -> Int = {
        TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000
    },
) {
    private val json = Json { ignoreUnknownKeys = true }

    private class PayloadTooLargeException : Exception()

    @Throws(MeetingRecorderError::class)
    suspend fun upload(
        sessionId: String,
        profile: ServerProfile?,
        nowEpochMs: Long = System.currentTimeMillis(),
        onProgress: ((completed: Int, total: Int) -> Unit)? = null,
    ): MeetingUploadResult {
        if (!AppLockPolicy.allowsMeetingRecordingUpload(isLocked = lockChecker.isLockedForHeadlessExecution())) {
            throw MeetingRecorderError.AppLocked
        }
        if (!protectedDataChecker.isProtectedDataAvailable()) {
            throw MeetingRecorderError.ProtectedDataUnavailable
        }
        if (profile == null) {
            throw MeetingRecorderError.NotConfigured
        }
        val existingSession = store.session(sessionId) ?: throw MeetingRecorderError.SessionNotFound
        if (existingSession.profileId != profile.id || existingSession.isDetachedFromServer) {
            throw MeetingRecorderError.ServerProfileMismatch
        }
        val boundOrigin = existingSession.originSerialized
        val targetOrigin = profile.origin?.serialized?.lowercase(Locale.US)
        if (boundOrigin != null && targetOrigin != null && boundOrigin != targetOrigin) {
            throw MeetingRecorderError.ServerProfileMismatch
        }
        val originGuard = OriginGuard.fromUrlString(profile.urlString)
            ?: throw MeetingRecorderError.InvalidServerUrl
        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(originGuard.allowedOrigin))
            ?: throw MeetingRecorderError.SignedOut

        // Re-check App Lock & protected data before claiming UPLOADING.
        if (!AppLockPolicy.allowsMeetingRecordingUpload(isLocked = lockChecker.isLockedForHeadlessExecution())) {
            throw MeetingRecorderError.AppLocked
        }
        if (!protectedDataChecker.isProtectedDataAvailable()) {
            throw MeetingRecorderError.ProtectedDataUnavailable
        }

        var session = store.markUploading(
            sessionId = sessionId,
            expectedProfileId = profile.id,
            nowEpochMs = nowEpochMs,
        )
        val orderedChunks = session.chunks.sortedBy { it.index }
        if (orderedChunks.isEmpty()) {
            store.markUploadFailed(sessionId, MeetingRecorderError.EmptyAudio.userMessage, nowEpochMs)
            throw MeetingRecorderError.EmptyAudio
        }

        val effectiveHostId = if (profile.kind == ServerKind.HUB) {
            session.hostId ?: hintsProvider?.loadHints(profile.id)?.let { hints ->
                hints.lastHostId ?: hints.hosts.firstOrNull { it.online }?.hostId ?: hints.hosts.firstOrNull()?.hostId
            }
        } else {
            null
        }

        val effectiveVaultId = try {
            resolveVaultId(
                session = session,
                profile = profile,
                hostId = effectiveHostId,
                originGuard = originGuard,
                cookieHeader = cookieHeader,
            )
        } catch (err: MeetingRecorderError) {
            store.markUploadFailed(sessionId, err.userMessage, nowEpochMs)
            throw err
        } catch (err: Throwable) {
            val wrapped = MeetingRecorderError.NotesSaveFailed(err.message.orEmpty())
            store.markUploadFailed(sessionId, wrapped.userMessage, nowEpochMs)
            throw wrapped
        }
        if (effectiveVaultId == null) {
            store.markUploadFailed(sessionId, MeetingRecorderError.NoVaultAvailable.userMessage, nowEpochMs)
            throw MeetingRecorderError.NoVaultAvailable
        }

        // Step 1: Sequential chronological chunk transcription (idempotent across retries).
        var previousTranscript: String? = null
        for ((position, chunk) in orderedChunks.withIndex()) {
            onProgress?.invoke(position, orderedChunks.size)

            if (chunk.status == MeetingChunkStatus.TRANSCRIBED) {
                if (!chunk.transcriptText.isNullOrEmpty()) {
                    previousTranscript = chunk.transcriptText
                }
                continue
            }
            if (chunk.status == MeetingChunkStatus.UNRECOVERABLE || chunk.status == MeetingChunkStatus.EMPTY) {
                continue
            }

            checkUnlockedAndProtected(session.id, nowEpochMs)

            val file = try {
                store.chunkFile(session.id, chunk.fileName)
            } catch (err: MeetingRecorderError) {
                store.recordChunkFailed(session.id, chunk.id, err.userMessage, nowEpochMs)
                throw err
            }

            val effectiveFileSizeBytes = if (file.exists() && file.isFile) {
                max(0L, file.length())
            } else {
                max(0L, chunk.byteCount)
            }

            val decoded = try {
                transcoder.decodeToPCM16Mono16kHz(file, session.id, chunk)
            } catch (err: MeetingRecorderError.ProtectedDataUnavailable) {
                store.markPausedForLock(session.id, nowEpochMs)
                throw err
            } catch (err: MeetingRecorderError.FileAccessUnavailable) {
                store.markPausedForLock(session.id, nowEpochMs)
                throw err
            } catch (err: MeetingRecorderError.EmptyAudioSegment) {
                if (!protectedDataChecker.isProtectedDataAvailable()) {
                    store.markPausedForLock(session.id, nowEpochMs)
                    throw MeetingRecorderError.ProtectedDataUnavailable
                }
                if (MeetingEmptySegmentClassifier.isHeaderOnly(effectiveFileSizeBytes)) {
                    session = store.recordChunkEmpty(session.id, chunk.id, nowEpochMs)
                    continue
                }
                val detail = "Audio segment reported zero decodable frames despite $effectiveFileSizeBytes bytes on disk."
                if (chunk.recoveredFromCrash) {
                    session = store.recordChunkUnrecoverable(session.id, chunk.id, detail, nowEpochMs)
                    continue
                }
                val corrupt = MeetingRecorderError.CorruptAudioSegment(detail)
                store.recordChunkFailed(session.id, chunk.id, corrupt.userMessage, nowEpochMs)
                throw corrupt
            } catch (err: MeetingRecorderError.CorruptAudioSegment) {
                if (!protectedDataChecker.isProtectedDataAvailable()) {
                    store.markPausedForLock(session.id, nowEpochMs)
                    throw MeetingRecorderError.ProtectedDataUnavailable
                }
                if (chunk.recoveredFromCrash) {
                    session = store.recordChunkUnrecoverable(session.id, chunk.id, err.userMessage, nowEpochMs)
                    continue
                }
                store.recordChunkFailed(session.id, chunk.id, err.userMessage, nowEpochMs)
                throw err
            } catch (err: Throwable) {
                if (MeetingRecorderError.isRetryableFileAccessError(err)) {
                    store.markPausedForLock(session.id, nowEpochMs)
                    throw MeetingRecorderError.FileAccessUnavailable(err.message.orEmpty())
                }
                if (!protectedDataChecker.isProtectedDataAvailable()) {
                    store.markPausedForLock(session.id, nowEpochMs)
                    throw MeetingRecorderError.ProtectedDataUnavailable
                }
                val wrapped = MeetingRecorderError.TranscriptionFailed(err.message.orEmpty())
                store.recordChunkFailed(session.id, chunk.id, wrapped.userMessage, nowEpochMs)
                throw wrapped
            }

            checkUnlockedAndProtected(session.id, nowEpochMs)

            try {
                if (decoded.pcmData.isEmpty()) {
                    if (MeetingEmptySegmentClassifier.isHeaderOnly(effectiveFileSizeBytes)) {
                        session = store.recordChunkEmpty(session.id, chunk.id, nowEpochMs)
                        continue
                    }
                    val detail = "Audio segment produced zero PCM frames despite $effectiveFileSizeBytes bytes on disk."
                    if (chunk.recoveredFromCrash) {
                        session = store.recordChunkUnrecoverable(session.id, chunk.id, detail, nowEpochMs)
                        continue
                    }
                    val corrupt = MeetingRecorderError.CorruptAudioSegment(detail)
                    store.recordChunkFailed(session.id, chunk.id, corrupt.userMessage, nowEpochMs)
                    throw corrupt
                }

                val continuityPrompt = MeetingTranscriptStitcher.buildContinuityPrompt(
                    previousTranscript = previousTranscript,
                    title = session.title,
                )
                val text = transcribePcmData(
                    pcmData = decoded.pcmData,
                    durationMs = decoded.durationMs,
                    baseIdempotencyKey = chunk.idempotencyKey,
                    continuityPrompt = continuityPrompt,
                    baseUrlString = profile.urlString,
                    hostId = effectiveHostId,
                    originGuard = originGuard,
                    cookieHeader = cookieHeader,
                )
                session = store.recordChunkTranscribed(session.id, chunk.id, text, nowEpochMs)
                if (text.isNotEmpty()) {
                    previousTranscript = text
                }
            } catch (err: MeetingRecorderError.AppLocked) {
                store.markPausedForLock(session.id, nowEpochMs)
                throw err
            } catch (err: MeetingRecorderError.ProtectedDataUnavailable) {
                store.markPausedForLock(session.id, nowEpochMs)
                throw err
            } catch (err: MeetingRecorderError) {
                store.recordChunkFailed(session.id, chunk.id, err.userMessage, nowEpochMs)
                throw err
            } catch (err: Throwable) {
                val wrapped = MeetingRecorderError.TranscriptionFailed(err.message.orEmpty())
                store.recordChunkFailed(session.id, chunk.id, wrapped.userMessage, nowEpochMs)
                throw wrapped
            }
        }
        onProgress?.invoke(orderedChunks.size, orderedChunks.size)

        // Never save a placeholder-only note or delete audio when zero chunks actually decoded.
        if (session.transcribedChunkCount <= 0) {
            store.markUploadFailed(session.id, MeetingRecorderError.NoDecodableAudio.userMessage, nowEpochMs)
            throw MeetingRecorderError.NoDecodableAudio
        }

        checkUnlockedAndProtected(session.id, nowEpochMs)

        // Step 2 & 3: Stitch timestamped Markdown and save into Notes vault.
        val (savedPath, deduplicated, savedPartCount) = if (!session.savedNotePath.isNullOrEmpty()) {
            Triple(session.savedNotePath, true, max(1, session.savedCapturePartCount))
        } else {
            try {
                saveTranscriptToNotes(
                    session = session,
                    profile = profile,
                    hostId = effectiveHostId,
                    vaultId = effectiveVaultId,
                    originGuard = originGuard,
                    cookieHeader = cookieHeader,
                    nowEpochMs = nowEpochMs,
                )
            } catch (err: MeetingRecorderError.AppLocked) {
                store.markPausedForLock(session.id, nowEpochMs)
                throw err
            } catch (err: MeetingRecorderError.ProtectedDataUnavailable) {
                store.markPausedForLock(session.id, nowEpochMs)
                throw err
            } catch (err: MeetingRecorderError) {
                store.markUploadFailed(session.id, err.userMessage, nowEpochMs)
                throw err
            } catch (err: Throwable) {
                val wrapped = MeetingRecorderError.NotesSaveFailed(err.message.orEmpty())
                store.markUploadFailed(session.id, wrapped.userMessage, nowEpochMs)
                throw wrapped
            }
        }

        // Step 4: Immediately delete ALL local audio chunk files upon confirmed server save.
        val deletedAudioFilesCount = store.recordNotesSavedAndDeleteLocalAudio(
            sessionId = session.id,
            savedNotePath = savedPath,
            nowEpochMs = nowEpochMs,
        )

        // Step 5: Optional non-auto-approving Pocket Agent follow-up prompt.
        var followUpChatId = session.followUpChatId
        var followUpSent = session.followUpSent
        if (session.triggerFollowUpAgent && !followUpSent) {
            checkUnlockedAndProtected(session.id, nowEpochMs)
            try {
                followUpChatId = sendFollowUpPrompt(
                    session = session,
                    savedNotePath = savedPath,
                    profile = profile,
                    hostId = effectiveHostId,
                    vaultId = effectiveVaultId,
                    originGuard = originGuard,
                    cookieHeader = cookieHeader,
                    nowEpochMs = nowEpochMs,
                )
                followUpSent = true
            } catch (err: MeetingRecorderError.AppLocked) {
                store.markPausedForLock(session.id, nowEpochMs)
                throw err
            } catch (err: MeetingRecorderError.ProtectedDataUnavailable) {
                store.markPausedForLock(session.id, nowEpochMs)
                throw err
            } catch (err: MeetingRecorderError) {
                store.markUploadFailed(session.id, err.userMessage, nowEpochMs)
                throw err
            } catch (err: Throwable) {
                val wrapped = MeetingRecorderError.FollowUpFailed(err.message.orEmpty())
                store.markUploadFailed(session.id, wrapped.userMessage, nowEpochMs)
                throw wrapped
            }
        }

        // Step 6: Remove completed session folder & manifest entry completely.
        val finalTranscribed = session.transcribedChunkCount
        val finalUnrecoverable = session.unrecoverableChunkCount
        val finalEmpty = session.emptyChunkCount
        store.completeAndCleanupSession(session.id, nowEpochMs)

        return MeetingUploadResult(
            sessionId = session.id,
            savedNotePath = savedPath,
            transcribedChunkCount = finalTranscribed,
            unrecoverableChunkCount = finalUnrecoverable,
            emptyChunkCount = finalEmpty,
            totalChunkCount = orderedChunks.size,
            savedPartCount = savedPartCount,
            localAudioFilesDeleted = deletedAudioFilesCount,
            followUpChatId = followUpChatId,
            followUpSent = followUpSent,
            deduplicated = deduplicated,
        )
    }

    suspend fun uploadAllPending(
        profile: ServerProfile?,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): List<Result<MeetingUploadResult>> {
        if (profile == null ||
            !AppLockPolicy.allowsMeetingRecordingUpload(isLocked = lockChecker.isLockedForHeadlessExecution()) ||
            !protectedDataChecker.isProtectedDataAvailable()
        ) {
            return emptyList()
        }
        val pending = store.pendingUploadSessions(profile.id, profile.origin)
            .sortedBy { it.createdAtEpochMs }
        val results = ArrayList<Result<MeetingUploadResult>>()
        for (session in pending) {
            try {
                results.add(Result.success(upload(session.id, profile, nowEpochMs)))
            } catch (err: MeetingRecorderError) {
                results.add(Result.failure(err))
                if (err is MeetingRecorderError.AppLocked ||
                    err is MeetingRecorderError.ProtectedDataUnavailable ||
                    err is MeetingRecorderError.SignedOut
                ) {
                    break
                }
            } catch (err: Throwable) {
                results.add(Result.failure(err))
            }
        }
        return results
    }

    // ---- Private Pipeline Helpers ----

    private fun checkUnlockedAndProtected(sessionId: String, nowEpochMs: Long) {
        if (!AppLockPolicy.allowsMeetingRecordingUpload(isLocked = lockChecker.isLockedForHeadlessExecution())) {
            store.markPausedForLock(sessionId, nowEpochMs)
            throw MeetingRecorderError.AppLocked
        }
        if (!protectedDataChecker.isProtectedDataAvailable()) {
            store.markPausedForLock(sessionId, nowEpochMs)
            throw MeetingRecorderError.ProtectedDataUnavailable
        }
    }

    private suspend fun transcribePcmData(
        pcmData: ByteArray,
        durationMs: Int,
        baseIdempotencyKey: String,
        continuityPrompt: String?,
        baseUrlString: String,
        hostId: String?,
        originGuard: OriginGuard,
        cookieHeader: String,
    ): String {
        if (pcmData.size <= MeetingRecorderLimits.MAX_SINGLE_TRANSCRIBE_PCM_BYTES) {
            return try {
                sendSingleTranscribe(
                    pcmData = pcmData,
                    durationMs = durationMs,
                    idempotencyKey = baseIdempotencyKey,
                    continuityPrompt = continuityPrompt,
                    baseUrlString = baseUrlString,
                    hostId = hostId,
                    originGuard = originGuard,
                    cookieHeader = cookieHeader,
                )
            } catch (_: PayloadTooLargeException) {
                transcribeInSlices(
                    pcmData = pcmData,
                    sliceBytes = MeetingRecorderLimits.FALLBACK_413_SLICE_PCM_BYTES,
                    baseIdempotencyKey = baseIdempotencyKey,
                    initialContinuityPrompt = continuityPrompt,
                    baseUrlString = baseUrlString,
                    hostId = hostId,
                    originGuard = originGuard,
                    cookieHeader = cookieHeader,
                )
            }
        }

        return transcribeInSlices(
            pcmData = pcmData,
            sliceBytes = MeetingRecorderLimits.MAX_SINGLE_TRANSCRIBE_PCM_BYTES,
            baseIdempotencyKey = baseIdempotencyKey,
            initialContinuityPrompt = continuityPrompt,
            baseUrlString = baseUrlString,
            hostId = hostId,
            originGuard = originGuard,
            cookieHeader = cookieHeader,
        )
    }

    private suspend fun transcribeInSlices(
        pcmData: ByteArray,
        sliceBytes: Int,
        baseIdempotencyKey: String,
        initialContinuityPrompt: String?,
        baseUrlString: String,
        hostId: String?,
        originGuard: OriginGuard,
        cookieHeader: String,
    ): String {
        val alignedSlice = max(32_000, (sliceBytes / 2) * 2)
        var offset = 0
        var partIndex = 0
        val parts = ArrayList<String>()
        var prompt = initialContinuityPrompt

        while (offset < pcmData.size) {
            if (!AppLockPolicy.allowsMeetingRecordingUpload(isLocked = lockChecker.isLockedForHeadlessExecution())) {
                throw MeetingRecorderError.AppLocked
            }
            if (!protectedDataChecker.isProtectedDataAvailable()) {
                throw MeetingRecorderError.ProtectedDataUnavailable
            }
            val end = min(pcmData.size, offset + alignedSlice)
            val slice = pcmData.copyOfRange(offset, end)
            val sliceDurationMs = max(1, (slice.size * 1000) / MeetingRecorderLimits.TRANSCRIBE_BYTES_PER_SECOND)
            val text = sendSingleTranscribe(
                pcmData = slice,
                durationMs = sliceDurationMs,
                idempotencyKey = "$baseIdempotencyKey-p$partIndex",
                continuityPrompt = prompt,
                baseUrlString = baseUrlString,
                hostId = hostId,
                originGuard = originGuard,
                cookieHeader = cookieHeader,
            )
            val trimmed = text.trim()
            if (trimmed.isNotEmpty()) {
                parts.add(trimmed)
                prompt = MeetingTranscriptStitcher.buildContinuityPrompt(
                    previousTranscript = trimmed,
                    title = "",
                )
            }
            offset = end
            partIndex += 1
        }
        return parts.joinToString(" ")
    }

    private suspend fun sendSingleTranscribe(
        pcmData: ByteArray,
        durationMs: Int,
        idempotencyKey: String,
        continuityPrompt: String?,
        baseUrlString: String,
        hostId: String?,
        originGuard: OriginGuard,
        cookieHeader: String,
    ): String {
        val req = MeetingRecorderRequestBuilder.transcribeChunkRequest(
            baseUrlString = baseUrlString,
            hostId = hostId,
            pcmData = pcmData,
            durationMs = durationMs,
            idempotencyKey = idempotencyKey,
            continuityPrompt = continuityPrompt,
            cookieHeader = cookieHeader,
        ) ?: throw MeetingRecorderError.InvalidServerUrl

        val resp = executeProtected(req, originGuard)
        if (resp.statusCode == 401 || resp.statusCode == 403) {
            throw MeetingRecorderError.SignedOut
        }
        if (resp.statusCode == 413) {
            throw PayloadTooLargeException()
        }
        if (resp.statusCode !in 200..299) {
            val msg = extractErrorMessage(resp.body) ?: "Transcription failed (HTTP ${resp.statusCode})."
            throw MeetingRecorderError.TranscriptionFailed(msg)
        }
        val text = parseJsonStringField(resp.body, "text")
            ?: throw MeetingRecorderError.TranscriptionFailed("Unexpected transcription response.")
        return text.trim()
    }

    private suspend fun saveTranscriptToNotes(
        session: MeetingRecordingSession,
        profile: ServerProfile,
        hostId: String?,
        vaultId: String,
        originGuard: OriginGuard,
        cookieHeader: String,
        nowEpochMs: Long,
    ): Triple<String, Boolean, Int> {
        return when (session.destination) {
            MeetingNotesDestination.DAILY_NOTE,
            MeetingNotesDestination.INBOX_NOTE,
            -> {
                val markdown = MeetingTranscriptStitcher.stitchMarkdown(session, includeFrontmatter = false)
                val parts = MeetingTranscriptStitcher.splitMarkdownForCapture(
                    markdown = markdown,
                    title = session.title,
                    baseCaptureId = session.captureId,
                    maxUtf16Length = max(256, maxCapturePartUtf16Length),
                )
                val target = if (session.destination == MeetingNotesDestination.DAILY_NOTE) "daily" else "inbox"
                var resolvedPath = target
                var allDeduplicated = true

                for (part in parts) {
                    if (part.partIndex <= session.savedCapturePartCount) continue
                    if (!AppLockPolicy.allowsMeetingRecordingUpload(isLocked = lockChecker.isLockedForHeadlessExecution())) {
                        throw MeetingRecorderError.AppLocked
                    }
                    if (!protectedDataChecker.isProtectedDataAvailable()) {
                        throw MeetingRecorderError.ProtectedDataUnavailable
                    }
                    val req = CaptureRequestBuilder.noteCaptureRequest(
                        baseUrlString = profile.urlString,
                        hostId = hostId,
                        vaultId = vaultId,
                        target = target,
                        captureId = part.captureId,
                        text = part.text,
                        title = if (session.destination == MeetingNotesDestination.INBOX_NOTE) part.title else null,
                        attachmentIds = emptyList(),
                        timeZoneId = timeZoneIdProvider(),
                        timezoneOffsetMinutes = timezoneOffsetMinutesProvider(),
                        cookieHeader = cookieHeader,
                    ) ?: throw MeetingRecorderError.InvalidServerUrl

                    val resp = executeProtected(req, originGuard, asNotesError = true)
                    if (resp.statusCode == 401 || resp.statusCode == 403) {
                        throw MeetingRecorderError.SignedOut
                    }
                    if (resp.statusCode !in 200..299) {
                        val msg = extractErrorMessage(resp.body)
                            ?: "Could not save transcript to Notes (HTTP ${resp.statusCode})."
                        throw MeetingRecorderError.NotesSaveFailed(msg)
                    }
                    val returnedPath = parseJsonStringField(resp.body, "path")
                    if (!returnedPath.isNullOrEmpty() && (part.partIndex == 1 || resolvedPath == target)) {
                        resolvedPath = returnedPath
                    }
                    if (parseJsonBoolField(resp.body, "deduplicated") != true) {
                        allDeduplicated = false
                    }
                    store.recordCapturePartSaved(session.id, part.partIndex, nowEpochMs)
                }
                Triple(resolvedPath, allDeduplicated, parts.size)
            }

            MeetingNotesDestination.KNOWLEDGE_RAW -> {
                val notePath = session.plannedRawNotePath?.takeIf { it.isNotEmpty() } ?: run {
                    val rawFolder = fetchKnowledgeRawFolder(
                        baseUrlString = profile.urlString,
                        hostId = hostId,
                        vaultId = vaultId,
                        originGuard = originGuard,
                        cookieHeader = cookieHeader,
                    )
                    val built = MeetingTranscriptStitcher.buildKnowledgeRawNotePath(
                        title = session.title,
                        sessionId = session.id,
                        rawFolder = rawFolder,
                        epochMs = session.createdAtEpochMs,
                    )
                    store.recordPlannedRawNotePath(session.id, built, nowEpochMs)
                    built
                }

                if (!AppLockPolicy.allowsMeetingRecordingUpload(isLocked = lockChecker.isLockedForHeadlessExecution())) {
                    throw MeetingRecorderError.AppLocked
                }
                if (!protectedDataChecker.isProtectedDataAvailable()) {
                    throw MeetingRecorderError.ProtectedDataUnavailable
                }

                val markdown = MeetingTranscriptStitcher.stitchMarkdown(session, includeFrontmatter = true)
                val req = MeetingRecorderRequestBuilder.createNoteRequest(
                    baseUrlString = profile.urlString,
                    hostId = hostId,
                    vaultId = vaultId,
                    path = notePath,
                    content = markdown,
                    cookieHeader = cookieHeader,
                ) ?: throw MeetingRecorderError.InvalidServerUrl

                val resp = executeProtected(req, originGuard, asNotesError = true)
                if (resp.statusCode == 401 || resp.statusCode == 403) {
                    throw MeetingRecorderError.SignedOut
                }
                // Idempotent retry: deterministic plannedRawNotePath already landed on an earlier attempt.
                if (resp.statusCode == 409) {
                    return Triple(notePath, true, 1)
                }
                if (resp.statusCode !in 200..299) {
                    val msg = extractErrorMessage(resp.body)
                        ?: "Could not create note in Knowledge Studio raw/ (HTTP ${resp.statusCode})."
                    throw MeetingRecorderError.NotesSaveFailed(msg)
                }
                val returnedPath = parseJsonStringField(resp.body, "path") ?: notePath
                Triple(returnedPath, false, 1)
            }
        }
    }

    private suspend fun sendFollowUpPrompt(
        session: MeetingRecordingSession,
        savedNotePath: String,
        profile: ServerProfile,
        hostId: String?,
        vaultId: String,
        originGuard: OriginGuard,
        cookieHeader: String,
        nowEpochMs: Long,
    ): String {
        val chatId = session.followUpChatId?.takeIf { it.isNotEmpty() } ?: run {
            val createReq = MeetingRecorderRequestBuilder.createVaultPlannerChatRequest(
                baseUrlString = profile.urlString,
                hostId = hostId,
                vaultId = vaultId,
                workspaceId = session.followUpWorkspaceId,
                title = "Meeting: ${session.title}",
                cookieHeader = cookieHeader,
            ) ?: throw MeetingRecorderError.InvalidServerUrl

            val createResp = executeProtected(createReq, originGuard, asFollowUpError = true)
            if (createResp.statusCode == 401 || createResp.statusCode == 403) {
                throw MeetingRecorderError.SignedOut
            }
            if (createResp.statusCode !in 200..299) {
                val msg = extractErrorMessage(createResp.body)
                    ?: "Could not create Pocket Agent chat (HTTP ${createResp.statusCode})."
                throw MeetingRecorderError.FollowUpFailed(msg)
            }
            val createdId = parseJsonStringField(createResp.body, "id")
                ?: throw MeetingRecorderError.FollowUpFailed("Unexpected chat creation response.")
            store.recordFollowUpChatId(session.id, createdId, nowEpochMs)
            createdId
        }

        if (!AppLockPolicy.allowsMeetingRecordingUpload(isLocked = lockChecker.isLockedForHeadlessExecution())) {
            throw MeetingRecorderError.AppLocked
        }
        if (!protectedDataChecker.isProtectedDataAvailable()) {
            throw MeetingRecorderError.ProtectedDataUnavailable
        }

        val prompt = MeetingTranscriptStitcher.buildFollowUpPrompt(session, savedNotePath)
        val msgReq = CaptureRequestBuilder.sendPlannerMessageRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            chatId = chatId,
            content = prompt,
            attachmentIds = emptyList(),
            cookieHeader = cookieHeader,
        ) ?: throw MeetingRecorderError.InvalidServerUrl

        // Kick off the Pocket Agent turn via SSE and stop on first frame — NEVER auto-approving.
        val status = try {
            transport.streamSse(
                request = msgReq,
                originGuard = originGuard,
                maxBytes = 64 * 1024,
            ) { _ -> false }
        } catch (err: HeadlessClientError) {
            throw mapHeadlessError(err, asFollowUpError = true)
        } catch (_: SameOriginRedirectException) {
            throw MeetingRecorderError.CrossOriginRedirectRefused
        } catch (err: Throwable) {
            throw MeetingRecorderError.FollowUpFailed(err.message.orEmpty())
        }

        if (status == 401 || status == 403) {
            throw MeetingRecorderError.SignedOut
        }
        if (status !in 200..299) {
            throw MeetingRecorderError.FollowUpFailed("Pocket Agent rejected follow-up prompt (HTTP $status).")
        }
        return chatId
    }

    private suspend fun fetchKnowledgeRawFolder(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        originGuard: OriginGuard,
        cookieHeader: String,
    ): String {
        val req = MeetingRecorderRequestBuilder.vaultConfigRequest(
            baseUrlString = baseUrlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookieHeader,
        ) ?: return "raw"
        val resp = try {
            executeProtected(req, originGuard)
        } catch (_: Exception) {
            return "raw"
        }
        if (resp.statusCode !in 200..299) return "raw"
        return try {
            val root = json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)).jsonObject
            val config = root["config"] as? JsonObject
            val knowledge = config?.get("knowledge") as? JsonObject
            val folders = knowledge?.get("folders") as? JsonObject
            (folders?.get("raw") as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null } ?: "raw"
        } catch (_: Exception) {
            "raw"
        }
    }

    private suspend fun resolveVaultId(
        session: MeetingRecordingSession,
        profile: ServerProfile,
        hostId: String?,
        originGuard: OriginGuard,
        cookieHeader: String,
    ): String? {
        if (!session.vaultId.isNullOrEmpty()) return session.vaultId
        val cached = hintsProvider?.loadHints(profile.id)
        val cachedVaults = cached?.vaultsForHost(hostId).orEmpty()
        val lastVault = cached?.lastVaultIdForHost(hostId)
        if (lastVault != null && cachedVaults.any { it.id == lastVault }) return lastVault
        if (cachedVaults.isNotEmpty()) return cachedVaults.first().id

        val req = CaptureRequestBuilder.listVaultsRequest(profile.urlString, hostId, cookieHeader) ?: return null
        val resp = try {
            executeProtected(req, originGuard)
        } catch (_: Exception) {
            return null
        }
        if (resp.statusCode == 401 || resp.statusCode == 403) {
            throw MeetingRecorderError.SignedOut
        }
        if (resp.statusCode !in 200..299) return null
        return CaptureTargetMetadataParser.parseVaults(resp.body.toString(Charsets.UTF_8)).firstOrNull()?.id
    }

    private suspend fun executeProtected(
        request: HttpRequest,
        originGuard: OriginGuard,
        asNotesError: Boolean = false,
        asFollowUpError: Boolean = false,
    ): HttpResponse {
        if (!originGuard.isSameOriginNavigation(request.url)) {
            throw MeetingRecorderError.CrossOriginRedirectRefused
        }
        return try {
            transport.execute(request, originGuard)
        } catch (err: HeadlessClientError) {
            throw mapHeadlessError(err, asNotesError = asNotesError, asFollowUpError = asFollowUpError)
        } catch (_: SameOriginRedirectException) {
            throw MeetingRecorderError.CrossOriginRedirectRefused
        } catch (err: Throwable) {
            val msg = err.message.orEmpty()
            when {
                asNotesError -> throw MeetingRecorderError.NotesSaveFailed(msg)
                asFollowUpError -> throw MeetingRecorderError.FollowUpFailed(msg)
                else -> throw MeetingRecorderError.TranscriptionFailed(msg)
            }
        }
    }

    private fun mapHeadlessError(
        error: HeadlessClientError,
        asNotesError: Boolean = false,
        asFollowUpError: Boolean = false,
    ): MeetingRecorderError = when (error) {
        HeadlessClientError.AppLocked -> MeetingRecorderError.AppLocked
        HeadlessClientError.SignedOut -> MeetingRecorderError.SignedOut
        HeadlessClientError.NotConfigured -> MeetingRecorderError.NotConfigured
        HeadlessClientError.InvalidServerUrl -> MeetingRecorderError.InvalidServerUrl
        HeadlessClientError.CrossOriginRedirectRefused -> MeetingRecorderError.CrossOriginRedirectRefused
        else -> when {
            asNotesError -> MeetingRecorderError.NotesSaveFailed(error.userMessage)
            asFollowUpError -> MeetingRecorderError.FollowUpFailed(error.userMessage)
            else -> MeetingRecorderError.TranscriptionFailed(error.userMessage)
        }
    }

    private fun parseJsonStringField(bytes: ByteArray, key: String): String? = try {
        val obj = json.parseToJsonElement(bytes.toString(Charsets.UTF_8)).jsonObject
        (obj[key] as? JsonPrimitive)?.contentOrNull
    } catch (_: Exception) {
        null
    }

    private fun parseJsonBoolField(bytes: ByteArray, key: String): Boolean? = try {
        val obj = json.parseToJsonElement(bytes.toString(Charsets.UTF_8)).jsonObject
        (obj[key] as? JsonPrimitive)?.booleanOrNull
    } catch (_: Exception) {
        null
    }

    private fun extractErrorMessage(bytes: ByteArray): String? = try {
        val root = json.parseToJsonElement(bytes.toString(Charsets.UTF_8)).jsonObject
        val errObj = root["error"] as? JsonObject
        (errObj?.get("message") as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null }
    } catch (_: Exception) {
        null
    }
}
