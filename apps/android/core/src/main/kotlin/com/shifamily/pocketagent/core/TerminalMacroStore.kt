package com.shifamily.pocketagent.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.util.UUID

/**
 * Limits and schema constants for custom terminal command macros.
 *
 * Minimal `:core` catalog shared by encrypted profile/macro backup & sync (PA-391)
 * and future terminal macro strip UI (PA-388). Mirrors iOS `TerminalMacroLimits`.
 */
object TerminalMacroLimits {
    const val SCHEMA_VERSION: Int = 1
    const val MAX_MACROS: Int = 32
    const val MAX_LABEL_LENGTH: Int = 40
    const val MAX_SEQUENCE_BYTES: Int = 512
    const val MAX_ID_LENGTH: Int = 128
}

sealed class TerminalMacroValidationError(val userMessage: String) : IllegalArgumentException(userMessage) {
    data object EmptyLabel : TerminalMacroValidationError("Macro label cannot be empty.")
    data object LabelTooLong :
        TerminalMacroValidationError("Macro label must be at most ${TerminalMacroLimits.MAX_LABEL_LENGTH} characters.")

    data object EmptySequence : TerminalMacroValidationError("Command or escape sequence cannot be empty.")
    data object SequenceTooLong :
        TerminalMacroValidationError("Command sequence exceeds ${TerminalMacroLimits.MAX_SEQUENCE_BYTES} bytes.")

    data object MaxMacrosReached :
        TerminalMacroValidationError("Maximum of ${TerminalMacroLimits.MAX_MACROS} macros reached.")

    data object SecretLikeContent : TerminalMacroValidationError(
        "Macros must contain non-secret commands only (no tokens, cookies, authorization headers, keys, or passwords).",
    )

    data object InvalidId : TerminalMacroValidationError("Macro identifier is invalid.")
    data object NotFound : TerminalMacroValidationError("Macro could not be found.")
    data class UnsupportedSchemaVersion(val version: Int) :
        TerminalMacroValidationError("Unsupported macro catalog schema version $version.")
}

/**
 * One user-configurable or built-in non-secret terminal command macro.
 *
 * Uses deterministic IDs and separate content (`updatedAtEpochMs`) vs display-order
 * (`orderUpdatedAtEpochMs`) timestamps for conflict-free LWW backup & sync merging.
 */
@Serializable
data class TerminalMacro(
    val id: String,
    val label: String,
    val sequence: String,
    val sendEnter: Boolean = false,
    val updatedAtEpochMs: Long = 0L,
    val sortOrder: Int = 0,
    val orderUpdatedAtEpochMs: Long = 0L,
) {
    val effectiveSequence: String
        get() = if (!sendEnter || sequence.endsWith("\r") || sequence.endsWith("\n")) {
            sequence
        } else {
            "$sequence\r"
        }
}

/** Versioned serializable snapshot of non-secret terminal macros. */
@Serializable
data class TerminalMacroCatalogSnapshot(
    val schemaVersion: Int = TerminalMacroLimits.SCHEMA_VERSION,
    val updatedAtEpochMs: Long = 0L,
    val macros: List<TerminalMacro> = emptyList(),
)

/**
 * Shared validator for terminal macros and profile/macro sync schema guards.
 *
 * Rejects obvious credential literals, cookies, authorization headers, PEM blocks,
 * and scoped PocketAgent / third-party API tokens so local macro validation and
 * encrypted backup/sync enforce identical zero-secret rules.
 */
object TerminalMacroValidator {
    private val idRegex = Regex("^[A-Za-z0-9._-]{1,${TerminalMacroLimits.MAX_ID_LENGTH}}$")

    private val secretPrefixes = listOf(
        "pah_", "pam_", "pan_", "phm_", "pax_", "pab_", "pad_",
        "sk-", "ghp_", "gho_", "ghu_", "ghs_", "xoxb-", "xoxp-", "akia",
    )

    private val secretAssignments = listOf(
        "pocketagent_auth_token",
        "anthropic_api_key",
        "openai_api_key",
        "gemini_api_key",
        "password=",
        "passwd=",
        "api_key=",
        "apikey=",
        "secret=",
        "access_token=",
    )

    private val secretSubstrings = listOf(
        "-----begin ",
        "bearer ",
        "pocketagent_sid=",
        "pocketagent_hub_sid=",
        "set-cookie:",
        "cookie:",
        "authorization:",
    )

    private val jwtLikeRegex = Regex("\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b")
    private val tokenSplitRegex = Regex("[\\s=:\"'(),;]+")

    fun isValidId(id: String): Boolean {
        if (id.isEmpty() || id.length > TerminalMacroLimits.MAX_ID_LENGTH || id.contains("..")) {
            return false
        }
        return idRegex.matches(id)
    }

    fun looksLikeSecret(text: String): Boolean {
        val lower = text.lowercase()
        for (needle in secretSubstrings) {
            if (lower.contains(needle)) return true
        }
        for (assignment in secretAssignments) {
            if (lower.contains(assignment)) return true
        }
        if (jwtLikeRegex.containsMatchIn(text)) return true

        for (token in text.split(tokenSplitRegex)) {
            if (token.isEmpty()) continue
            val tLower = token.lowercase()
            for (prefix in secretPrefixes) {
                val minLen = if (prefix.startsWith("pa")) 12 else 16
                if (tLower.startsWith(prefix) && token.length >= minLen) {
                    return true
                }
            }
        }
        return false
    }

    @Throws(TerminalMacroValidationError::class)
    fun validateLabel(raw: String): String {
        val sb = StringBuilder()
        var lastWasSpace = true
        var i = 0
        while (i < raw.length) {
            val cp = raw.codePointAt(i)
            val charCount = Character.charCount(cp)
            i += charCount
            if (cp == 0 || Character.isISOControl(cp) || cp in 0xD800..0xDFFF) {
                continue
            }
            if (Character.isWhitespace(cp)) {
                if (!lastWasSpace) {
                    sb.append(' ')
                    lastWasSpace = true
                }
                continue
            }
            sb.appendCodePoint(cp)
            lastWasSpace = false
        }
        val cleaned = sb.toString().trim()
        if (cleaned.isEmpty()) throw TerminalMacroValidationError.EmptyLabel
        if (cleaned.codePointCount(0, cleaned.length) > TerminalMacroLimits.MAX_LABEL_LENGTH) {
            throw TerminalMacroValidationError.LabelTooLong
        }
        if (looksLikeSecret(cleaned)) throw TerminalMacroValidationError.SecretLikeContent
        return cleaned
    }

    @Throws(TerminalMacroValidationError::class)
    fun validateSequence(raw: String): String {
        if (raw.isEmpty() || raw.contains('\u0000')) {
            throw TerminalMacroValidationError.EmptySequence
        }
        if (raw.toByteArray(Charsets.UTF_8).size > TerminalMacroLimits.MAX_SEQUENCE_BYTES) {
            throw TerminalMacroValidationError.SequenceTooLong
        }
        if (looksLikeSecret(raw)) {
            throw TerminalMacroValidationError.SecretLikeContent
        }
        return raw
    }
}

/** Persistence seam for [TerminalMacroStore]. */
interface TerminalMacroPersistence {
    fun load(): ByteArray?
    fun save(data: ByteArray)
}

class InMemoryTerminalMacroPersistence(initialData: ByteArray? = null) : TerminalMacroPersistence {
    private val lock = Any()
    private var storage: ByteArray? = initialData?.copyOf()

    override fun load(): ByteArray? = synchronized(lock) { storage?.copyOf() }

    override fun save(data: ByteArray) {
        synchronized(lock) {
            storage = data.copyOf()
        }
    }
}

/**
 * Minimal catalog provider interface consumed by encrypted profile/macro backup & sync
 * so future terminal UI batches (PA-388) can share or replace the store cleanly.
 */
interface TerminalMacroCatalogProvider {
    val macros: List<TerminalMacro>
    var onMacrosDeleted: ((ids: List<String>, deletedAtEpochMs: Long) -> Unit)?
    fun exportSnapshot(): TerminalMacroCatalogSnapshot
    fun importSnapshot(snapshot: TerminalMacroCatalogSnapshot)
}

/**
 * Thread-safe, pure-JVM store for non-secret terminal command macros with deterministic
 * IDs and versioned snapshots.
 */
class TerminalMacroStore(
    private val persistence: TerminalMacroPersistence = InMemoryTerminalMacroPersistence(),
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) : TerminalMacroCatalogProvider {

    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private val _macros: MutableStateFlow<List<TerminalMacro>>
    val state: StateFlow<List<TerminalMacro>>

    @Volatile
    var lastUpdatedAtEpochMs: Long = 1L
        private set

    override var onMacrosDeleted: ((ids: List<String>, deletedAtEpochMs: Long) -> Unit)? = null

    init {
        val loaded = loadPersisted()
        _macros = MutableStateFlow(loaded.first)
        lastUpdatedAtEpochMs = loaded.second
        state = _macros.asStateFlow()
    }

    override val macros: List<TerminalMacro>
        get() = _macros.value

    @Throws(TerminalMacroValidationError::class)
    fun add(
        label: String,
        sequence: String,
        sendEnter: Boolean = true,
        id: String? = null,
    ): TerminalMacro = synchronized(lock) {
        val current = _macros.value
        if (current.size >= TerminalMacroLimits.MAX_MACROS) {
            throw TerminalMacroValidationError.MaxMacrosReached
        }
        val cleanLabel = TerminalMacroValidator.validateLabel(label)
        val cleanSequence = TerminalMacroValidator.validateSequence(sequence)
        val resolvedId = id ?: "custom.${UUID.randomUUID().toString().lowercase()}"
        if (!TerminalMacroValidator.isValidId(resolvedId)) {
            throw TerminalMacroValidationError.InvalidId
        }
        val now = clockMs()
        val nextOrder = (current.maxOfOrNull { it.sortOrder } ?: -1) + 1
        val created = TerminalMacro(
            id = resolvedId,
            label = cleanLabel,
            sequence = cleanSequence,
            sendEnter = sendEnter,
            updatedAtEpochMs = now,
            sortOrder = nextOrder,
            orderUpdatedAtEpochMs = now,
        )
        val next = current.filterNot { it.id == resolvedId } + created
        commitLocked(next, now)
        created
    }

    @Throws(TerminalMacroValidationError::class)
    fun update(
        id: String,
        label: String,
        sequence: String,
        sendEnter: Boolean,
    ): TerminalMacro = synchronized(lock) {
        val current = _macros.value
        val index = current.indexOfFirst { it.id == id }
        if (index < 0) throw TerminalMacroValidationError.NotFound
        val cleanLabel = TerminalMacroValidator.validateLabel(label)
        val cleanSequence = TerminalMacroValidator.validateSequence(sequence)
        val existing = current[index]
        val now = clockMs()
        val updated = existing.copy(
            label = cleanLabel,
            sequence = cleanSequence,
            sendEnter = sendEnter,
            updatedAtEpochMs = now,
        )
        val next = current.toMutableList().apply { this[index] = updated }
        commitLocked(next, now)
        updated
    }

    fun delete(id: String): Boolean {
        val deletedAt: Long
        val removed = synchronized(lock) {
            val current = _macros.value
            if (current.none { it.id == id }) return false
            deletedAt = clockMs()
            val next = current.filterNot { it.id == id }
            commitLocked(next, deletedAt)
            true
        }
        if (removed) {
            onMacrosDeleted?.invoke(listOf(id), deletedAt)
        }
        return removed
    }

    fun move(fromIndex: Int, toIndex: Int) = synchronized(lock) {
        val current = _macros.value
        if (fromIndex !in current.indices || toIndex !in current.indices || fromIndex == toIndex) {
            return@synchronized
        }
        val now = clockMs()
        val mutable = current.toMutableList()
        val moved = mutable.removeAt(fromIndex)
        mutable.add(toIndex, moved)
        val reindexed = mutable.mapIndexed { idx, item ->
            item.copy(sortOrder = idx, orderUpdatedAtEpochMs = now)
        }
        commitLocked(reindexed, now)
    }

    fun resetToDefaults() {
        val removedIds: List<String>
        val now: Long
        synchronized(lock) {
            now = clockMs()
            val defaultIds = DEFAULT_MACROS.map { it.id }.toSet()
            removedIds = _macros.value.map { it.id }.filter { it !in defaultIds }
            val defaults = DEFAULT_MACROS.mapIndexed { idx, item ->
                item.copy(
                    updatedAtEpochMs = now,
                    sortOrder = idx,
                    orderUpdatedAtEpochMs = now,
                )
            }
            commitLocked(defaults, now)
        }
        if (removedIds.isNotEmpty()) {
            onMacrosDeleted?.invoke(removedIds, now)
        }
    }

    override fun exportSnapshot(): TerminalMacroCatalogSnapshot = synchronized(lock) {
        TerminalMacroCatalogSnapshot(
            schemaVersion = TerminalMacroLimits.SCHEMA_VERSION,
            updatedAtEpochMs = lastUpdatedAtEpochMs,
            macros = _macros.value,
        )
    }

    @Throws(TerminalMacroValidationError::class)
    override fun importSnapshot(snapshot: TerminalMacroCatalogSnapshot) = synchronized(lock) {
        if (snapshot.schemaVersion != TerminalMacroLimits.SCHEMA_VERSION) {
            throw TerminalMacroValidationError.UnsupportedSchemaVersion(snapshot.schemaVersion)
        }
        val validated = ArrayList<TerminalMacro>(snapshot.macros.size)
        val seenIds = HashSet<String>()
        for (entry in snapshot.macros) {
            if (validated.size >= TerminalMacroLimits.MAX_MACROS) {
                throw TerminalMacroValidationError.MaxMacrosReached
            }
            if (!TerminalMacroValidator.isValidId(entry.id)) {
                throw TerminalMacroValidationError.InvalidId
            }
            if (!seenIds.add(entry.id)) continue
            val cleanLabel = TerminalMacroValidator.validateLabel(entry.label)
            val cleanSequence = TerminalMacroValidator.validateSequence(entry.sequence)
            validated.add(
                TerminalMacro(
                    id = entry.id,
                    label = cleanLabel,
                    sequence = cleanSequence,
                    sendEnter = entry.sendEnter,
                    updatedAtEpochMs = entry.updatedAtEpochMs.coerceAtLeast(0L),
                    sortOrder = entry.sortOrder.coerceAtLeast(0),
                    orderUpdatedAtEpochMs = entry.orderUpdatedAtEpochMs.coerceAtLeast(0L),
                ),
            )
        }
        val needsLegacyOrder = validated.size > 1 &&
            validated.all { it.sortOrder == 0 && it.orderUpdatedAtEpochMs == 0L }
        val normalized = if (needsLegacyOrder) {
            validated.mapIndexed { idx, item -> item.copy(sortOrder = idx) }
        } else {
            validated
        }
        commitLocked(normalized, maxOf(snapshot.updatedAtEpochMs, clockMs()))
    }

    private fun commitLocked(next: List<TerminalMacro>, updatedAtMs: Long) {
        _macros.value = next
        lastUpdatedAtEpochMs = updatedAtMs
        val snapshot = TerminalMacroCatalogSnapshot(
            schemaVersion = TerminalMacroLimits.SCHEMA_VERSION,
            updatedAtEpochMs = updatedAtMs,
            macros = next,
        )
        persistence.save(json.encodeToString(snapshot).toByteArray(Charsets.UTF_8))
    }

    private fun loadPersisted(): Pair<List<TerminalMacro>, Long> {
        val raw = persistence.load() ?: return DEFAULT_MACROS to 1L
        return try {
            val snapshot = json.decodeFromString<TerminalMacroCatalogSnapshot>(raw.toString(Charsets.UTF_8))
            if (snapshot.schemaVersion != TerminalMacroLimits.SCHEMA_VERSION) {
                return DEFAULT_MACROS to 1L
            }
            val valid = sanitizeLoadedMacros(snapshot.macros)
            valid to snapshot.updatedAtEpochMs.coerceAtLeast(1L)
        } catch (_: Exception) {
            DEFAULT_MACROS to 1L
        }
    }

    private fun sanitizeLoadedMacros(raw: List<TerminalMacro>): List<TerminalMacro> {
        val valid = ArrayList<TerminalMacro>()
        val seen = HashSet<String>()
        for (item in raw) {
            if (valid.size >= TerminalMacroLimits.MAX_MACROS) break
            if (!TerminalMacroValidator.isValidId(item.id) || !seen.add(item.id)) continue
            val cleanLabel = try {
                TerminalMacroValidator.validateLabel(item.label)
            } catch (_: TerminalMacroValidationError) {
                continue
            }
            val cleanSeq = try {
                TerminalMacroValidator.validateSequence(item.sequence)
            } catch (_: TerminalMacroValidationError) {
                continue
            }
            valid.add(
                item.copy(
                    label = cleanLabel,
                    sequence = cleanSeq,
                    updatedAtEpochMs = item.updatedAtEpochMs.coerceAtLeast(0L),
                    sortOrder = item.sortOrder.coerceAtLeast(0),
                    orderUpdatedAtEpochMs = item.orderUpdatedAtEpochMs.coerceAtLeast(0L),
                ),
            )
        }
        val needsLegacyOrder = valid.size > 1 &&
            valid.all { it.sortOrder == 0 && it.orderUpdatedAtEpochMs == 0L }
        return if (needsLegacyOrder) {
            valid.mapIndexed { idx, item -> item.copy(sortOrder = idx) }
        } else {
            valid
        }
    }

    companion object {
        val DEFAULT_MACROS: List<TerminalMacro> = listOf(
            TerminalMacro(
                id = "default.git-status",
                label = "git status",
                sequence = "git status",
                sendEnter = true,
                updatedAtEpochMs = 1L,
                sortOrder = 0,
                orderUpdatedAtEpochMs = 1L,
            ),
            TerminalMacro(
                id = "default.git-diff",
                label = "git diff",
                sequence = "git diff",
                sendEnter = true,
                updatedAtEpochMs = 1L,
                sortOrder = 1,
                orderUpdatedAtEpochMs = 1L,
            ),
            TerminalMacro(
                id = "default.tmux-ls",
                label = "tmux ls",
                sequence = "tmux ls",
                sendEnter = true,
                updatedAtEpochMs = 1L,
                sortOrder = 2,
                orderUpdatedAtEpochMs = 1L,
            ),
            TerminalMacro(
                id = "default.tmux-copy-mode",
                label = "Ctrl+B [",
                sequence = "\u0002[",
                sendEnter = false,
                updatedAtEpochMs = 1L,
                sortOrder = 3,
                orderUpdatedAtEpochMs = 1L,
            ),
            TerminalMacro(
                id = "default.ctrl-c",
                label = "Ctrl+C",
                sequence = "\u0003",
                sendEnter = false,
                updatedAtEpochMs = 1L,
                sortOrder = 4,
                orderUpdatedAtEpochMs = 1L,
            ),
        )
    }
}
