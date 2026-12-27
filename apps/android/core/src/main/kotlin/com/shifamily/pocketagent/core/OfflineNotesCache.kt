package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import java.io.File
import java.io.FileOutputStream
import java.time.Instant

/**
 * Constants and hard bounds for the opt-in encrypted Offline Notes & Knowledge Studio Reader (`PA-379`).
 *
 * Privacy & security invariants:
 * - Strictly **OFF by default** (`ENABLED_PREF_KEY` defaults to `false`).
 * - Stores ONLY Markdown notes & Knowledge Studio metadata — NEVER terminal logs,
 *   chat transcripts, prompts, or secrets.
 * - Encrypted at rest via Tink AEAD (`AES256_GCM`) inside app-private `noBackupFilesDir`
 *   (strictly excluded from Android Auto Backup and device transfer).
 * - Wiped immediately per server on logout, server deletion, or origin change, and wiped
 *   across all servers when the opt-in toggle is turned off.
 */
object OfflineNotesLimits {
    const val PREFS_NAME: String = "pocketagent_offline_notes_prefs"
    const val ENABLED_PREF_KEY: String = "com.shifamily.pocketagent.offlineNotes.enabled.v1"
    const val CACHE_DIRECTORY_NAME: String = "offline-notes"
    const val NOTES_SUBDIRECTORY_NAME: String = "servers"

    const val MAX_NOTES_PER_SERVER: Int = 50
    const val MAX_BYTES_PER_SERVER: Int = 10 * 1024 * 1024 // 10 MiB
    const val MAX_SERVER_ID_LENGTH: Int = 128
    const val MAX_VAULT_ID_LENGTH: Int = 128
    const val MAX_HOST_ID_LENGTH: Int = 128
    const val MAX_TITLE_LENGTH: Int = 120
    const val MAX_VAULT_NAME_LENGTH: Int = 120
    const val MAX_TRACK_LENGTH: Int = 120
    const val MAX_PATH_LENGTH: Int = 512
    const val MAX_VERSION_LENGTH: Int = 128
    const val MIN_VERSION_LENGTH: Int = 8
    /** Single-note Markdown ceiling matching the 64 KB JS <-> Kotlin bridge budget. */
    const val MAX_BRIDGE_MARKDOWN_BYTES: Int = 56 * 1024
    const val MIN_MASTERY_LEVEL: Int = 0
    const val MAX_MASTERY_LEVEL: Int = 4
    const val MAX_STUDY_QUEUE_ITEMS: Int = 200
    const val MAX_STUDY_SYNC_ATTEMPTS: Int = 5
}

/**
 * Encryption abstraction so `:core` remains pure JVM while `:app` encrypts every note body,
 * index, and queued study update via Android Keystore + Google Tink AEAD (`AES256_GCM`).
 */
interface OfflineNotesCipher {
    fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray
    fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray
}

/** Persistence abstraction for the default-OFF opt-in toggle. */
interface OfflineNotesToggleStore {
    var isEnabled: Boolean
}

class InMemoryOfflineNotesToggleStore(initialEnabled: Boolean = false) : OfflineNotesToggleStore {
    @Volatile
    override var isEnabled: Boolean = initialEnabled
}

/** Validated `syncOfflineNote` bridge payload. */
@Serializable
data class OfflineNoteSyncRequest(
    val serverId: String,
    val hostId: String? = null,
    val vaultId: String,
    val vaultName: String? = null,
    val path: String,
    val title: String,
    val markdown: String,
    val version: String? = null,
    val mastery: Int? = null,
    val lastReviewed: String? = null,
    val nextReview: String? = null,
    val track: String? = null,
    val trackTitle: String? = null,
    val updatedAtMs: Long,
    val truncated: Boolean = false,
)

/** Reason attached to `pocketagent:native-offline-notes-resync`. */
@Serializable
enum class OfflineNotesResyncReason(val wireValue: String) {
    @SerialName("enabled")
    ENABLED("enabled"),

    @SerialName("unlocked")
    UNLOCKED("unlocked");
}

/** Payload dispatched on `window` as `CustomEvent('pocketagent:native-offline-notes-resync')`. */
@Serializable
data class OfflineNotesResyncEventPayload(
    val reason: OfflineNotesResyncReason,
) {
    fun toSafeJavaScriptJson(): String {
        val raw = Json.encodeToString(this)
        return raw
            .replace("<", "\\u003c")
            .replace(">", "\\u003e")
            .replace("&", "\\u0026")
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
    }
}

/** Strict allowlist validator for `syncOfflineNote` bridge messages. */
object OfflineNoteRequestValidator {
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf(
        "type",
        "serverId",
        "hostId",
        "vaultId",
        "vaultName",
        "path",
        "title",
        "markdown",
        "version",
        "mastery",
        "lastReviewed",
        "nextReview",
        "track",
        "trackTitle",
        "updatedAt",
        "truncated",
    )

    fun isValidOpaqueId(value: String, maxLength: Int = 128): Boolean {
        if (value.isEmpty() ||
            AppSearchRequestValidator.utf8ByteLength(value) > maxLength ||
            value.contains("..")
        ) {
            return false
        }
        return value.all { ch ->
            (ch in 'A'..'Z') ||
                (ch in 'a'..'z') ||
                (ch in '0'..'9') ||
                ch == '_' || ch == '.' || ch == ':' || ch == '-'
        }
    }

    fun isValidIsoDate(value: String): Boolean {
        if (value.length != 10) return false
        if (value[4] != '-' || value[7] != '-') return false
        val y = value.substring(0, 4).toIntOrNull() ?: return false
        val m = value.substring(5, 7).toIntOrNull() ?: return false
        val d = value.substring(8, 10).toIntOrNull() ?: return false
        return y in 1970..2999 && m in 1..12 && d in 1..31
    }

    /**
     * Validates that [raw] is a clean vault-relative Markdown path (`.md` or `.markdown`)
     * with zero path traversal (`..`), zero `.obsidian/` or `.git/` segments, and zero
     * control characters or unpaired surrogates.
     */
    fun normalizeMarkdownPath(raw: String): String? {
        if (AppSearchRequestValidator.hasUnpairedSurrogate(raw)) return null
        val trimmed = raw.trim().replace('\\', '/')
        if (trimmed.isEmpty() ||
            AppSearchRequestValidator.utf8ByteLength(trimmed) > OfflineNotesLimits.MAX_PATH_LENGTH ||
            trimmed.startsWith("/") ||
            trimmed.endsWith("/") ||
            trimmed.any { it == '\n' || it == '\r' || Character.isISOControl(it) }
        ) {
            return null
        }
        val segments = trimmed.split('/')
        if (segments.isEmpty()) return null
        for (seg in segments) {
            if (seg.isEmpty() || seg == "." || seg == "..") return null
            val lower = seg.lowercase()
            if (lower == ".obsidian" || lower == ".git") return null
        }
        val lowerPath = trimmed.lowercase()
        if (!lowerPath.endsWith(".md") && !lowerPath.endsWith(".markdown")) return null
        return trimmed
    }

    fun normalizeSingleLine(raw: String, maxCodePoints: Int): String? {
        if (AppSearchRequestValidator.hasUnpairedSurrogate(raw)) return null
        if (raw.any { it == '\n' || it == '\r' || Character.isISOControl(it) }) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.codePointCount(0, trimmed.length) > maxCodePoints) return null
        return trimmed
    }

    fun decode(obj: JsonObject): OfflineNoteSyncRequest {
        for (key in obj.keys.sorted()) {
            if (key !in ALLOWED_TOP_LEVEL_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }

        val serverId = obj.stringField("serverId")?.trim()
            ?.takeIf { AppSearchRequestValidator.isValidServerId(it) }
            ?: throw BridgeMessageError.InvalidField("serverId")

        val hostId: String? = if ("hostId" in obj && obj["hostId"] !is JsonNull) {
            val s = obj.stringField("hostId") ?: throw BridgeMessageError.InvalidField("hostId")
            val trimmed = s.trim()
            if (trimmed.isEmpty()) {
                null
            } else {
                if (!isValidOpaqueId(trimmed, OfflineNotesLimits.MAX_HOST_ID_LENGTH)) {
                    throw BridgeMessageError.InvalidField("hostId")
                }
                trimmed
            }
        } else {
            null
        }

        val vaultId = obj.stringField("vaultId")?.trim()
            ?.takeIf { isValidOpaqueId(it, OfflineNotesLimits.MAX_VAULT_ID_LENGTH) }
            ?: throw BridgeMessageError.InvalidField("vaultId")

        val vaultName: String? = if ("vaultName" in obj && obj["vaultName"] !is JsonNull) {
            val s = obj.stringField("vaultName") ?: throw BridgeMessageError.InvalidField("vaultName")
            val trimmed = s.trim()
            if (trimmed.isEmpty()) {
                null
            } else {
                normalizeSingleLine(trimmed, OfflineNotesLimits.MAX_VAULT_NAME_LENGTH)
                    ?: throw BridgeMessageError.InvalidField("vaultName")
            }
        } else {
            null
        }

        val path = obj.stringField("path")?.let { normalizeMarkdownPath(it) }
            ?: throw BridgeMessageError.InvalidField("path")

        val title = obj.stringField("title")?.let { normalizeSingleLine(it, OfflineNotesLimits.MAX_TITLE_LENGTH) }
            ?: throw BridgeMessageError.InvalidField("title")

        val markdown = obj.stringField("markdown")
            ?: throw BridgeMessageError.InvalidField("markdown")
        if (markdown.contains('\u0000') ||
            AppSearchRequestValidator.hasUnpairedSurrogate(markdown) ||
            AppSearchRequestValidator.utf8ByteLength(markdown) > OfflineNotesLimits.MAX_BRIDGE_MARKDOWN_BYTES
        ) {
            throw BridgeMessageError.InvalidField("markdown")
        }

        val version: String? = if ("version" in obj && obj["version"] !is JsonNull) {
            val s = obj.stringField("version") ?: throw BridgeMessageError.InvalidField("version")
            val trimmed = s.trim()
            if (trimmed.isEmpty()) {
                null
            } else {
                if (trimmed.length !in OfflineNotesLimits.MIN_VERSION_LENGTH..OfflineNotesLimits.MAX_VERSION_LENGTH ||
                    !trimmed.all { it in 'A'..'Z' || it in 'a'..'z' || it in '0'..'9' || it == '_' || it == '-' }
                ) {
                    throw BridgeMessageError.InvalidField("version")
                }
                trimmed
            }
        } else {
            null
        }

        val mastery: Int? = if ("mastery" in obj && obj["mastery"] !is JsonNull) {
            val el = obj["mastery"] as? JsonPrimitive
                ?: throw BridgeMessageError.InvalidField("mastery")
            if (el.isString || el.booleanOrNull != null) {
                throw BridgeMessageError.InvalidField("mastery")
            }
            val d = el.doubleOrNull ?: throw BridgeMessageError.InvalidField("mastery")
            if (!d.isFinite() ||
                d != d.toInt().toDouble() ||
                d.toInt() !in OfflineNotesLimits.MIN_MASTERY_LEVEL..OfflineNotesLimits.MAX_MASTERY_LEVEL
            ) {
                throw BridgeMessageError.InvalidField("mastery")
            }
            d.toInt()
        } else {
            null
        }

        val lastReviewed: String? = decodeOptionalIsoDate(obj, "lastReviewed")
        val nextReview: String? = decodeOptionalIsoDate(obj, "nextReview")

        val track: String? = if ("track" in obj && obj["track"] !is JsonNull) {
            val s = obj.stringField("track") ?: throw BridgeMessageError.InvalidField("track")
            val trimmed = s.trim()
            if (trimmed.isEmpty()) null else normalizeSingleLine(trimmed, OfflineNotesLimits.MAX_TRACK_LENGTH)
                ?: throw BridgeMessageError.InvalidField("track")
        } else {
            null
        }

        val trackTitle: String? = if ("trackTitle" in obj && obj["trackTitle"] !is JsonNull) {
            val s = obj.stringField("trackTitle") ?: throw BridgeMessageError.InvalidField("trackTitle")
            val trimmed = s.trim()
            if (trimmed.isEmpty()) null else normalizeSingleLine(trimmed, OfflineNotesLimits.MAX_TRACK_LENGTH)
                ?: throw BridgeMessageError.InvalidField("trackTitle")
        } else {
            null
        }

        val updatedAtMs: Long = if ("updatedAt" in obj && obj["updatedAt"] !is JsonNull) {
            val el = obj["updatedAt"] as? JsonPrimitive
                ?: throw BridgeMessageError.InvalidField("updatedAt")
            when {
                el.isString -> {
                    try {
                        maxOf(0L, Instant.parse(el.content).toEpochMilli())
                    } catch (_: Exception) {
                        throw BridgeMessageError.InvalidField("updatedAt")
                    }
                }

                el.booleanOrNull != null -> throw BridgeMessageError.InvalidField("updatedAt")
                else -> {
                    val d = el.doubleOrNull ?: throw BridgeMessageError.InvalidField("updatedAt")
                    if (!d.isFinite() || d < 0.0 || d > (Long.MAX_VALUE / 2).toDouble()) {
                        throw BridgeMessageError.InvalidField("updatedAt")
                    }
                    d.toLong()
                }
            }
        } else {
            throw BridgeMessageError.InvalidField("updatedAt")
        }

        val truncated: Boolean = if ("truncated" in obj && obj["truncated"] !is JsonNull) {
            val el = obj["truncated"] as? JsonPrimitive
                ?: throw BridgeMessageError.InvalidField("truncated")
            if (el.isString) throw BridgeMessageError.InvalidField("truncated")
            el.booleanOrNull ?: throw BridgeMessageError.InvalidField("truncated")
        } else {
            false
        }

        return OfflineNoteSyncRequest(
            serverId = serverId,
            hostId = hostId,
            vaultId = vaultId,
            vaultName = vaultName,
            path = path,
            title = title,
            markdown = markdown,
            version = version,
            mastery = mastery,
            lastReviewed = lastReviewed,
            nextReview = nextReview,
            track = track,
            trackTitle = trackTitle,
            updatedAtMs = updatedAtMs,
            truncated = truncated,
        )
    }

    private fun decodeOptionalIsoDate(obj: JsonObject, field: String): String? {
        if (field !in obj || obj[field] is JsonNull) return null
        val s = obj.stringField(field) ?: throw BridgeMessageError.InvalidField(field)
        val trimmed = s.trim()
        if (trimmed.isEmpty()) return null
        if (!isValidIsoDate(trimmed)) throw BridgeMessageError.InvalidField(field)
        return trimmed
    }

    private fun JsonObject.stringField(key: String): String? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (!el.isString) return null
        return el.contentOrNull
    }
}

/** Cached Markdown note + optional Knowledge Studio lesson metadata. */
@Serializable
data class OfflineCachedNote(
    val id: String,
    val serverId: String,
    val hostId: String? = null,
    val vaultId: String,
    val vaultName: String? = null,
    val path: String,
    val title: String,
    val markdown: String,
    val version: String? = null,
    val mastery: Int? = null,
    val lastReviewed: String? = null,
    val nextReview: String? = null,
    val track: String? = null,
    val trackTitle: String? = null,
    val updatedAtMs: Long,
    val cachedAtEpochMs: Long,
    val lastAccessedAtEpochMs: Long,
    val truncated: Boolean = false,
    val approximateBytes: Int,
) {
    val isStudyLesson: Boolean
        get() = mastery != null || track != null || nextReview != null || lastReviewed != null

    companion object {
        fun makeNoteId(hostId: String?, vaultId: String, path: String): String {
            val canonical = "${hostId.orEmpty()}|$vaultId|$path"
            return CaptureQueueDedup.fnv1a128Hex(canonical.toByteArray(Charsets.UTF_8))
        }

        fun estimateBytes(
            title: String,
            path: String,
            markdown: String,
            vaultName: String?,
            track: String?,
            trackTitle: String?,
        ): Int =
            AppSearchRequestValidator.utf8ByteLength(title) +
                AppSearchRequestValidator.utf8ByteLength(path) +
                AppSearchRequestValidator.utf8ByteLength(markdown) +
                (vaultName?.let { AppSearchRequestValidator.utf8ByteLength(it) } ?: 0) +
                (track?.let { AppSearchRequestValidator.utf8ByteLength(it) } ?: 0) +
                (trackTitle?.let { AppSearchRequestValidator.utf8ByteLength(it) } ?: 0) +
                256

        fun masteryDisplayName(level: Int): String = when (level) {
            0 -> "Unseen"
            1 -> "Intuition"
            2 -> "Core Mechanics"
            3 -> "Applied / Coded"
            4 -> "Teach-ready"
            else -> "Level $level"
        }
    }
}

/** Summary statistics for cached offline notes belonging to a server. */
data class OfflineNotesCacheStats(
    val noteCount: Int = 0,
    val lessonCount: Int = 0,
    val totalBytes: Int = 0,
)

@Serializable
private data class OfflineNotesIndexEnvelope(
    val version: Int = 1,
    val entries: MutableList<OfflineNoteMetadataEntry> = mutableListOf(),
)

@Serializable
private data class OfflineNoteMetadataEntry(
    val id: String,
    val serverId: String,
    val hostId: String? = null,
    val vaultId: String,
    val vaultName: String? = null,
    val path: String,
    var title: String,
    var version: String? = null,
    var mastery: Int? = null,
    var lastReviewed: String? = null,
    var nextReview: String? = null,
    var track: String? = null,
    var trackTitle: String? = null,
    var updatedAtMs: Long,
    var cachedAtEpochMs: Long,
    var lastAccessedAtEpochMs: Long,
    var truncated: Boolean = false,
    var approximateBytes: Int,
    val bodyFileName: String,
)

/**
 * Opt-in, AEAD-encrypted, per-server LRU disk cache for recently opened Markdown notes
 * and Knowledge Studio lesson metadata (`PA-379`).
 *
 * - Strictly **OFF** by default (`isEnabled == false`). Calling [upsert] while disabled is
 *   a strict no-op and writes zero files.
 * - Encrypts both per-server metadata indexes and note bodies with [OfflineNotesCipher]
 *   (backed by Android Keystore + Tink AEAD `AES256_GCM` in `:app`), using per-file
 *   associated data so zero plaintext Markdown or metadata touches disk.
 * - Enforces both [maxNotesPerServer] (default 50) and [maxBytesPerServer] (default 10 MiB)
 *   using least-recently-used eviction.
 */
class OfflineNotesCache(
    val rootDirectory: File,
    private val cipher: OfflineNotesCipher,
    private val toggleStore: OfflineNotesToggleStore = InMemoryOfflineNotesToggleStore(false),
    val maxNotesPerServer: Int = OfflineNotesLimits.MAX_NOTES_PER_SERVER,
    val maxBytesPerServer: Int = OfflineNotesLimits.MAX_BYTES_PER_SERVER,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }
    private val effectiveMaxNotes = maxOf(1, maxNotesPerServer)
    private val effectiveMaxBytes = maxOf(1024, maxBytesPerServer)
    private val serversRootDir: File = File(rootDirectory, OfflineNotesLimits.NOTES_SUBDIRECTORY_NAME)

    val isEnabled: Boolean
        get() = synchronized(lock) { toggleStore.isEnabled }

    /**
     * Enables or disables offline note caching. Disabling immediately wipes every cached
     * note across all servers from disk.
     */
    fun setEnabled(enabled: Boolean) = synchronized(lock) {
        toggleStore.isEnabled = enabled
        if (!enabled) {
            wipeAllLocked()
        }
    }

    /**
     * Caches or updates a validated Markdown note for [serverId].
     * Strict no-op returning `null` when the opt-in toggle is OFF or path is invalid (`.obsidian/`, non-Markdown).
     */
    fun upsert(
        request: OfflineNoteSyncRequest,
        serverId: String,
        nowEpochMs: Long = clockMs(),
    ): OfflineCachedNote? = synchronized(lock) {
        if (!toggleStore.isEnabled) return@synchronized null
        val normalizedServerId = serverId.trim().lowercase()
        if (!AppSearchRequestValidator.isValidServerId(normalizedServerId)) return@synchronized null
        val cleanPath = OfflineNoteRequestValidator.normalizeMarkdownPath(request.path)
            ?: return@synchronized null

        val noteId = OfflineCachedNote.makeNoteId(
            hostId = request.hostId,
            vaultId = request.vaultId,
            path = cleanPath,
        )
        val bodyBytes = request.markdown.toByteArray(Charsets.UTF_8)
        val entryBytes = OfflineCachedNote.estimateBytes(
            title = request.title,
            path = cleanPath,
            markdown = request.markdown,
            vaultName = request.vaultName,
            track = request.track,
            trackTitle = request.trackTitle,
        )
        // Refuse storing a single entry that by itself exceeds the per-server byte budget.
        if (entryBytes > effectiveMaxBytes) return@synchronized null

        val serverDir = serverDirectoryForNormalized(normalizedServerId)
        val bodiesDir = File(serverDir, "bodies")
        val bodyFileName = "$noteId.enc"
        val bodyFile = File(bodiesDir, bodyFileName)

        try {
            bodiesDir.mkdirs()
            writeEncryptedAtomically(
                plaintext = bodyBytes,
                associatedData = bodyAad(normalizedServerId, noteId),
                targetFile = bodyFile,
            )

            val index = loadIndexLocked(normalizedServerId)
            val existingIdx = index.entries.indexOfFirst { it.id == noteId }
            val cachedAt = if (existingIdx >= 0) {
                val existing = index.entries.removeAt(existingIdx)
                existing.cachedAtEpochMs
            } else {
                nowEpochMs
            }

            val entry = OfflineNoteMetadataEntry(
                id = noteId,
                serverId = normalizedServerId,
                hostId = request.hostId,
                vaultId = request.vaultId,
                vaultName = request.vaultName,
                path = cleanPath,
                title = request.title,
                version = request.version,
                mastery = request.mastery,
                lastReviewed = request.lastReviewed,
                nextReview = request.nextReview,
                track = request.track,
                trackTitle = request.trackTitle,
                updatedAtMs = request.updatedAtMs,
                cachedAtEpochMs = cachedAt,
                lastAccessedAtEpochMs = nowEpochMs,
                truncated = request.truncated,
                approximateBytes = entryBytes,
                bodyFileName = bodyFileName,
            )
            index.entries.add(entry)

            evictLruLocked(index, bodiesDir = bodiesDir, protectedId = noteId)
            saveIndexLocked(index, normalizedServerId)

            OfflineCachedNote(
                id = entry.id,
                serverId = entry.serverId,
                hostId = entry.hostId,
                vaultId = entry.vaultId,
                vaultName = entry.vaultName,
                path = entry.path,
                title = entry.title,
                markdown = request.markdown,
                version = entry.version,
                mastery = entry.mastery,
                lastReviewed = entry.lastReviewed,
                nextReview = entry.nextReview,
                track = entry.track,
                trackTitle = entry.trackTitle,
                updatedAtMs = entry.updatedAtMs,
                cachedAtEpochMs = entry.cachedAtEpochMs,
                lastAccessedAtEpochMs = entry.lastAccessedAtEpochMs,
                truncated = entry.truncated,
                approximateBytes = entry.approximateBytes,
            )
        } catch (_: Exception) {
            null
        }
    }

    /** Lists cached notes for [serverId] sorted most-recently-accessed first (`emptyList()` when OFF). */
    fun notes(serverId: String): List<OfflineCachedNote> = synchronized(lock) {
        if (!toggleStore.isEnabled) return@synchronized emptyList()
        val key = serverId.trim().lowercase()
        if (!AppSearchRequestValidator.isValidServerId(key)) return@synchronized emptyList()

        val index = loadIndexLocked(key)
        val bodiesDir = File(serverDirectoryForNormalized(key), "bodies")

        val result = ArrayList<OfflineCachedNote>(index.entries.size)
        for (entry in index.entries) {
            val bodyFile = File(bodiesDir, entry.bodyFileName)
            val markdown = readEncryptedUtf8(bodyFile, bodyAad(key, entry.id)) ?: continue
            result.add(
                OfflineCachedNote(
                    id = entry.id,
                    serverId = entry.serverId,
                    hostId = entry.hostId,
                    vaultId = entry.vaultId,
                    vaultName = entry.vaultName,
                    path = entry.path,
                    title = entry.title,
                    markdown = markdown,
                    version = entry.version,
                    mastery = entry.mastery,
                    lastReviewed = entry.lastReviewed,
                    nextReview = entry.nextReview,
                    track = entry.track,
                    trackTitle = entry.trackTitle,
                    updatedAtMs = entry.updatedAtMs,
                    cachedAtEpochMs = entry.cachedAtEpochMs,
                    lastAccessedAtEpochMs = entry.lastAccessedAtEpochMs,
                    truncated = entry.truncated,
                    approximateBytes = entry.approximateBytes,
                ),
            )
        }
        result.sortedWith(
            Comparator { lhs, rhs ->
                if (lhs.lastAccessedAtEpochMs != rhs.lastAccessedAtEpochMs) {
                    rhs.lastAccessedAtEpochMs.compareTo(lhs.lastAccessedAtEpochMs)
                } else {
                    lhs.title.compareTo(rhs.title, ignoreCase = true)
                }
            },
        )
    }

    /** Marks a cached note as recently accessed (updating LRU recency) and returns it. */
    fun touch(
        noteId: String,
        serverId: String,
        nowEpochMs: Long = clockMs(),
    ): OfflineCachedNote? = synchronized(lock) {
        if (!toggleStore.isEnabled) return@synchronized null
        val key = serverId.trim().lowercase()
        if (!AppSearchRequestValidator.isValidServerId(key)) return@synchronized null

        val index = loadIndexLocked(key)
        val pos = index.entries.indexOfFirst { it.id == noteId }
        if (pos < 0) return@synchronized null
        val entry = index.entries[pos]
        entry.lastAccessedAtEpochMs = nowEpochMs
        try {
            saveIndexLocked(index, key)
        } catch (_: Exception) {
        }

        val bodyFile = File(File(serverDirectoryForNormalized(key), "bodies"), entry.bodyFileName)
        val markdown = readEncryptedUtf8(bodyFile, bodyAad(key, entry.id)) ?: return@synchronized null
        OfflineCachedNote(
            id = entry.id,
            serverId = entry.serverId,
            hostId = entry.hostId,
            vaultId = entry.vaultId,
            vaultName = entry.vaultName,
            path = entry.path,
            title = entry.title,
            markdown = markdown,
            version = entry.version,
            mastery = entry.mastery,
            lastReviewed = entry.lastReviewed,
            nextReview = entry.nextReview,
            track = entry.track,
            trackTitle = entry.trackTitle,
            updatedAtMs = entry.updatedAtMs,
            cachedAtEpochMs = entry.cachedAtEpochMs,
            lastAccessedAtEpochMs = entry.lastAccessedAtEpochMs,
            truncated = entry.truncated,
            approximateBytes = entry.approximateBytes,
        )
    }

    /** Updates cached Knowledge Studio mastery / review / version metadata in place. */
    fun updateLessonMetadata(
        serverId: String,
        hostId: String?,
        vaultId: String,
        path: String,
        mastery: Int?,
        lastReviewed: String?,
        nextReview: String?,
        version: String? = null,
    ) = synchronized(lock) {
        if (!toggleStore.isEnabled) return@synchronized
        val key = serverId.trim().lowercase()
        if (!AppSearchRequestValidator.isValidServerId(key)) return@synchronized

        val noteId = OfflineCachedNote.makeNoteId(hostId, vaultId, path)
        val index = loadIndexLocked(key)
        val entry = index.entries.firstOrNull { it.id == noteId } ?: return@synchronized
        if (mastery != null) {
            entry.mastery = mastery.coerceIn(OfflineNotesLimits.MIN_MASTERY_LEVEL, OfflineNotesLimits.MAX_MASTERY_LEVEL)
        }
        if (lastReviewed != null) {
            entry.lastReviewed = lastReviewed
        }
        if (nextReview != null) {
            entry.nextReview = nextReview
        }
        if (!version.isNullOrEmpty()) {
            entry.version = version
        }
        try {
            saveIndexLocked(index, key)
        } catch (_: Exception) {
        }
    }

    /** Returns the cached SHA-256 note version without decrypting the Markdown body from disk. */
    fun cachedVersion(
        serverId: String,
        hostId: String?,
        vaultId: String,
        path: String,
    ): String? = synchronized(lock) {
        if (!toggleStore.isEnabled) return@synchronized null
        val key = serverId.trim().lowercase()
        if (!AppSearchRequestValidator.isValidServerId(key)) return@synchronized null
        val noteId = OfflineCachedNote.makeNoteId(hostId, vaultId, path)
        loadIndexLocked(key).entries.firstOrNull { it.id == noteId }?.version
    }

    fun stats(serverId: String): OfflineNotesCacheStats = synchronized(lock) {
        if (!toggleStore.isEnabled) return@synchronized OfflineNotesCacheStats()
        val key = serverId.trim().lowercase()
        if (!AppSearchRequestValidator.isValidServerId(key)) return@synchronized OfflineNotesCacheStats()
        val index = loadIndexLocked(key)
        val lessons = index.entries.count {
            it.mastery != null || it.track != null || it.nextReview != null || it.lastReviewed != null
        }
        val totalBytes = index.entries.sumOf { it.approximateBytes }
        OfflineNotesCacheStats(
            noteCount = index.entries.size,
            lessonCount = lessons,
            totalBytes = totalBytes,
        )
    }

    /** Immediately wipes all cached notes for [serverId]. */
    fun wipeServer(serverId: String) = synchronized(lock) {
        val key = serverId.trim().lowercase()
        if (!AppSearchRequestValidator.isValidServerId(key)) return@synchronized
        serverDirectoryForNormalized(key).deleteRecursively()
    }

    /** Immediately wipes all cached notes across all servers from disk. */
    fun wipeAll() = synchronized(lock) {
        wipeAllLocked()
    }

    fun serverDirectory(serverId: String): File =
        serverDirectoryForNormalized(serverId.trim().lowercase())

    private fun wipeAllLocked() {
        serversRootDir.deleteRecursively()
    }

    private fun serverDirectoryForNormalized(key: String): File =
        File(serversRootDir, key)

    private fun indexFileForNormalized(key: String): File =
        File(serverDirectoryForNormalized(key), "index.enc")

    private fun indexAad(serverId: String): ByteArray =
        "com.shifamily.pocketagent.offline_notes.v1:$serverId:index".toByteArray(Charsets.UTF_8)

    private fun bodyAad(serverId: String, noteId: String): ByteArray =
        "com.shifamily.pocketagent.offline_notes.v1:$serverId:body:$noteId".toByteArray(Charsets.UTF_8)

    private fun loadIndexLocked(key: String): OfflineNotesIndexEnvelope {
        val file = indexFileForNormalized(key)
        val raw = readEncryptedUtf8(file, indexAad(key)) ?: return OfflineNotesIndexEnvelope()
        return try {
            json.decodeFromString<OfflineNotesIndexEnvelope>(raw)
        } catch (_: Exception) {
            OfflineNotesIndexEnvelope()
        }
    }

    private fun saveIndexLocked(index: OfflineNotesIndexEnvelope, key: String) {
        val plaintext = json.encodeToString(index).toByteArray(Charsets.UTF_8)
        writeEncryptedAtomically(
            plaintext = plaintext,
            associatedData = indexAad(key),
            targetFile = indexFileForNormalized(key),
        )
    }

    private fun evictLruLocked(
        index: OfflineNotesIndexEnvelope,
        bodiesDir: File,
        protectedId: String,
    ) {
        fun totalBytes(): Int = index.entries.sumOf { it.approximateBytes }
        while (index.entries.size > effectiveMaxNotes || totalBytes() > effectiveMaxBytes) {
            var victimIdx = -1
            var victimEntry: OfflineNoteMetadataEntry? = null
            for (i in index.entries.indices) {
                val candidate = index.entries[i]
                if (candidate.id == protectedId) continue
                val best = victimEntry
                if (best == null ||
                    candidate.lastAccessedAtEpochMs < best.lastAccessedAtEpochMs ||
                    (candidate.lastAccessedAtEpochMs == best.lastAccessedAtEpochMs && candidate.id < best.id)
                ) {
                    victimIdx = i
                    victimEntry = candidate
                }
            }
            if (victimIdx < 0) break
            val removed = index.entries.removeAt(victimIdx)
            File(bodiesDir, removed.bodyFileName).delete()
        }
    }

    private fun readEncryptedUtf8(file: File, aad: ByteArray): String? {
        if (!file.exists()) return null
        return try {
            val ciphertext = file.readBytes()
            if (ciphertext.isEmpty()) return null
            cipher.decrypt(ciphertext, aad).toString(Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    private fun writeEncryptedAtomically(
        plaintext: ByteArray,
        associatedData: ByteArray,
        targetFile: File,
    ) {
        val parent = targetFile.parentFile
        if (parent != null && !parent.exists()) {
            parent.mkdirs()
        }
        val ciphertext = cipher.encrypt(plaintext, associatedData)
        val tmpFile = File(parent, "${targetFile.name}.tmp")
        FileOutputStream(tmpFile).use { fos ->
            fos.write(ciphertext)
            fos.fd.sync()
        }
        if (!tmpFile.renameTo(targetFile)) {
            targetFile.writeBytes(ciphertext)
            tmpFile.delete()
        }
    }
}

/** Lightweight block-level Markdown model for native Compose rendering in `OfflineReaderScreen`. */
sealed class OfflineMarkdownBlock {
    data class Heading(val level: Int, val text: String) : OfflineMarkdownBlock()
    data class Paragraph(val text: String) : OfflineMarkdownBlock()
    data class CodeBlock(val language: String?, val code: String) : OfflineMarkdownBlock()
    data class ChecklistItem(val initiallyChecked: Boolean, val text: String) : OfflineMarkdownBlock()
    data class BulletItem(val text: String) : OfflineMarkdownBlock()
    data class Blockquote(val text: String) : OfflineMarkdownBlock()
    data object Divider : OfflineMarkdownBlock()
}

/** Pure-JVM block-level Markdown parser stripping YAML frontmatter for offline reading. */
object OfflineMarkdownParser {
    fun parse(raw: String): List<OfflineMarkdownBlock> {
        val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
        var lines = normalized.split('\n')

        // Strip leading YAML frontmatter cleanly so the reader focuses on prose.
        if (lines.firstOrNull()?.trim() == "---") {
            val endIdx = lines.drop(1).indexOfFirst {
                val t = it.trim()
                t == "---" || t == "..."
            }
            if (endIdx >= 0) {
                lines = lines.drop(endIdx + 2)
            }
        }

        val blocks = ArrayList<OfflineMarkdownBlock>()
        val paragraphBuffer = ArrayList<String>()
        var inCodeFence = false
        var codeFenceLang: String? = null
        val codeLines = ArrayList<String>()

        fun flushParagraph() {
            if (paragraphBuffer.isEmpty()) return
            val joined = paragraphBuffer.joinToString("\n").trim()
            if (joined.isNotEmpty()) {
                blocks.add(OfflineMarkdownBlock.Paragraph(joined))
            }
            paragraphBuffer.clear()
        }

        for (line in lines) {
            val trimmed = line.trim()

            if (trimmed.startsWith("```")) {
                if (inCodeFence) {
                    blocks.add(OfflineMarkdownBlock.CodeBlock(codeFenceLang, codeLines.joinToString("\n")))
                    inCodeFence = false
                    codeFenceLang = null
                    codeLines.clear()
                } else {
                    flushParagraph()
                    inCodeFence = true
                    codeFenceLang = trimmed.drop(3).trim().ifEmpty { null }
                }
                continue
            }

            if (inCodeFence) {
                codeLines.add(line)
                continue
            }

            if (trimmed.isEmpty()) {
                flushParagraph()
                continue
            }

            if (trimmed == "---" || trimmed == "***" || trimmed == "___") {
                flushParagraph()
                blocks.add(OfflineMarkdownBlock.Divider)
                continue
            }

            if (trimmed.startsWith("#")) {
                val level = trimmed.takeWhile { it == '#' }.length
                val rest = trimmed.drop(level)
                if (level in 1..6 && rest.startsWith(" ")) {
                    flushParagraph()
                    blocks.add(OfflineMarkdownBlock.Heading(level, rest.trim()))
                    continue
                }
            }

            if (trimmed.startsWith("- [ ] ") || trimmed.startsWith("* [ ] ")) {
                flushParagraph()
                blocks.add(OfflineMarkdownBlock.ChecklistItem(initiallyChecked = false, text = trimmed.drop(6)))
                continue
            }
            if (trimmed.startsWith("- [x] ") || trimmed.startsWith("- [X] ") ||
                trimmed.startsWith("* [x] ") || trimmed.startsWith("* [X] ")
            ) {
                flushParagraph()
                blocks.add(OfflineMarkdownBlock.ChecklistItem(initiallyChecked = true, text = trimmed.drop(6)))
                continue
            }

            if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
                flushParagraph()
                blocks.add(OfflineMarkdownBlock.BulletItem(trimmed.drop(2)))
                continue
            }

            if (trimmed.startsWith("> ")) {
                flushParagraph()
                blocks.add(OfflineMarkdownBlock.Blockquote(trimmed.drop(2)))
                continue
            }

            paragraphBuffer.add(line)
        }

        if (inCodeFence && codeLines.isNotEmpty()) {
            blocks.add(OfflineMarkdownBlock.CodeBlock(codeFenceLang, codeLines.joinToString("\n")))
        }
        flushParagraph()
        return blocks
    }
}
