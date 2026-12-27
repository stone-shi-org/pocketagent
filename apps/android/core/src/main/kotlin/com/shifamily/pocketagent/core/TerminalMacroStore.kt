package com.shifamily.pocketagent.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import java.util.UUID
import kotlin.math.abs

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

    /** Builds the `pocketagent:native-key` payload for dispatching this macro. */
    val nativeKeyPayload: NativeKeyEventPayload
        get() = NativeKeyEventPayload(
            key = "Macro",
            code = "Macro",
            sequence = effectiveSequence,
            source = "macro",
        )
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

    /**
     * Decodes user-friendly escape notation entered in the Edit Macros sheet
     * (`\x02`, `\x03`, `\x1b`, `\e`, `\r`, `\n`, `\t`, `\\`) into raw bytes.
     */
    fun decodeEscapeNotation(input: String): String {
        val out = StringBuilder(input.length)
        var i = 0
        while (i < input.length) {
            val ch = input[i]
            if (ch == '\\' && i + 1 < input.length) {
                when (input[i + 1]) {
                    'r' -> {
                        out.append('\r')
                        i += 2
                        continue
                    }

                    'n' -> {
                        out.append('\n')
                        i += 2
                        continue
                    }

                    't' -> {
                        out.append('\t')
                        i += 2
                        continue
                    }

                    'e' -> {
                        out.append('\u001b')
                        i += 2
                        continue
                    }

                    '\\' -> {
                        out.append('\\')
                        i += 2
                        continue
                    }

                    'x' -> {
                        if (i + 3 < input.length) {
                            val hex = input.substring(i + 2, i + 4)
                            val byte = hex.toIntOrNull(16)
                            if (byte != null && byte in 1..0xFF) {
                                out.append(byte.toChar())
                                i += 4
                                continue
                            }
                        }
                    }
                }
            }
            out.append(ch)
            i += 1
        }
        return out.toString()
    }

    /** Formats raw bytes back into editable escape notation for the Edit Macros sheet. */
    fun formatEscapeNotation(raw: String): String {
        val out = StringBuilder(raw.length)
        var i = 0
        while (i < raw.length) {
            val cp = raw.codePointAt(i)
            val charCount = Character.charCount(cp)
            when (cp) {
                0x09 -> out.append("\\t")
                0x0A -> out.append("\\n")
                0x0D -> out.append("\\r")
                0x1B -> out.append("\\x1b")
                0x5C -> out.append("\\\\")
                in 0x01..0x1F, 0x7F -> out.append(String.format(java.util.Locale.US, "\\x%02x", cp))
                else -> out.appendCodePoint(cp)
            }
            i += charCount
        }
        return out.toString()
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

// ---- Touch Trackpad Mode, Eligibility & Delta Quantizer (PA-388) ----

/** Operating mode for one-finger PTY Touch Trackpad slides. */
enum class TerminalTrackpadScrollMode(val wireValue: String, val shortLabel: String) {
    /** One-finger slides send discrete VT100 arrow sequences (`\x1b[A/B/C/D`). */
    ARROWS("arrows", "Arrows"),

    /** One-finger vertical slides send discrete tmux/pager scroll steps (`\x1b[5~` / `\x1b[6~`). */
    TMUX_SCROLL("tmux-scroll", "Scroll");

    companion object {
        fun fromWire(raw: String?): TerminalTrackpadScrollMode? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/** Validated `setTerminalTrackpadMode` JS -> Kotlin bridge request. */
data class TerminalTrackpadModeRequest(
    val enabled: Boolean,
    val mode: TerminalTrackpadScrollMode = TerminalTrackpadScrollMode.ARROWS,
)

/** Strict allowlist validator for `setTerminalTrackpadMode` bridge requests. */
object TerminalTrackpadModeValidator {
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf("type", "enabled", "mode")

    @Throws(BridgeMessageError::class)
    fun decode(obj: JsonObject): TerminalTrackpadModeRequest {
        for (key in obj.keys.sorted()) {
            if (key !in ALLOWED_TOP_LEVEL_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }
        val enabledPrimitive = obj["enabled"] as? JsonPrimitive
            ?: throw BridgeMessageError.InvalidField("enabled")
        if (enabledPrimitive.isString) {
            throw BridgeMessageError.InvalidField("enabled")
        }
        val enabled = enabledPrimitive.booleanOrNull
            ?: throw BridgeMessageError.InvalidField("enabled")

        val modeElement = obj["mode"]
        val mode = if (modeElement == null || modeElement is JsonNull) {
            TerminalTrackpadScrollMode.ARROWS
        } else {
            val modePrimitive = modeElement as? JsonPrimitive
                ?: throw BridgeMessageError.InvalidField("mode")
            if (!modePrimitive.isString) {
                throw BridgeMessageError.InvalidField("mode")
            }
            TerminalTrackpadScrollMode.fromWire(modePrimitive.contentOrNull)
                ?: throw BridgeMessageError.InvalidField("mode")
        }
        return TerminalTrackpadModeRequest(enabled = enabled, mode = mode)
    }
}

/** Discrete terminal key step emitted by [TerminalTrackpadQuantizer]. */
enum class TerminalTrackpadStep(
    val sequence: String,
    val keyName: String,
) {
    UP("\u001b[A", "ArrowUp"),
    DOWN("\u001b[B", "ArrowDown"),
    LEFT("\u001b[D", "ArrowLeft"),
    RIGHT("\u001b[C", "ArrowRight"),
    SCROLL_UP("\u001b[5~", "PageUp"),
    SCROLL_DOWN("\u001b[6~", "PageDown");

    val nativeKeyPayload: NativeKeyEventPayload
        get() = NativeKeyEventPayload(
            key = keyName,
            code = keyName,
            sequence = sequence,
            source = "trackpad",
        )
}

/**
 * Pure-JVM eligibility policy ensuring 1-finger PTY touch trackpad and macro strip
 * attach strictly on active PTY terminal routes and are NEVER active on Notes, Ink,
 * structured/Pocket Agent Chat, `/code/`, modals, off-origin pages, or App Lock.
 */
object TerminalTrackpadEligibilityPolicy {
    fun shouldEnableTerminalControls(
        isLocked: Boolean,
        hasActiveServer: Boolean,
        hasLoadError: Boolean,
        hasNativeModal: Boolean,
        isTerminalFocused: Boolean,
        navRouteKind: NativeNavRouteKind,
        currentUrl: String?,
        originGuard: OriginGuard?,
    ): Boolean {
        if (!AppLockPolicy.allowsTerminalTrackpad(isLocked = isLocked)) return false
        return TerminalPinchEligibilityPolicy.shouldEnablePinch(
            isLocked = isLocked,
            hasActiveServer = hasActiveServer,
            hasLoadError = hasLoadError,
            hasNativeModal = hasNativeModal,
            isTerminalFocused = isTerminalFocused,
            navRouteKind = navRouteKind,
            currentUrl = currentUrl,
            originGuard = originGuard,
        )
    }
}

/**
 * Quantizes continuous 1-finger touch-drag deltas (in dp) into discrete VT100 arrow
 * or tmux scroll steps with bounded per-update emission and sub-step residual tracking.
 */
class TerminalTrackpadQuantizer(
    arrowStepDp: Double = 18.0,
    scrollStepDp: Double = 30.0,
    maxStepsPerUpdate: Int = 8,
) {
    val arrowStepDp: Double = maxOf(4.0, arrowStepDp)
    val scrollStepDp: Double = maxOf(6.0, scrollStepDp)
    val maxStepsPerUpdate: Int = maxOf(1, maxStepsPerUpdate)

    var mode: TerminalTrackpadScrollMode = TerminalTrackpadScrollMode.ARROWS
        private set

    var isActive: Boolean = false
        private set

    private var residualX: Double = 0.0
    private var residualY: Double = 0.0

    fun begin(mode: TerminalTrackpadScrollMode = TerminalTrackpadScrollMode.ARROWS) {
        this.mode = mode
        this.isActive = true
        this.residualX = 0.0
        this.residualY = 0.0
    }

    fun setMode(mode: TerminalTrackpadScrollMode) {
        if (this.mode == mode) return
        this.mode = mode
        this.residualX = 0.0
        this.residualY = 0.0
    }

    /**
     * Consumes incremental pan translation (`deltaX`, `deltaY` in dp) and returns
     * discrete terminal steps. Rejects non-finite deltas safely.
     */
    fun update(deltaX: Double, deltaY: Double): List<TerminalTrackpadStep> {
        if (!isActive || !deltaX.isFinite() || !deltaY.isFinite()) return emptyList()

        val steps = ArrayList<TerminalTrackpadStep>()
        when (mode) {
            TerminalTrackpadScrollMode.ARROWS -> {
                residualX += deltaX
                residualY += deltaY

                while (steps.size < maxStepsPerUpdate) {
                    val absX = abs(residualX)
                    val absY = abs(residualY)
                    if (absX < arrowStepDp && absY < arrowStepDp) break

                    if (absX >= absY) {
                        if (residualX >= arrowStepDp) {
                            residualX -= arrowStepDp
                            steps.add(TerminalTrackpadStep.RIGHT)
                        } else if (residualX <= -arrowStepDp) {
                            residualX += arrowStepDp
                            steps.add(TerminalTrackpadStep.LEFT)
                        }
                    } else {
                        if (residualY >= arrowStepDp) {
                            residualY -= arrowStepDp
                            steps.add(TerminalTrackpadStep.DOWN)
                        } else if (residualY <= -arrowStepDp) {
                            residualY += arrowStepDp
                            steps.add(TerminalTrackpadStep.UP)
                        }
                    }
                }

                val maxResidual = arrowStepDp * maxStepsPerUpdate.toDouble()
                residualX = residualX.coerceIn(-maxResidual, maxResidual)
                residualY = residualY.coerceIn(-maxResidual, maxResidual)
            }

            TerminalTrackpadScrollMode.TMUX_SCROLL -> {
                residualY += deltaY
                while (steps.size < maxStepsPerUpdate) {
                    if (residualY >= scrollStepDp) {
                        // Dragging down reveals older scrollback (PageUp).
                        residualY -= scrollStepDp
                        steps.add(TerminalTrackpadStep.SCROLL_UP)
                    } else if (residualY <= -scrollStepDp) {
                        // Dragging up advances toward newer output (PageDown).
                        residualY += scrollStepDp
                        steps.add(TerminalTrackpadStep.SCROLL_DOWN)
                    } else {
                        break
                    }
                }
                val maxResidual = scrollStepDp * maxStepsPerUpdate.toDouble()
                residualY = residualY.coerceIn(-maxResidual, maxResidual)
            }
        }
        return steps
    }

    fun end() {
        isActive = false
        residualX = 0.0
        residualY = 0.0
    }
}

/** Quick-key definition for Foldable Tabletop Mode bottom terminal keybar (PA-388). */
data class TerminalQuickKeySpec(
    val id: String,
    val label: String,
    val accessibilityLabel: String,
    val payload: NativeKeyEventPayload,
)

object TerminalQuickKeyCatalog {
    val defaultKeys: List<TerminalQuickKeySpec> = listOf(
        TerminalQuickKeySpec(
            id = "esc",
            label = "Esc",
            accessibilityLabel = "Escape",
            payload = NativeKeyEventPayload(key = "Escape", code = "Escape", sequence = "\u001b", source = "quickbar"),
        ),
        TerminalQuickKeySpec(
            id = "tab",
            label = "Tab",
            accessibilityLabel = "Tab",
            payload = NativeKeyEventPayload(key = "Tab", code = "Tab", sequence = "\t", source = "quickbar"),
        ),
        TerminalQuickKeySpec(
            id = "ctrl-c",
            label = "^C",
            accessibilityLabel = "Ctrl+C",
            payload = NativeKeyEventPayload(key = "c", code = "KeyC", ctrlKey = true, sequence = "\u0003", source = "quickbar"),
        ),
        TerminalQuickKeySpec(
            id = "ctrl-d",
            label = "^D",
            accessibilityLabel = "Ctrl+D",
            payload = NativeKeyEventPayload(key = "d", code = "KeyD", ctrlKey = true, sequence = "\u0004", source = "quickbar"),
        ),
        TerminalQuickKeySpec(
            id = "ctrl-z",
            label = "^Z",
            accessibilityLabel = "Ctrl+Z",
            payload = NativeKeyEventPayload(key = "z", code = "KeyZ", ctrlKey = true, sequence = "\u001a", source = "quickbar"),
        ),
        TerminalQuickKeySpec(
            id = "ctrl-b",
            label = "^B",
            accessibilityLabel = "Ctrl+B",
            payload = NativeKeyEventPayload(key = "b", code = "KeyB", ctrlKey = true, sequence = "\u0002", source = "quickbar"),
        ),
        TerminalQuickKeySpec(
            id = "arrow-left",
            label = "←",
            accessibilityLabel = "Left Arrow",
            payload = TerminalTrackpadStep.LEFT.nativeKeyPayload.copy(source = "quickbar"),
        ),
        TerminalQuickKeySpec(
            id = "arrow-down",
            label = "↓",
            accessibilityLabel = "Down Arrow",
            payload = TerminalTrackpadStep.DOWN.nativeKeyPayload.copy(source = "quickbar"),
        ),
        TerminalQuickKeySpec(
            id = "arrow-up",
            label = "↑",
            accessibilityLabel = "Up Arrow",
            payload = TerminalTrackpadStep.UP.nativeKeyPayload.copy(source = "quickbar"),
        ),
        TerminalQuickKeySpec(
            id = "arrow-right",
            label = "→",
            accessibilityLabel = "Right Arrow",
            payload = TerminalTrackpadStep.RIGHT.nativeKeyPayload.copy(source = "quickbar"),
        ),
        TerminalQuickKeySpec(
            id = "enter",
            label = "⏎",
            accessibilityLabel = "Enter",
            payload = NativeKeyEventPayload(key = "Enter", code = "Enter", sequence = "\r", source = "quickbar"),
        ),
    )
}
