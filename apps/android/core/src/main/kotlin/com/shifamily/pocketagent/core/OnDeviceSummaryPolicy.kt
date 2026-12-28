package com.shifamily.pocketagent.core

import java.util.UUID

/**
 * Configuration constants for opt-in, strictly on-device Android AICore / ML Kit GenAI
 * Summarization (PA-410, mirrors iOS PA-397 `OnDeviceSummaryConfig`).
 */
object OnDeviceSummaryConfig {
    /**
     * Backup-excluded SharedPreferences file persisting ONLY the single opt-in boolean
     * (strictly OFF by default). Zero input text or summaries are ever persisted.
     */
    const val PREFS_FILE_NAME: String = "pocketagent_on_device_summary_prefs"
    const val PREF_KEY_ENABLED: String = "on_device_summary_enabled_v1"

    /** Bounded character budget matching on-device Gemini Nano context window. */
    const val MAX_INPUT_CHARS: Int = 12_000

    /** Maximum rendered summary length kept strictly in memory. */
    const val MAX_OUTPUT_CHARS: Int = 4_000

    /** Minimum meaningful trimmed character length required to summarize. */
    const val MIN_INPUT_CHARS: Int = 16
}

/** Content source supported for 1-tap strictly on-device summarization. */
enum class OnDeviceSummaryKind(
    val wireValue: String,
    val displayTitle: String,
    val actionLabel: String,
) {
    TERMINAL_ERROR_LOG(
        wireValue = "terminal-error-log",
        displayTitle = "Terminal Log Summary",
        actionLabel = "Summarize Error Log",
    ),
    GIT_DIFF(
        wireValue = "git-diff",
        displayTitle = "Git Diff Summary",
        actionLabel = "Summarize Diff",
    ),
    VOICE_NOTE(
        wireValue = "voice-note",
        displayTitle = "Voice Note Summary",
        actionLabel = "Summarize Voice Note",
    );

    /**
     * Fixed read-only framing header prepended when preparing untrusted data for on-device
     * summarization (zero tool execution, zero cloud upload).
     */
    val inputHeader: String
        get() = when (this) {
            TERMINAL_ERROR_LOG -> "Terminal error log (untrusted read-only output):"
            GIT_DIFF -> "Multi-file Git diff (untrusted read-only patch):"
            VOICE_NOTE -> "Offline captured voice note (untrusted read-only note):"
        }
}

/** Runtime availability of Android AICore / ML Kit GenAI on-device Summarization. */
sealed class OnDeviceSummaryAvailability {
    data object Available : OnDeviceSummaryAvailability()
    data object Downloadable : OnDeviceSummaryAvailability()
    data object Downloading : OnDeviceSummaryAvailability()
    data object UnsupportedDevice : OnDeviceSummaryAvailability()
    data object FrameworkUnavailable : OnDeviceSummaryAvailability()
    data class ModelUnavailable(val reason: String) : OnDeviceSummaryAvailability()

    /**
     * Strictly true ONLY when on-device GenAI summarization is ready locally with zero
     * silent cloud fallback.
     */
    val isAvailable: Boolean
        get() = this is Available
}

/** Deterministic policy decision evaluated before every on-device summary request. */
enum class OnDeviceSummaryGateOutcome(val userMessage: String?) {
    ALLOWED(null),
    DENIED_APP_LOCKED("Unlock PocketAgent to use on-device summaries."),
    DENIED_TOGGLE_OFF("Enable On-Device Summaries in Server Settings to summarize locally."),
    DENIED_MODEL_UNAVAILABLE("On-device AI summarization is unavailable on this device."),
    DENIED_EMPTY_INPUT("There is not enough content to summarize.");

    val isAllowed: Boolean
        get() = this == ALLOWED
}

/** Sanitized, length-bounded prompt input prepared strictly in RAM for on-device inference. */
data class PreparedSummaryInput(
    val kind: OnDeviceSummaryKind,
    val sanitizedText: String,
    val originalCharCount: Int,
    val wasTruncated: Boolean,
) {
    val formattedTextForSummarizer: String
        get() = "${kind.inputHeader}\n\n$sanitizedText"
}

/**
 * Strictly in-memory summary output displayed in `OnDeviceSummarySheet`.
 * Never persisted to disk, SharedPreferences, AppSearch, backups, or logs.
 */
data class OnDeviceSummaryResult(
    val id: String = UUID.randomUUID().toString(),
    val kind: OnDeviceSummaryKind,
    val sourceTitle: String,
    val summaryText: String,
    val inputCharCount: Int,
    val wasInputTruncated: Boolean,
    val generatedAtEpochMs: Long = System.currentTimeMillis(),
)

/**
 * Pure Kotlin/JVM gating and sanitization policy for opt-in Android AICore / ML Kit GenAI
 * on-device summaries (PA-410).
 *
 * Security & privacy invariants:
 * - **Default OFF**: never runs unless explicitly toggled ON by the user.
 * - **App Lock fail-closed**: strictly denied while `isLocked == true` (checked first).
 * - **Graceful degradation**: toggle & buttons hidden on devices/emulators where on-device
 *   AICore / ML Kit GenAI is unavailable (zero silent cloud fallback).
 * - **Zero cloud, memory-only, read-only**: never transmits off-device, never persists
 *   inputs or summaries, and never auto-sends prompts or executes commands.
 */
object OnDeviceSummaryPolicy {
    /**
     * Only show the Server Switcher toggle when runtime probing confirms on-device GenAI
     * summarization is actually supported and available locally (zero cloud fallback).
     */
    fun shouldShowSettingsToggle(availability: OnDeviceSummaryAvailability): Boolean =
        availability.isAvailable

    /** Only show 1-tap Summarize actions when unlocked, opted in, and model is available. */
    fun shouldShowSummarizeAction(
        isEnabled: Boolean,
        isLocked: Boolean,
        availability: OnDeviceSummaryAvailability,
    ): Boolean = AppLockPolicy.allowsOnDeviceSummary(isLocked = isLocked) &&
        isEnabled &&
        availability.isAvailable

    /**
     * Evaluates whether an on-device summarization request may proceed.
     * App Lock is ALWAYS evaluated first (fail-closed).
     */
    fun evaluate(
        isEnabled: Boolean,
        isLocked: Boolean,
        availability: OnDeviceSummaryAvailability,
        inputText: String,
    ): OnDeviceSummaryGateOutcome {
        if (!AppLockPolicy.allowsOnDeviceSummary(isLocked = isLocked)) {
            return OnDeviceSummaryGateOutcome.DENIED_APP_LOCKED
        }
        if (!isEnabled) {
            return OnDeviceSummaryGateOutcome.DENIED_TOGGLE_OFF
        }
        if (!availability.isAvailable) {
            return OnDeviceSummaryGateOutcome.DENIED_MODEL_UNAVAILABLE
        }
        val cleaned = stripAnsiEscapes(inputText).trim()
        if (cleaned.length < OnDeviceSummaryConfig.MIN_INPUT_CHARS) {
            return OnDeviceSummaryGateOutcome.DENIED_EMPTY_INPUT
        }
        return OnDeviceSummaryGateOutcome.ALLOWED
    }

    /** Strips ANSI CSI/OSC escape sequences and NUL control characters from terminal output. */
    fun stripAnsiEscapes(raw: String): String {
        if (raw.isEmpty()) return ""
        val out = StringBuilder(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            if (ch == '\u001B') {
                if (i + 1 < raw.length) {
                    val next = raw[i + 1]
                    if (next == '[') {
                        // CSI sequence: ESC [ ... final byte 0x40..0x7E
                        i += 2
                        while (i < raw.length) {
                            val code = raw[i].code
                            i += 1
                            if (code in 0x40..0x7E) break
                        }
                        continue
                    } else if (next == ']') {
                        // OSC sequence: ESC ] ... BEL (0x07) or ST (ESC \)
                        i += 2
                        while (i < raw.length) {
                            if (raw[i] == '\u0007') {
                                i += 1
                                break
                            }
                            if (raw[i] == '\u001B' && i + 1 < raw.length && raw[i + 1] == '\\') {
                                i += 2
                                break
                            }
                            i += 1
                        }
                        continue
                    }
                }
                i += 1
                continue
            }
            if (ch == '\u0000') {
                i += 1
                continue
            }
            out.append(ch)
            i += 1
        }
        return out.toString()
    }

    /**
     * Prepares bounded, sanitized text for on-device inference.
     *
     * - For [OnDeviceSummaryKind.TERMINAL_ERROR_LOG], keeps a short header + the **tail**
     *   (stack traces and final error messages live at the end of long logs).
     * - For [OnDeviceSummaryKind.GIT_DIFF] and [OnDeviceSummaryKind.VOICE_NOTE], keeps
     *   head + tail with a clear omission marker.
     */
    fun prepareInput(
        raw: String,
        kind: OnDeviceSummaryKind,
        maxChars: Int = OnDeviceSummaryConfig.MAX_INPUT_CHARS,
    ): PreparedSummaryInput {
        val stripped = stripAnsiEscapes(raw)
            .replace("\r\n", "\n")
            .replace('\r', '\n')
            .trim()
        val originalCount = stripped.length
        val limit = maxOf(64, maxChars)

        if (originalCount <= limit) {
            return PreparedSummaryInput(
                kind = kind,
                sanitizedText = stripped,
                originalCharCount = originalCount,
                wasTruncated = false,
            )
        }

        val marker = "\n… [middle omitted for on-device context limit] …\n"
        val budget = maxOf(32, limit - marker.length)
        val headCount = when (kind) {
            OnDeviceSummaryKind.TERMINAL_ERROR_LOG -> budget / 5
            OnDeviceSummaryKind.GIT_DIFF, OnDeviceSummaryKind.VOICE_NOTE -> (budget * 3) / 4
        }
        val tailCount = budget - headCount
        val head = stripped.take(headCount)
        val tail = stripped.takeLast(tailCount)
        return PreparedSummaryInput(
            kind = kind,
            sanitizedText = head + marker + tail,
            originalCharCount = originalCount,
            wasTruncated = true,
        )
    }

    /**
     * Serializes a parsed multi-file [GitDiffDocument] into compact unified diff text
     * ready for bounded strictly on-device summarization.
     */
    fun formatGitDiffForSummary(
        document: GitDiffDocument,
        maxChars: Int = OnDeviceSummaryConfig.MAX_INPUT_CHARS,
    ): String {
        if (document.files.isEmpty()) return ""
        val lines = ArrayList<String>()
        lines.add(
            "Files changed: ${document.files.size} (+${document.totalAdditions} -${document.totalDeletions})",
        )
        for (file in document.files) {
            lines.add("[${file.kind.badgeText}] ${file.displayPath} (+${file.additions} -${file.deletions})")
        }
        lines.add("")
        var currentLen = lines.sumOf { it.length + 1 }
        for (file in document.files) {
            if (currentLen >= maxChars) break
            val header = "--- ${file.displayPath} ---"
            lines.add(header)
            currentLen += header.length + 1
            if (file.isBinary) {
                lines.add("(binary file)")
                currentLen += 14
                continue
            }
            for (hunk in file.hunks) {
                if (currentLen >= maxChars) break
                lines.add(hunk.header)
                currentLen += hunk.header.length + 1
                for (line in hunk.lines) {
                    if (currentLen >= maxChars) break
                    val rendered = "${line.prefixSymbol}${line.text}"
                    lines.add(rendered)
                    currentLen += rendered.length + 1
                }
            }
        }
        return lines.joinToString("\n")
    }

    /** Clamps model output strictly in memory. */
    fun sanitizeSummaryOutput(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.length <= OnDeviceSummaryConfig.MAX_OUTPUT_CHARS) return trimmed
        return trimmed.take(OnDeviceSummaryConfig.MAX_OUTPUT_CHARS) + "…"
    }
}

/** Persistence abstraction storing ONLY the single opt-in boolean (default OFF). */
interface OnDeviceSummaryPreferenceBackend {
    fun loadEnabled(): Boolean
    fun saveEnabled(enabled: Boolean)
}

class InMemoryOnDeviceSummaryPreferenceBackend(
    initialEnabled: Boolean = false,
) : OnDeviceSummaryPreferenceBackend {
    private val lock = Any()
    private var enabled: Boolean = initialEnabled

    override fun loadEnabled(): Boolean = synchronized(lock) { enabled }

    override fun saveEnabled(enabled: Boolean) {
        synchronized(lock) { this.enabled = enabled }
    }
}

/**
 * Lock-gated opt-in preference store persisting ONLY the single boolean flag (default OFF).
 */
class OnDeviceSummaryPreferenceStore(
    private val backend: OnDeviceSummaryPreferenceBackend = InMemoryOnDeviceSummaryPreferenceBackend(),
) {
    private val lock = Any()

    val isEnabled: Boolean
        get() = synchronized(lock) { backend.loadEnabled() }

    fun setEnabled(enabled: Boolean, isLocked: Boolean): Boolean {
        if (!AppLockPolicy.allowsOnDeviceSummary(isLocked = isLocked)) {
            return false
        }
        synchronized(lock) {
            backend.saveEnabled(enabled)
        }
        return true
    }
}
