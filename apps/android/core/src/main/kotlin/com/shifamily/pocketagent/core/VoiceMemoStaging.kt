package com.shifamily.pocketagent.core

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow

/** Safety bounds and audio recording parameters for native Quick Capture voice memos (PA-378). */
object VoiceMemoLimits {
    /** Maximum single voice memo duration (15 minutes; ~7.2 MB at 64 kbps AAC). */
    const val MAX_DURATION_SECONDS: Double = 15.0 * 60.0

    /** Hard raw file size cap kept below the server's 20 MiB `MAX_ATTACHMENT_BYTES`. */
    const val MAX_BYTES: Int = 18 * 1024 * 1024

    const val SAMPLE_RATE: Int = 44_100
    const val CHANNEL_COUNT: Int = 1
    const val BIT_RATE: Int = 64_000
    const val MIME_TYPE: String = "audio/mp4"
    const val FILE_EXTENSION: String = "m4a"
    const val STAGING_SUBDIRECTORY_NAME: String = "voice-memo-staging"
    const val ORPHAN_AGE_MS: Long = 3_600_000L
}

/** Explicit failure modes for transient voice memo staging operations. */
sealed class VoiceMemoStagingError(message: String) : IOException(message) {
    data object InvalidDirectory :
        VoiceMemoStagingError("Could not prepare voice memo staging directory.")

    data object FileMissing :
        VoiceMemoStagingError("Recorded voice memo file could not be found.")

    data object EmptyRecording :
        VoiceMemoStagingError("Voice memo was empty and was discarded.")

    data class ExceedsSizeLimit(val maxBytes: Int) : VoiceMemoStagingError(
        "Voice memo exceeds the ${max(1, maxBytes / (1024 * 1024))} MB limit and was discarded.",
    )

    data object UnsafePath :
        VoiceMemoStagingError("Refused to access a voice memo outside the staging directory.")
}

/** Target path allocated by [VoiceMemoStagingStore.prepareRecordingTarget] for a single recording. */
data class PreparedVoiceMemoTarget(
    val id: String,
    val file: File,
    val fileName: String,
)

/**
 * Metadata for a voice memo currently held transiently in the capture staging directory.
 *
 * The backing `.m4a` file is deleted immediately after confirmed upload, durable handoff
 * into [OfflineCaptureQueueStore], discard, sheet dismiss, or App Lock activation.
 */
data class StagedVoiceMemo(
    val id: String,
    val file: File,
    val fileName: String,
    val durationSeconds: Double,
    val byteCount: Int,
    val mimeType: String = VoiceMemoLimits.MIME_TYPE,
    val createdAtEpochMs: Long = System.currentTimeMillis(),
) {
    val sanitizedFileName: String = FilenameSanitizer.sanitize(fileName, fallback = "voice-memo.m4a")
    val safeDurationSeconds: Double = if (durationSeconds.isFinite() && durationSeconds > 0.0) durationSeconds else 0.0
    val safeByteCount: Int = max(0, byteCount)
}

/** Pure formatting and metering helpers for voice memos. */
object VoiceMemoLevelNormalizer {
    private const val FLOOR_DB: Double = -60.0
    private const val MAX_AMPLITUDE: Double = 32_767.0

    /**
     * Normalizes Android `MediaRecorder.maxAmplitude` (`0..32767`) into `[0.0, 1.0]`
     * on a perceptual dB scale for live level meters.
     */
    fun normalizeAmplitude(maxAmplitude: Int): Double {
        if (maxAmplitude <= 0) return 0.0
        val clamped = min(MAX_AMPLITUDE, maxAmplitude.toDouble())
        val db = 20.0 * log10(clamped / MAX_AMPLITUDE)
        return normalizeDecibels(db.toFloat())
    }

    /** Normalizes dB levels (`-160..0`) into `[0.0, 1.0]` for live waveform meters. */
    fun normalizeDecibels(db: Float): Double {
        if (!db.isFinite()) return 0.0
        val clamped = min(0.0, max(FLOOR_DB, db.toDouble()))
        val linear = (clamped - FLOOR_DB) / abs(FLOOR_DB)
        return min(1.0, max(0.0, linear.pow(1.35)))
    }

    fun formatDuration(seconds: Double): String {
        if (!seconds.isFinite() || seconds <= 0.0) return "0:00"
        val whole = floor(seconds).toLong()
        val minutes = whole / 60L
        val remainder = whole % 60L
        return "%d:%02d".format(Locale.US, minutes, remainder)
    }

    fun makeDisplayFileName(nowEpochMs: Long = System.currentTimeMillis()): String {
        val formatter = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
        return "voice-memo-${formatter.format(Date(nowEpochMs))}.${VoiceMemoLimits.FILE_EXTENSION}"
    }
}

/**
 * Manages transient on-disk `.m4a` files for `VoiceMemoRecorder` inside an isolated
 * staging directory, enforcing strict canonical-path containment, hard size bounds,
 * and immediate cleanup on upload, queue handoff, cancel, App Lock, or orphan sweep.
 */
class VoiceMemoStagingStore(
    val stagingDirectory: File,
    val maxBytes: Int = VoiceMemoLimits.MAX_BYTES,
) {
    private val effectiveMaxBytes: Int = max(1, maxBytes)
    private val lock = ReentrantLock()
    private val activeCanonicalPaths = LinkedHashSet<String>()
    private val activeFilesByCanonicalPath = LinkedHashMap<String, File>()

    val activeStagedFileCount: Int
        get() = lock.withLock { activeCanonicalPaths.size }

    /** Allocates a unique transient `.m4a` target path strictly inside [stagingDirectory]. */
    @Throws(VoiceMemoStagingError::class)
    fun prepareRecordingTarget(nowEpochMs: Long = System.currentTimeMillis()): PreparedVoiceMemoTarget =
        lock.withLock {
            ensureStagingDirectoryLocked()
            val id = UUID.randomUUID().toString().lowercase(Locale.US)
            val displayFileName = VoiceMemoLevelNormalizer.makeDisplayFileName(nowEpochMs)
            val storedName = "$id-$displayFileName"
            val targetFile = File(stagingDirectory, storedName)
            val canonical = resolveContainedCanonicalPathLocked(targetFile)
                ?: throw VoiceMemoStagingError.UnsafePath
            activeCanonicalPaths.add(canonical)
            activeFilesByCanonicalPath[canonical] = targetFile
            PreparedVoiceMemoTarget(
                id = id,
                file = targetFile,
                fileName = displayFileName,
            )
        }

    /**
     * Validates a completed recording's backing file (contained, exists, non-empty, `<= maxBytes`).
     * Immediately deletes invalid, empty, or oversized files before throwing.
     */
    @Throws(VoiceMemoStagingError::class)
    fun finalizeRecording(
        id: String,
        file: File,
        fileName: String,
        durationSeconds: Double,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): StagedVoiceMemo = lock.withLock {
        val canonical = resolveContainedCanonicalPathLocked(file)
            ?: throw VoiceMemoStagingError.UnsafePath
        if (Files.isSymbolicLink(file.toPath())) {
            throw VoiceMemoStagingError.UnsafePath
        }
        if (!file.exists() || !file.isFile) {
            untrackLocked(canonical)
            throw VoiceMemoStagingError.FileMissing
        }
        val length = file.length()
        if (length <= 0L) {
            removeContainedFileLocked(file, canonical)
            throw VoiceMemoStagingError.EmptyRecording
        }
        if (length > effectiveMaxBytes.toLong()) {
            removeContainedFileLocked(file, canonical)
            throw VoiceMemoStagingError.ExceedsSizeLimit(effectiveMaxBytes)
        }

        activeCanonicalPaths.add(canonical)
        activeFilesByCanonicalPath[canonical] = file
        val cleanName = FilenameSanitizer.sanitize(fileName, fallback = "voice-memo.m4a")
        StagedVoiceMemo(
            id = id,
            file = file,
            fileName = cleanName,
            durationSeconds = if (durationSeconds.isFinite() && durationSeconds > 0.0) durationSeconds else 0.0,
            byteCount = length.toInt(),
            mimeType = VoiceMemoLimits.MIME_TYPE,
            createdAtEpochMs = nowEpochMs,
        )
    }

    /** Reads a staged `.m4a` file into an in-memory [CaptureAttachmentPayload] for upload or queue handoff. */
    @Throws(VoiceMemoStagingError::class)
    fun readAttachmentPayload(memo: StagedVoiceMemo): CaptureAttachmentPayload = lock.withLock {
        val canonical = resolveContainedCanonicalPathLocked(memo.file)
            ?: throw VoiceMemoStagingError.UnsafePath
        if (Files.isSymbolicLink(memo.file.toPath())) {
            throw VoiceMemoStagingError.UnsafePath
        }
        if (!memo.file.exists() || !memo.file.isFile) {
            untrackLocked(canonical)
            throw VoiceMemoStagingError.FileMissing
        }
        val length = memo.file.length()
        if (length > effectiveMaxBytes.toLong()) {
            removeContainedFileLocked(memo.file, canonical)
            throw VoiceMemoStagingError.ExceedsSizeLimit(effectiveMaxBytes)
        }
        val bytes = try {
            memo.file.readBytes()
        } catch (_: Exception) {
            throw VoiceMemoStagingError.FileMissing
        }
        if (bytes.isEmpty()) {
            removeContainedFileLocked(memo.file, canonical)
            throw VoiceMemoStagingError.EmptyRecording
        }
        if (bytes.size > effectiveMaxBytes) {
            removeContainedFileLocked(memo.file, canonical)
            throw VoiceMemoStagingError.ExceedsSizeLimit(effectiveMaxBytes)
        }
        CaptureAttachmentPayload(
            fileName = memo.sanitizedFileName,
            mimeType = memo.mimeType,
            bytes = bytes,
        )
    }

    /** Deletes a single staged file immediately if and only if strictly contained in [stagingDirectory]. */
    fun cleanup(file: File) {
        lock.withLock {
            val canonical = resolveContainedCanonicalPathLocked(file) ?: return
            if (Files.isSymbolicLink(file.toPath())) return
            removeContainedFileLocked(file, canonical)
        }
    }

    fun cleanup(memo: StagedVoiceMemo) {
        cleanup(memo.file)
    }

    /** Deletes every active staged recording owned by this store immediately (Cancel / App Lock / dispose). */
    fun discardAllActive() {
        lock.withLock {
            val entries = activeFilesByCanonicalPath.entries.toList()
            activeCanonicalPaths.clear()
            activeFilesByCanonicalPath.clear()
            for ((_, file) in entries) {
                if (resolveContainedCanonicalPathLocked(file) != null && !Files.isSymbolicLink(file.toPath())) {
                    try {
                        file.delete()
                    } catch (_: Exception) {
                    }
                }
            }
        }
    }

    /**
     * Sweeps stale orphaned files left in [stagingDirectory] by crashed sessions while
     * preserving any actively recorded/staged files tracked by this store.
     */
    fun pruneStaleFiles(
        nowEpochMs: Long = System.currentTimeMillis(),
        maxAgeMs: Long = VoiceMemoLimits.ORPHAN_AGE_MS,
    ): Int = lock.withLock {
        if (!stagingDirectory.exists() || !stagingDirectory.isDirectory) return@withLock 0
        val children = stagingDirectory.listFiles() ?: return@withLock 0
        val grace = max(0L, maxAgeMs)
        var removed = 0
        for (entry in children) {
            val entryPath = entry.toPath()
            if (Files.isSymbolicLink(entryPath)) {
                // Remove stray symlink entry itself without following its target.
                try {
                    if (Files.deleteIfExists(entryPath)) removed += 1
                } catch (_: Exception) {
                }
                continue
            }
            val canonical = resolveContainedCanonicalPathLocked(entry) ?: continue
            if (canonical in activeCanonicalPaths) continue
            if (grace > 0L) {
                val ageMs = nowEpochMs - entry.lastModified()
                if (ageMs < grace) continue
            }
            val deleted = try {
                if (entry.isDirectory) entry.deleteRecursively() else entry.delete()
            } catch (_: Exception) {
                false
            }
            if (deleted) removed += 1
        }
        removed
    }

    private fun ensureStagingDirectoryLocked() {
        if (!stagingDirectory.exists()) {
            if (!stagingDirectory.mkdirs() && !stagingDirectory.isDirectory) {
                throw VoiceMemoStagingError.InvalidDirectory
            }
        } else if (!stagingDirectory.isDirectory) {
            throw VoiceMemoStagingError.InvalidDirectory
        }
    }

    private fun resolveContainedCanonicalPathLocked(candidate: File): String? {
        val name = candidate.name
        if (name.isEmpty() || name == "." || name == ".." || name.contains('/') || name.contains('\\')) {
            return null
        }
        return try {
            val stagingCanonical = stagingDirectory.canonicalFile
            val candidateCanonical = candidate.canonicalFile
            if (candidateCanonical.parentFile != stagingCanonical) {
                null
            } else {
                candidateCanonical.path
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun untrackLocked(canonical: String) {
        activeCanonicalPaths.remove(canonical)
        activeFilesByCanonicalPath.remove(canonical)
    }

    private fun removeContainedFileLocked(file: File, canonical: String) {
        untrackLocked(canonical)
        try {
            file.delete()
        } catch (_: Exception) {
        }
    }
}
