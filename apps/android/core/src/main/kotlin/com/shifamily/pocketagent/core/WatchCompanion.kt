package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.Locale
import java.util.UUID

// ---- Limits, Privacy Bounds & Protocol Constants ----

/**
 * Hard wire limits, Wearable Data Layer paths, and privacy caps shared between
 * the phone (`:app`) and Wear OS companion (`:wear`) via pure-JVM `:core`.
 *
 * Privacy invariant: ONLY counts, reachability, opaque IDs, closed enums, and
 * short sanitized labels ever cross the Wearable Data Layer — NEVER session IDs,
 * URLs, terminal logs, chat transcripts, raw shell commands, file bodies,
 * session cookies, tokens, or Keystore secrets.
 */
object WatchCompanionLimits {
    const val PROTOCOL_VERSION: Int = 1
    const val MAX_ENVELOPE_BYTES: Int = 16 * 1024
    const val MAX_PENDING_APPROVAL_CARDS: Int = 12
    const val MAX_OPAQUE_ID_LENGTH: Int = 128
    const val MAX_SERVER_LABEL_LENGTH: Int = 48
    const val MAX_HOST_LABEL_LENGTH: Int = 48
    const val MAX_COUNT: Int = 999
    const val MAX_VOICE_NOTE_CODE_POINTS: Int = 2_000
    const val MIN_NONCE_LENGTH: Int = 8
    const val MAX_NONCE_LENGTH: Int = 64
    const val MAX_MESSAGE_LENGTH: Int = 120
    const val MAX_EPOCH_SEC: Long = 4_102_444_800L

    /** Maximum age for a wrist Approve/Deny request before the phone rejects it as expired. */
    const val APPROVAL_ACTION_TTL_SECONDS: Long = 120L

    /** Maximum age for a wrist voice capture request before the phone rejects it as expired. */
    const val VOICE_CAPTURE_TTL_SECONDS: Long = 300L

    /** Forward clock-skew tolerance between Watch and phone. */
    const val MAX_CLOCK_SKEW_FORWARD_SECONDS: Long = 30L

    const val MAX_REPLAY_CACHE_ENTRIES: Int = 256
    const val REPLAY_RETENTION_SECONDS: Long = 600L

    // Wearable Data Layer API paths, keys, and capability names
    const val DATA_ITEM_SUMMARY_PATH: String = "/pocketagent/v1/summary"
    const val DATA_ITEM_ENVELOPE_KEY: String = "envelope"
    const val DATA_ITEM_UPDATED_AT_MS_KEY: String = "updatedAtMs"
    const val MESSAGE_PATH_COMMAND: String = "/pocketagent/v1/command"
    const val MESSAGE_PATH_RESPONSE: String = "/pocketagent/v1/response"
    const val CAPABILITY_PHONE: String = "pocketagent_phone"
    const val CAPABILITY_WATCH: String = "pocketagent_watch"
    const val COMPLICATION_SNAPSHOT_FILE_NAME: String = "watch-complication-snapshot.json"

    val ENVELOPE_KEYS: Set<String> = setOf("v", "type", "payload")

    val SUMMARY_PAYLOAD_KEYS: Set<String> = setOf(
        "reachability",
        "serverLabel",
        "pendingApprovalsCount",
        "runningAgentsCount",
        "codingAgentsCount",
        "pocketAgentsCount",
        "onlineHosts",
        "totalHosts",
        "pendingApprovals",
        "updatedAtEpochSec",
    )

    val PENDING_APPROVAL_CARD_KEYS: Set<String> = setOf(
        "approvalId",
        "agentKind",
        "hostLabel",
        "createdAtEpochSec",
    )

    val REQUEST_SYNC_PAYLOAD_KEYS: Set<String> = setOf(
        "requestedAtEpochSec",
    )

    val APPROVAL_DECISION_REQUEST_KEYS: Set<String> = setOf(
        "approvalId",
        "decision",
        "nonce",
        "sentAtEpochSec",
    )

    val APPROVAL_DECISION_RESPONSE_KEYS: Set<String> = setOf(
        "approvalId",
        "nonce",
        "status",
        "message",
    )

    val VOICE_CAPTURE_REQUEST_KEYS: Set<String> = setOf(
        "nonce",
        "destination",
        "text",
        "sentAtEpochSec",
    )

    val VOICE_CAPTURE_RESPONSE_KEYS: Set<String> = setOf(
        "nonce",
        "status",
        "destination",
        "message",
    )
}

// ---- Closed Enums ----

/**
 * Reachability & security posture mirrored from phone to Wear OS watch.
 * Mirrors [WidgetReachability] counts-only privacy rules.
 */
@Serializable
enum class WatchReachability(
    val wireValue: String,
    val shortLabel: String,
) {
    @SerialName("online")
    ONLINE("online", "Online"),

    @SerialName("degraded")
    DEGRADED("degraded", "Partial"),

    @SerialName("offline")
    OFFLINE("offline", "Offline"),

    @SerialName("unauthenticated")
    UNAUTHENTICATED("unauthenticated", "Sign in"),

    @SerialName("unconfigured")
    UNCONFIGURED("unconfigured", "Set up"),

    @SerialName("locked")
    LOCKED("locked", "Locked");

    /** Restricted states MUST hide counts and clear all pending approval cards. */
    val isRestricted: Boolean
        get() = when (this) {
            LOCKED, UNAUTHENTICATED, UNCONFIGURED -> true
            ONLINE, DEGRADED, OFFLINE -> false
        }

    companion object {
        fun fromWire(raw: String?): WatchReachability? =
            entries.firstOrNull { it.wireValue == raw }

        fun fromWidgetReachability(reachability: WidgetReachability): WatchReachability = when (reachability) {
            WidgetReachability.ONLINE -> ONLINE
            WidgetReachability.DEGRADED -> DEGRADED
            WidgetReachability.OFFLINE -> OFFLINE
            WidgetReachability.UNAUTHENTICATED -> UNAUTHENTICATED
            WidgetReachability.UNCONFIGURED -> UNCONFIGURED
            WidgetReachability.LOCKED -> LOCKED
        }
    }
}

/**
 * Closed generic agent category shown on wrist approval cards.
 * Never carries dynamic command text, tool names, or prompts.
 */
@Serializable
enum class WatchAgentKind(
    val wireValue: String,
    val displayLabel: String,
) {
    @SerialName("coding")
    CODING("coding", "Coding Agent"),

    @SerialName("pocket")
    POCKET("pocket", "Pocket Agent");

    companion object {
        fun fromWire(raw: String?): WatchAgentKind? =
            entries.firstOrNull { it.wireValue == raw }

        fun fromNativeKind(kind: NativeApprovalAgentKind): WatchAgentKind = when (kind) {
            NativeApprovalAgentKind.CODING -> CODING
            NativeApprovalAgentKind.POCKET -> POCKET
        }
    }
}

/** Explicit wrist decision chosen on the approval detail confirmation screen. */
@Serializable
enum class WatchApprovalDecision(
    val wireValue: String,
    val actionLabel: String,
) {
    @SerialName("allow")
    ALLOW("allow", "Allow"),

    @SerialName("deny")
    DENY("deny", "Deny");

    companion object {
        fun fromWire(raw: String?): WatchApprovalDecision? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/** Outcome returned by the phone after processing a wrist Approve/Deny request. */
@Serializable
enum class WatchApprovalResultStatus(val wireValue: String) {
    @SerialName("resolved")
    RESOLVED("resolved"),

    @SerialName("already_resolved")
    ALREADY_RESOLVED("already_resolved"),

    @SerialName("expired")
    EXPIRED("expired"),

    @SerialName("duplicate")
    DUPLICATE("duplicate"),

    @SerialName("refused_locked")
    REFUSED_LOCKED("refused_locked"),

    @SerialName("refused_signed_out")
    REFUSED_SIGNED_OUT("refused_signed_out"),

    @SerialName("refused_requires_in_app")
    REFUSED_REQUIRES_IN_APP("refused_requires_in_app"),

    @SerialName("error")
    ERROR("error");

    /** Whether the watch may remove the card from its local pending list. */
    val clearsPendingCardLocally: Boolean
        get() = when (this) {
            RESOLVED, ALREADY_RESOLVED, EXPIRED -> true
            DUPLICATE, REFUSED_LOCKED, REFUSED_SIGNED_OUT, REFUSED_REQUIRES_IN_APP, ERROR -> false
        }

    val isSuccess: Boolean
        get() = this == RESOLVED || this == ALREADY_RESOLVED

    companion object {
        fun fromWire(raw: String?): WatchApprovalResultStatus? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/** Closed allowlist of Notes destinations supported by wrist voice dictation. */
@Serializable
enum class WatchCaptureDestination(
    val wireValue: String,
    val displayName: String,
) {
    @SerialName("daily_note")
    DAILY_NOTE("daily_note", "Daily Note"),

    @SerialName("inbox_note")
    INBOX_NOTE("inbox_note", "Inbox");

    val captureDestination: CaptureDestination
        get() = when (this) {
            DAILY_NOTE -> CaptureDestination.DAILY_NOTE
            INBOX_NOTE -> CaptureDestination.INBOX_NOTE
        }

    companion object {
        fun fromWire(raw: String?): WatchCaptureDestination? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/** Outcome returned by the phone after processing a wrist voice dictation note. */
@Serializable
enum class WatchVoiceCaptureResultStatus(val wireValue: String) {
    @SerialName("queued")
    QUEUED("queued"),

    @SerialName("deduplicated")
    DEDUPLICATED("deduplicated"),

    @SerialName("refused_locked")
    REFUSED_LOCKED("refused_locked"),

    @SerialName("refused_signed_out")
    REFUSED_SIGNED_OUT("refused_signed_out"),

    @SerialName("invalid")
    INVALID("invalid"),

    @SerialName("error")
    ERROR("error");

    val isSuccess: Boolean
        get() = this == QUEUED || this == DEDUPLICATED

    companion object {
        fun fromWire(raw: String?): WatchVoiceCaptureResultStatus? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/** Closed message-type enum for versioned Wearable Data Layer envelopes. */
@Serializable
enum class WatchMessageType(val wireValue: String) {
    @SerialName("summary_sync")
    SUMMARY_SYNC("summary_sync"),

    @SerialName("request_sync")
    REQUEST_SYNC("request_sync"),

    @SerialName("approval_decision_request")
    APPROVAL_DECISION_REQUEST("approval_decision_request"),

    @SerialName("approval_decision_response")
    APPROVAL_DECISION_RESPONSE("approval_decision_response"),

    @SerialName("voice_capture_request")
    VOICE_CAPTURE_REQUEST("voice_capture_request"),

    @SerialName("voice_capture_response")
    VOICE_CAPTURE_RESPONSE("voice_capture_response");

    companion object {
        fun fromWire(raw: String?): WatchMessageType? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

// ---- Privacy Sanitizer & Surrogate-Safe Truncation ----

/**
 * Enforces strict opaque-ID, surrogate-safe Unicode code-point truncation, and
 * secret/command pattern rejection for all data crossing the phone <-> watch link.
 */
object WatchPrivacySanitizer {
    private val secretSubstrings: List<String> = listOf(
        "pocketagent_sid",
        "pocketagent_hub_sid",
        "pah_",
        "pam_",
        "pan_",
        "phm_",
        "pax_",
        "pab_",
        "pad_",
        "bearer ",
        "cookie:",
        "authorization:",
        "-----begin ",
        "sk-",
        "ghp_",
        "gho_",
        "github_pat_",
        "xoxb-",
        "xoxp-",
        "akia",
        "token=",
        "password=",
        "passwd=",
        "secret=",
        "apikey=",
        "api_key=",
    )

    private val commandOrPathSubstrings: List<String> = listOf(
        "sudo ",
        "rm -rf",
        "rm -f",
        "chmod ",
        "chown ",
        "curl ",
        "wget ",
        "bash -c",
        "sh -c",
        "zsh -c",
        "python -c",
        "node -e",
        "&&",
        "||",
        "| ",
        "$(",
        "`",
        "; ",
        ">/",
        ">>",
        "/etc/",
        "/var/",
        "/usr/",
        "/bin/",
        "/sbin/",
        "/home/",
        "/users/",
        "/root/",
        "/tmp/",
        "~/",
        "c:\\",
    )

    /**
     * Truncates strictly by valid Unicode scalar (code point), stripping any unpaired
     * UTF-16 surrogates so supplementary-plane characters (such as emoji) NEVER split
     * into lone surrogates.
     */
    fun truncateByCodePoints(input: String, maxCodePoints: Int): String {
        if (maxCodePoints <= 0 || input.isEmpty()) return ""
        val sb = StringBuilder(minOf(input.length, maxCodePoints * 2))
        var count = 0
        var i = 0
        while (i < input.length && count < maxCodePoints) {
            val ch = input[i]
            when {
                Character.isHighSurrogate(ch) -> {
                    if (i + 1 < input.length && Character.isLowSurrogate(input[i + 1])) {
                        sb.append(ch)
                        sb.append(input[i + 1])
                        i += 2
                        count += 1
                    } else {
                        i += 1
                    }
                }

                Character.isLowSurrogate(ch) -> {
                    i += 1
                }

                else -> {
                    sb.append(ch)
                    i += 1
                    count += 1
                }
            }
        }
        return sb.toString()
    }

    /** Counts valid Unicode code points (treating valid surrogate pairs as 1, ignoring lone surrogates). */
    fun codePointCount(input: String): Int {
        var count = 0
        var i = 0
        while (i < input.length) {
            val ch = input[i]
            when {
                Character.isHighSurrogate(ch) -> {
                    if (i + 1 < input.length && Character.isLowSurrogate(input[i + 1])) {
                        count += 1
                        i += 2
                    } else {
                        i += 1
                    }
                }

                Character.isLowSurrogate(ch) -> {
                    i += 1
                }

                else -> {
                    count += 1
                    i += 1
                }
            }
        }
        return count
    }

    fun hasUnpairedSurrogate(input: String): Boolean {
        var i = 0
        while (i < input.length) {
            val ch = input[i]
            if (Character.isHighSurrogate(ch)) {
                if (i + 1 >= input.length || !Character.isLowSurrogate(input[i + 1])) {
                    return true
                }
                i += 2
            } else if (Character.isLowSurrogate(ch)) {
                return true
            } else {
                i += 1
            }
        }
        return false
    }

    fun isValidOpaqueId(
        raw: String,
        maxLength: Int = WatchCompanionLimits.MAX_OPAQUE_ID_LENGTH,
    ): Boolean {
        if (raw.isEmpty() || raw.length > maxLength || raw == "." || raw == "..") {
            return false
        }
        for (ch in raw) {
            val code = ch.code
            val ok = (code in 0x30..0x39) || // 0-9
                (code in 0x41..0x5A) || // A-Z
                (code in 0x61..0x7A) || // a-z
                code == 0x2D || // -
                code == 0x2E || // .
                code == 0x3A || // :
                code == 0x5F // _
            if (!ok) return false
        }
        return true
    }

    fun isValidNonce(raw: String): Boolean {
        if (raw.length < WatchCompanionLimits.MIN_NONCE_LENGTH ||
            raw.length > WatchCompanionLimits.MAX_NONCE_LENGTH
        ) {
            return false
        }
        return isValidOpaqueId(raw, maxLength = WatchCompanionLimits.MAX_NONCE_LENGTH)
    }

    /**
     * Detects strings resembling PocketAgent credentials, JWTs, API keys, HTTP
     * auth headers, shell commands, raw filesystem paths, or disallowed control chars.
     */
    fun looksLikeSecretOrCommand(raw: String): Boolean {
        if (hasUnpairedSurrogate(raw)) return true
        val lower = raw.lowercase(Locale.US)
        for (needle in secretSubstrings) {
            if (lower.contains(needle)) return true
        }
        for (needle in commandOrPathSubstrings) {
            if (lower.contains(needle)) return true
        }
        // Reject JWT-shaped tokens (`eyJ<base64>.<base64>.<base64>`).
        if (lower.contains("eyj")) {
            val parts = raw.split('.')
            if (parts.size == 3 && parts.all { it.length >= 8 }) {
                return true
            }
        }
        // Reject raw URLs with embedded credentials (`://user:pass@`).
        if (lower.contains("://") && lower.contains("@")) {
            return true
        }
        // Reject control characters and line breaks inside short labels.
        for (ch in raw) {
            if (isControlOrNewline(ch)) return true
        }
        return false
    }

    /**
     * Sanitizes an outbound server or host display label for Watch display.
     * Falls back to [fallback] if empty or secret/command-like.
     */
    fun sanitizeLabel(
        raw: String?,
        fallback: String,
        maxCodePoints: Int,
    ): String {
        if (raw == null) return fallback
        val cleaned = stripControlCharsNewlinesAndLoneSurrogates(raw).trim()
        if (cleaned.isEmpty() || looksLikeSecretOrCommand(cleaned)) {
            return fallback
        }
        val truncated = truncateByCodePoints(cleaned, maxCodePoints).trim()
        return truncated.ifEmpty { fallback }
    }

    /** Sanitizes a short status/error message for Watch UI feedback. */
    fun sanitizeMessage(raw: String, fallback: String = "Done"): String {
        val cleaned = stripControlCharsNewlinesAndLoneSurrogates(raw).trim()
        if (cleaned.isEmpty() || looksLikeSecretOrCommand(cleaned)) {
            return fallback
        }
        val truncated = truncateByCodePoints(cleaned, WatchCompanionLimits.MAX_MESSAGE_LENGTH).trim()
        return truncated.ifEmpty { fallback }
    }

    /**
     * Sanitizes dictated text for wrist voice capture: normalizes CRLF/CR, removes
     * disallowed control characters (keeping `\n` and `\t`) and lone surrogates,
     * trims surrounding whitespace, and truncates safely by Unicode code point.
     */
    fun sanitizeVoiceNoteText(
        raw: String,
        maxCodePoints: Int = WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS,
    ): String? {
        val normalized = raw
            .replace("\r\n", "\n")
            .replace("\r", "\n")
        val sb = StringBuilder(normalized.length)
        var i = 0
        while (i < normalized.length) {
            val ch = normalized[i]
            when {
                Character.isHighSurrogate(ch) -> {
                    if (i + 1 < normalized.length && Character.isLowSurrogate(normalized[i + 1])) {
                        sb.append(ch)
                        sb.append(normalized[i + 1])
                        i += 2
                    } else {
                        i += 1
                    }
                }

                Character.isLowSurrogate(ch) -> {
                    i += 1
                }

                ch == '\n' || ch == '\t' -> {
                    sb.append(ch)
                    i += 1
                }

                !isControlChar(ch) -> {
                    sb.append(ch)
                    i += 1
                }

                else -> {
                    i += 1
                }
            }
        }
        val trimmed = sb.toString().trim()
        if (trimmed.isEmpty()) return null
        val truncated = truncateByCodePoints(trimmed, maxCodePoints).trim()
        return truncated.ifEmpty { null }
    }

    /** Generates an opaque random nonce for Watch -> phone replay protection. */
    fun makeNonce(): String = "w-${UUID.randomUUID().toString().lowercase(Locale.US)}"

    private fun isControlChar(ch: Char): Boolean {
        val code = ch.code
        return code < 0x20 || code == 0x7F || (code in 0x80..0x9F) || Character.isISOControl(ch)
    }

    private fun isControlOrNewline(ch: Char): Boolean =
        isControlChar(ch) || ch == '\u0085' || ch == '\u2028' || ch == '\u2029'

    private fun stripControlCharsNewlinesAndLoneSurrogates(raw: String): String {
        val sb = StringBuilder(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            when {
                Character.isHighSurrogate(ch) -> {
                    if (i + 1 < raw.length && Character.isLowSurrogate(raw[i + 1])) {
                        sb.append(ch)
                        sb.append(raw[i + 1])
                        i += 2
                    } else {
                        i += 1
                    }
                }

                Character.isLowSurrogate(ch) -> {
                    i += 1
                }

                !isControlOrNewline(ch) -> {
                    sb.append(ch)
                    i += 1
                }

                else -> {
                    i += 1
                }
            }
        }
        return sb.toString()
    }
}

// ---- Wire Payloads ----

/**
 * Minimal pending-approval card sent to Wear OS watch.
 *
 * Privacy invariant: carries ONLY opaque [approvalId], closed [agentKind],
 * sanitized [hostLabel], and [createdAtEpochSec]. Never includes `sessionId`,
 * `serverId`, URLs, tool names, shell commands, diffs, prompts, or file bodies.
 */
@Serializable
data class WatchPendingApprovalCard(
    val approvalId: String,
    val agentKind: WatchAgentKind,
    val hostLabel: String,
    val createdAtEpochSec: Long,
) {
    /** Short non-sensitive identifier suffix shown on the detail confirmation screen. */
    val shortOpaqueTag: String
        get() = "#${approvalId.takeLast(6)}"

    companion object {
        fun sanitized(
            approvalId: String,
            agentKind: WatchAgentKind,
            hostLabel: String,
            createdAtEpochSec: Long,
        ): WatchPendingApprovalCard = WatchPendingApprovalCard(
            approvalId = approvalId,
            agentKind = agentKind,
            hostLabel = WatchPrivacySanitizer.sanitizeLabel(
                raw = hostLabel,
                fallback = "Server",
                maxCodePoints = WatchCompanionLimits.MAX_HOST_LABEL_LENGTH,
            ),
            createdAtEpochSec = maxOf(0L, createdAtEpochSec),
        )
    }
}

/** Counts-only summary + sanitized pending approval cards relayed from phone to Wear OS watch. */
@ConsistentCopyVisibility
@Serializable
data class WatchSummaryPayload private constructor(
    val reachability: WatchReachability,
    val serverLabel: String,
    val pendingApprovalsCount: Int,
    val runningAgentsCount: Int,
    val codingAgentsCount: Int,
    val pocketAgentsCount: Int,
    val onlineHosts: Int,
    val totalHosts: Int,
    val pendingApprovals: List<WatchPendingApprovalCard>,
    val updatedAtEpochSec: Long,
) {
    companion object {
        fun create(
            reachability: WatchReachability,
            serverLabel: String,
            pendingApprovalsCount: Int = 0,
            runningAgentsCount: Int = 0,
            codingAgentsCount: Int = 0,
            pocketAgentsCount: Int = 0,
            onlineHosts: Int = 0,
            totalHosts: Int = 0,
            pendingApprovals: List<WatchPendingApprovalCard> = emptyList(),
            updatedAtEpochSec: Long = System.currentTimeMillis() / 1000L,
        ): WatchSummaryPayload {
            val safeLabel = if (reachability == WatchReachability.LOCKED || reachability == WatchReachability.UNCONFIGURED) {
                "PocketAgent"
            } else {
                WatchPrivacySanitizer.sanitizeLabel(
                    raw = serverLabel,
                    fallback = "PocketAgent",
                    maxCodePoints = WatchCompanionLimits.MAX_SERVER_LABEL_LENGTH,
                )
            }
            if (reachability.isRestricted) {
                return WatchSummaryPayload(
                    reachability = reachability,
                    serverLabel = safeLabel,
                    pendingApprovalsCount = 0,
                    runningAgentsCount = 0,
                    codingAgentsCount = 0,
                    pocketAgentsCount = 0,
                    onlineHosts = 0,
                    totalHosts = 0,
                    pendingApprovals = emptyList(),
                    updatedAtEpochSec = maxOf(0L, updatedAtEpochSec),
                )
            }
            val deduped = ArrayList<WatchPendingApprovalCard>()
            val seen = HashSet<String>()
            for (card in pendingApprovals) {
                if (!seen.add(card.approvalId)) continue
                deduped.add(
                    WatchPendingApprovalCard.sanitized(
                        approvalId = card.approvalId,
                        agentKind = card.agentKind,
                        hostLabel = card.hostLabel,
                        createdAtEpochSec = card.createdAtEpochSec,
                    ),
                )
                if (deduped.size >= WatchCompanionLimits.MAX_PENDING_APPROVAL_CARDS) {
                    break
                }
            }
            return WatchSummaryPayload(
                reachability = reachability,
                serverLabel = safeLabel,
                pendingApprovalsCount = pendingApprovalsCount.coerceIn(0, WatchCompanionLimits.MAX_COUNT),
                runningAgentsCount = runningAgentsCount.coerceIn(0, WatchCompanionLimits.MAX_COUNT),
                codingAgentsCount = codingAgentsCount.coerceIn(0, WatchCompanionLimits.MAX_COUNT),
                pocketAgentsCount = pocketAgentsCount.coerceIn(0, WatchCompanionLimits.MAX_COUNT),
                onlineHosts = onlineHosts.coerceIn(0, WatchCompanionLimits.MAX_COUNT),
                totalHosts = totalHosts.coerceIn(0, WatchCompanionLimits.MAX_COUNT),
                pendingApprovals = deduped,
                updatedAtEpochSec = maxOf(0L, updatedAtEpochSec),
            )
        }

        fun locked(nowEpochSec: Long = System.currentTimeMillis() / 1000L): WatchSummaryPayload = create(
            reachability = WatchReachability.LOCKED,
            serverLabel = "PocketAgent",
            updatedAtEpochSec = nowEpochSec,
        )

        fun unconfigured(nowEpochSec: Long = System.currentTimeMillis() / 1000L): WatchSummaryPayload = create(
            reachability = WatchReachability.UNCONFIGURED,
            serverLabel = "PocketAgent",
            updatedAtEpochSec = nowEpochSec,
        )

        fun unauthenticated(
            serverLabel: String = "PocketAgent",
            nowEpochSec: Long = System.currentTimeMillis() / 1000L,
        ): WatchSummaryPayload = create(
            reachability = WatchReachability.UNAUTHENTICATED,
            serverLabel = serverLabel,
            updatedAtEpochSec = nowEpochSec,
        )

        fun offline(
            serverLabel: String = "PocketAgent",
            nowEpochSec: Long = System.currentTimeMillis() / 1000L,
        ): WatchSummaryPayload = create(
            reachability = WatchReachability.OFFLINE,
            serverLabel = serverLabel,
            updatedAtEpochSec = nowEpochSec,
        )
    }
}

/** Watch -> phone request asking for a fresh summary sync. */
@Serializable
data class WatchSyncRequestPayload(
    val requestedAtEpochSec: Long = System.currentTimeMillis() / 1000L,
) {
    val safeRequestedAtEpochSec: Long
        get() = maxOf(0L, requestedAtEpochSec)
}

/** Watch -> phone explicit Allow/Deny request from the confirmation screen. */
@Serializable
data class WatchApprovalDecisionRequest(
    val approvalId: String,
    val decision: WatchApprovalDecision,
    val nonce: String = WatchPrivacySanitizer.makeNonce(),
    val sentAtEpochSec: Long = System.currentTimeMillis() / 1000L,
)

/** Phone -> watch resolution response for a wrist Allow/Deny request. */
@ConsistentCopyVisibility
@Serializable
data class WatchApprovalDecisionResponse private constructor(
    val approvalId: String,
    val nonce: String,
    val status: WatchApprovalResultStatus,
    val message: String,
) {
    companion object {
        fun create(
            approvalId: String,
            nonce: String,
            status: WatchApprovalResultStatus,
            message: String,
        ): WatchApprovalDecisionResponse = WatchApprovalDecisionResponse(
            approvalId = approvalId,
            nonce = nonce,
            status = status,
            message = WatchPrivacySanitizer.sanitizeMessage(message, fallback = status.wireValue),
        )
    }
}

/** Watch -> phone dictated voice note request destined for Daily Note or Inbox. */
@Serializable
data class WatchVoiceCaptureRequest(
    val nonce: String = WatchPrivacySanitizer.makeNonce(),
    val destination: WatchCaptureDestination = WatchCaptureDestination.DAILY_NOTE,
    val text: String,
    val sentAtEpochSec: Long = System.currentTimeMillis() / 1000L,
) {
    companion object {
        /**
         * Creates a surrogate-safe, code-point-bounded request from raw dictated text.
         * Returns `null` when [rawText] has no non-whitespace characters.
         */
        fun sanitized(
            rawText: String,
            destination: WatchCaptureDestination = WatchCaptureDestination.DAILY_NOTE,
            nonce: String = WatchPrivacySanitizer.makeNonce(),
            sentAtEpochSec: Long = System.currentTimeMillis() / 1000L,
        ): WatchVoiceCaptureRequest? {
            val clean = WatchPrivacySanitizer.sanitizeVoiceNoteText(rawText) ?: return null
            return WatchVoiceCaptureRequest(
                nonce = nonce,
                destination = destination,
                text = clean,
                sentAtEpochSec = maxOf(0L, sentAtEpochSec),
            )
        }
    }
}

/** Phone -> watch response confirming enqueue/refusal/error for a wrist voice note. */
@ConsistentCopyVisibility
@Serializable
data class WatchVoiceCaptureResponse private constructor(
    val nonce: String,
    val status: WatchVoiceCaptureResultStatus,
    val destination: WatchCaptureDestination,
    val message: String,
) {
    companion object {
        fun create(
            nonce: String,
            status: WatchVoiceCaptureResultStatus,
            destination: WatchCaptureDestination,
            message: String,
        ): WatchVoiceCaptureResponse = WatchVoiceCaptureResponse(
            nonce = nonce,
            status = status,
            destination = destination,
            message = WatchPrivacySanitizer.sanitizeMessage(message, fallback = status.wireValue),
        )
    }
}

/** Closed union of validated versioned Wearable Data Layer messages. */
sealed class WatchWireMessage {
    abstract val messageType: WatchMessageType

    data class SummarySync(val payload: WatchSummaryPayload) : WatchWireMessage() {
        override val messageType: WatchMessageType = WatchMessageType.SUMMARY_SYNC
    }

    data class RequestSync(val payload: WatchSyncRequestPayload) : WatchWireMessage() {
        override val messageType: WatchMessageType = WatchMessageType.REQUEST_SYNC
    }

    data class ApprovalDecisionRequest(val payload: WatchApprovalDecisionRequest) : WatchWireMessage() {
        override val messageType: WatchMessageType = WatchMessageType.APPROVAL_DECISION_REQUEST
    }

    data class ApprovalDecisionResponse(val payload: WatchApprovalDecisionResponse) : WatchWireMessage() {
        override val messageType: WatchMessageType = WatchMessageType.APPROVAL_DECISION_RESPONSE
    }

    data class VoiceCaptureRequest(val payload: WatchVoiceCaptureRequest) : WatchWireMessage() {
        override val messageType: WatchMessageType = WatchMessageType.VOICE_CAPTURE_REQUEST
    }

    data class VoiceCaptureResponse(val payload: WatchVoiceCaptureResponse) : WatchWireMessage() {
        override val messageType: WatchMessageType = WatchMessageType.VOICE_CAPTURE_RESPONSE
    }
}

/** Errors thrown by [WatchMessageCodec] on malformed, oversized, or disallowed wire payloads. */
sealed class WatchMessageCodecError(override val message: String) : IllegalArgumentException(message) {
    data class EnvelopeTooLarge(val byteCount: Int, val maxBytes: Int) :
        WatchMessageCodecError("Watch payload exceeds $maxBytes bytes ($byteCount).")

    data object InvalidJson : WatchMessageCodecError("Invalid Watch Data Layer JSON envelope.")

    data class UnsupportedVersion(val version: Int?) :
        WatchMessageCodecError("Unsupported Watch protocol version: ${version ?: "missing"}.")

    data class UnknownMessageType(val rawType: String?) :
        WatchMessageCodecError("Unknown Watch message type: ${rawType ?: "missing"}.")

    data class DisallowedField(val field: String) :
        WatchMessageCodecError("Disallowed field in Watch message: $field.")

    data class InvalidField(val field: String) :
        WatchMessageCodecError("Invalid field in Watch message: $field.")

    data class OversizedField(val field: String) :
        WatchMessageCodecError("Oversized field in Watch message: $field.")

    data class UnsafeContent(val field: String) :
        WatchMessageCodecError("Rejected unsafe/secret-like content in Watch field: $field.")
}

/**
 * Result of decoding a Watch wire message, including how many invalid per-item
 * pending-approval entries were skipped without failing the whole summary payload.
 */
data class WatchDecodedEnvelope(
    val version: Int,
    val message: WatchWireMessage,
    val skippedApprovalCards: Int = 0,
)

// ---- Strict Versioned Codec ----

/**
 * Encodes and decodes versioned (`v = 1`) Wearable Data Layer JSON envelopes with:
 * - 16 KiB raw UTF-8 cap checked before parsing and after encoding
 * - strict top-level key allowlist (`v`, `type`, `payload`)
 * - exact protocol version check (`v == 1`, rejecting booleans/floats/strings)
 * - closed [WatchMessageType] enum
 * - per-type closed payload key allowlist
 * - strict size/count/length bounds
 * - secret/command pattern rejection on labels and messages
 * - per-item validation for `pendingApprovals` (skipping malformed, disallowed-key,
 *   secret-labeled, duplicate, or over-12-cap cards without dropping valid siblings)
 */
object WatchMessageCodec {
    private val json = Json {
        isLenient = false
        ignoreUnknownKeys = false
    }

    @Throws(WatchMessageCodecError::class)
    fun encodeToBytes(message: WatchWireMessage): ByteArray {
        val obj = buildWireJsonObject(message)
        val encoded = obj.toString().toByteArray(Charsets.UTF_8)
        if (encoded.size > WatchCompanionLimits.MAX_ENVELOPE_BYTES) {
            throw WatchMessageCodecError.EnvelopeTooLarge(
                byteCount = encoded.size,
                maxBytes = WatchCompanionLimits.MAX_ENVELOPE_BYTES,
            )
        }
        return encoded
    }

    @Throws(WatchMessageCodecError::class)
    fun encodeToJson(message: WatchWireMessage): String =
        encodeToBytes(message).toString(Charsets.UTF_8)

    @Throws(WatchMessageCodecError::class)
    fun decode(bytes: ByteArray): WatchWireMessage =
        decodeEnvelope(bytes).message

    @Throws(WatchMessageCodecError::class)
    fun decode(jsonString: String): WatchWireMessage =
        decodeEnvelope(jsonString.toByteArray(Charsets.UTF_8)).message

    @Throws(WatchMessageCodecError::class)
    fun decodeEnvelope(jsonString: String): WatchDecodedEnvelope =
        decodeEnvelope(jsonString.toByteArray(Charsets.UTF_8))

    @Throws(WatchMessageCodecError::class)
    fun decodeEnvelope(bytes: ByteArray): WatchDecodedEnvelope {
        if (bytes.size > WatchCompanionLimits.MAX_ENVELOPE_BYTES) {
            throw WatchMessageCodecError.EnvelopeTooLarge(
                byteCount = bytes.size,
                maxBytes = WatchCompanionLimits.MAX_ENVELOPE_BYTES,
            )
        }
        val text = try {
            bytes.toString(Charsets.UTF_8)
        } catch (_: Exception) {
            throw WatchMessageCodecError.InvalidJson
        }
        val root = try {
            json.parseToJsonElement(text)
        } catch (_: Exception) {
            throw WatchMessageCodecError.InvalidJson
        }
        val envelope = root as? JsonObject ?: throw WatchMessageCodecError.InvalidJson
        validateAllowedKeys(envelope, WatchCompanionLimits.ENVELOPE_KEYS)

        val version = extractExactInt(envelope["v"])
        if (version != WatchCompanionLimits.PROTOCOL_VERSION) {
            throw WatchMessageCodecError.UnsupportedVersion(version)
        }

        val rawType = extractString(envelope["type"])
        val messageType = WatchMessageType.fromWire(rawType)
            ?: throw WatchMessageCodecError.UnknownMessageType(rawType)

        val payload = envelope["payload"] as? JsonObject
            ?: throw WatchMessageCodecError.InvalidField("payload")

        return when (messageType) {
            WatchMessageType.SUMMARY_SYNC -> {
                val (summary, skipped) = decodeSummarySync(payload)
                WatchDecodedEnvelope(
                    version = version,
                    message = WatchWireMessage.SummarySync(summary),
                    skippedApprovalCards = skipped,
                )
            }

            WatchMessageType.REQUEST_SYNC -> WatchDecodedEnvelope(
                version = version,
                message = WatchWireMessage.RequestSync(decodeRequestSync(payload)),
            )

            WatchMessageType.APPROVAL_DECISION_REQUEST -> WatchDecodedEnvelope(
                version = version,
                message = WatchWireMessage.ApprovalDecisionRequest(decodeApprovalDecisionRequest(payload)),
            )

            WatchMessageType.APPROVAL_DECISION_RESPONSE -> WatchDecodedEnvelope(
                version = version,
                message = WatchWireMessage.ApprovalDecisionResponse(decodeApprovalDecisionResponse(payload)),
            )

            WatchMessageType.VOICE_CAPTURE_REQUEST -> WatchDecodedEnvelope(
                version = version,
                message = WatchWireMessage.VoiceCaptureRequest(decodeVoiceCaptureRequest(payload)),
            )

            WatchMessageType.VOICE_CAPTURE_RESPONSE -> WatchDecodedEnvelope(
                version = version,
                message = WatchWireMessage.VoiceCaptureResponse(decodeVoiceCaptureResponse(payload)),
            )
        }
    }

    // ---- Outbound serialization ----

    private fun buildWireJsonObject(message: WatchWireMessage): JsonObject {
        val payloadObj: JsonObject = when (message) {
            is WatchWireMessage.SummarySync -> {
                val summary = message.payload
                buildJsonObject {
                    put("codingAgentsCount", summary.codingAgentsCount)
                    put("onlineHosts", summary.onlineHosts)
                    put(
                        "pendingApprovals",
                        buildJsonArray {
                            for (card in summary.pendingApprovals.take(WatchCompanionLimits.MAX_PENDING_APPROVAL_CARDS)) {
                                add(
                                    buildJsonObject {
                                        put("agentKind", card.agentKind.wireValue)
                                        put("approvalId", card.approvalId)
                                        put("createdAtEpochSec", card.createdAtEpochSec)
                                        put("hostLabel", card.hostLabel)
                                    },
                                )
                            }
                        },
                    )
                    put("pendingApprovalsCount", summary.pendingApprovalsCount)
                    put("pocketAgentsCount", summary.pocketAgentsCount)
                    put("reachability", summary.reachability.wireValue)
                    put("runningAgentsCount", summary.runningAgentsCount)
                    put("serverLabel", summary.serverLabel)
                    put("totalHosts", summary.totalHosts)
                    put("updatedAtEpochSec", summary.updatedAtEpochSec)
                }
            }

            is WatchWireMessage.RequestSync -> buildJsonObject {
                put("requestedAtEpochSec", message.payload.safeRequestedAtEpochSec)
            }

            is WatchWireMessage.ApprovalDecisionRequest -> {
                val req = message.payload
                if (!WatchPrivacySanitizer.isValidOpaqueId(req.approvalId)) {
                    throw WatchMessageCodecError.InvalidField("approvalId")
                }
                if (!WatchPrivacySanitizer.isValidNonce(req.nonce)) {
                    throw WatchMessageCodecError.InvalidField("nonce")
                }
                buildJsonObject {
                    put("approvalId", req.approvalId)
                    put("decision", req.decision.wireValue)
                    put("nonce", req.nonce)
                    put("sentAtEpochSec", maxOf(0L, req.sentAtEpochSec))
                }
            }

            is WatchWireMessage.ApprovalDecisionResponse -> {
                val resp = message.payload
                if (!WatchPrivacySanitizer.isValidOpaqueId(resp.approvalId)) {
                    throw WatchMessageCodecError.InvalidField("approvalId")
                }
                if (!WatchPrivacySanitizer.isValidNonce(resp.nonce)) {
                    throw WatchMessageCodecError.InvalidField("nonce")
                }
                buildJsonObject {
                    put("approvalId", resp.approvalId)
                    put("message", resp.message)
                    put("nonce", resp.nonce)
                    put("status", resp.status.wireValue)
                }
            }

            is WatchWireMessage.VoiceCaptureRequest -> {
                val req = message.payload
                if (!WatchPrivacySanitizer.isValidNonce(req.nonce)) {
                    throw WatchMessageCodecError.InvalidField("nonce")
                }
                if (WatchPrivacySanitizer.codePointCount(req.text) > WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS) {
                    throw WatchMessageCodecError.OversizedField("text")
                }
                if (req.text.trim().isEmpty()) {
                    throw WatchMessageCodecError.InvalidField("text")
                }
                buildJsonObject {
                    put("destination", req.destination.wireValue)
                    put("nonce", req.nonce)
                    put("sentAtEpochSec", maxOf(0L, req.sentAtEpochSec))
                    put("text", req.text)
                }
            }

            is WatchWireMessage.VoiceCaptureResponse -> {
                val resp = message.payload
                if (!WatchPrivacySanitizer.isValidNonce(resp.nonce)) {
                    throw WatchMessageCodecError.InvalidField("nonce")
                }
                buildJsonObject {
                    put("destination", resp.destination.wireValue)
                    put("message", resp.message)
                    put("nonce", resp.nonce)
                    put("status", resp.status.wireValue)
                }
            }
        }

        return buildJsonObject {
            put("payload", payloadObj)
            put("type", message.messageType.wireValue)
            put("v", WatchCompanionLimits.PROTOCOL_VERSION)
        }
    }

    // ---- Per-type strict decoders ----

    private fun decodeSummarySync(payload: JsonObject): Pair<WatchSummaryPayload, Int> {
        validateAllowedKeys(payload, WatchCompanionLimits.SUMMARY_PAYLOAD_KEYS)

        val reachability = WatchReachability.fromWire(extractString(payload["reachability"]))
            ?: throw WatchMessageCodecError.InvalidField("reachability")

        val serverLabel = requireSafeLabel(
            element = payload["serverLabel"],
            field = "serverLabel",
            maxCodePoints = WatchCompanionLimits.MAX_SERVER_LABEL_LENGTH,
        )

        val pendingCount = requireBoundedInt(payload["pendingApprovalsCount"], "pendingApprovalsCount", 0, WatchCompanionLimits.MAX_COUNT)
        val runningCount = requireBoundedInt(payload["runningAgentsCount"], "runningAgentsCount", 0, WatchCompanionLimits.MAX_COUNT)
        val codingCount = requireBoundedInt(payload["codingAgentsCount"], "codingAgentsCount", 0, WatchCompanionLimits.MAX_COUNT)
        val pocketCount = requireBoundedInt(payload["pocketAgentsCount"], "pocketAgentsCount", 0, WatchCompanionLimits.MAX_COUNT)
        val onlineHosts = requireBoundedInt(payload["onlineHosts"], "onlineHosts", 0, WatchCompanionLimits.MAX_COUNT)
        val totalHosts = requireBoundedInt(payload["totalHosts"], "totalHosts", 0, WatchCompanionLimits.MAX_COUNT)
        val updatedAt = requireEpochSec(payload["updatedAtEpochSec"], "updatedAtEpochSec")

        val rawCards = payload["pendingApprovals"] as? JsonArray
            ?: throw WatchMessageCodecError.InvalidField("pendingApprovals")

        // Per-item validation: skip malformed, disallowed-key, oversized, duplicate,
        // or secret/command-like cards rather than discarding the entire summary or valid siblings.
        val validCards = ArrayList<WatchPendingApprovalCard>()
        val seenIds = HashSet<String>()
        var skipped = 0
        for (rawItem in rawCards) {
            if (validCards.size >= WatchCompanionLimits.MAX_PENDING_APPROVAL_CARDS) {
                skipped += 1
                continue
            }
            val card = decodePendingApprovalCard(rawItem)
            if (card != null && seenIds.add(card.approvalId)) {
                validCards.add(card)
            } else {
                skipped += 1
            }
        }

        val summary = WatchSummaryPayload.create(
            reachability = reachability,
            serverLabel = serverLabel,
            pendingApprovalsCount = pendingCount,
            runningAgentsCount = runningCount,
            codingAgentsCount = codingCount,
            pocketAgentsCount = pocketCount,
            onlineHosts = onlineHosts,
            totalHosts = totalHosts,
            pendingApprovals = validCards,
            updatedAtEpochSec = updatedAt,
        )
        return summary to skipped
    }

    private fun decodePendingApprovalCard(raw: JsonElement): WatchPendingApprovalCard? {
        val obj = raw as? JsonObject ?: return null
        for (key in obj.keys) {
            if (key !in WatchCompanionLimits.PENDING_APPROVAL_CARD_KEYS) return null
        }
        val approvalId = extractString(obj["approvalId"])?.trim() ?: return null
        if (!WatchPrivacySanitizer.isValidOpaqueId(approvalId)) return null

        val agentKind = WatchAgentKind.fromWire(extractString(obj["agentKind"])) ?: return null

        val hostLabel = try {
            requireSafeLabel(
                element = obj["hostLabel"],
                field = "hostLabel",
                maxCodePoints = WatchCompanionLimits.MAX_HOST_LABEL_LENGTH,
            )
        } catch (_: WatchMessageCodecError) {
            return null
        }

        val createdAt = try {
            requireEpochSec(obj["createdAtEpochSec"], "createdAtEpochSec")
        } catch (_: WatchMessageCodecError) {
            return null
        }

        return WatchPendingApprovalCard.sanitized(
            approvalId = approvalId,
            agentKind = agentKind,
            hostLabel = hostLabel,
            createdAtEpochSec = createdAt,
        )
    }

    private fun decodeRequestSync(payload: JsonObject): WatchSyncRequestPayload {
        validateAllowedKeys(payload, WatchCompanionLimits.REQUEST_SYNC_PAYLOAD_KEYS)
        val requestedAt = requireEpochSec(payload["requestedAtEpochSec"], "requestedAtEpochSec")
        return WatchSyncRequestPayload(requestedAtEpochSec = requestedAt)
    }

    private fun decodeApprovalDecisionRequest(payload: JsonObject): WatchApprovalDecisionRequest {
        validateAllowedKeys(payload, WatchCompanionLimits.APPROVAL_DECISION_REQUEST_KEYS)

        val approvalId = extractString(payload["approvalId"])?.trim()
            ?: throw WatchMessageCodecError.InvalidField("approvalId")
        if (!WatchPrivacySanitizer.isValidOpaqueId(approvalId)) {
            throw WatchMessageCodecError.InvalidField("approvalId")
        }

        val decision = WatchApprovalDecision.fromWire(extractString(payload["decision"]))
            ?: throw WatchMessageCodecError.InvalidField("decision")

        val nonce = extractString(payload["nonce"])
            ?: throw WatchMessageCodecError.InvalidField("nonce")
        if (!WatchPrivacySanitizer.isValidNonce(nonce)) {
            throw WatchMessageCodecError.InvalidField("nonce")
        }

        val sentAt = requireEpochSec(payload["sentAtEpochSec"], "sentAtEpochSec")
        return WatchApprovalDecisionRequest(
            approvalId = approvalId,
            decision = decision,
            nonce = nonce,
            sentAtEpochSec = sentAt,
        )
    }

    private fun decodeApprovalDecisionResponse(payload: JsonObject): WatchApprovalDecisionResponse {
        validateAllowedKeys(payload, WatchCompanionLimits.APPROVAL_DECISION_RESPONSE_KEYS)

        val approvalId = extractString(payload["approvalId"])
            ?: throw WatchMessageCodecError.InvalidField("approvalId")
        if (!WatchPrivacySanitizer.isValidOpaqueId(approvalId)) {
            throw WatchMessageCodecError.InvalidField("approvalId")
        }

        val nonce = extractString(payload["nonce"])
            ?: throw WatchMessageCodecError.InvalidField("nonce")
        if (!WatchPrivacySanitizer.isValidNonce(nonce)) {
            throw WatchMessageCodecError.InvalidField("nonce")
        }

        val status = WatchApprovalResultStatus.fromWire(extractString(payload["status"]))
            ?: throw WatchMessageCodecError.InvalidField("status")

        val message = requireSafeLabel(
            element = payload["message"],
            field = "message",
            maxCodePoints = WatchCompanionLimits.MAX_MESSAGE_LENGTH,
        )

        return WatchApprovalDecisionResponse.create(
            approvalId = approvalId,
            nonce = nonce,
            status = status,
            message = message,
        )
    }

    private fun decodeVoiceCaptureRequest(payload: JsonObject): WatchVoiceCaptureRequest {
        validateAllowedKeys(payload, WatchCompanionLimits.VOICE_CAPTURE_REQUEST_KEYS)

        val nonce = extractString(payload["nonce"])
            ?: throw WatchMessageCodecError.InvalidField("nonce")
        if (!WatchPrivacySanitizer.isValidNonce(nonce)) {
            throw WatchMessageCodecError.InvalidField("nonce")
        }

        val destination = WatchCaptureDestination.fromWire(extractString(payload["destination"]))
            ?: throw WatchMessageCodecError.InvalidField("destination")

        val rawText = extractString(payload["text"])
            ?: throw WatchMessageCodecError.InvalidField("text")
        if (WatchPrivacySanitizer.codePointCount(rawText) > WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS) {
            throw WatchMessageCodecError.OversizedField("text")
        }
        val cleanText = WatchPrivacySanitizer.sanitizeVoiceNoteText(
            raw = rawText,
            maxCodePoints = WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS,
        ) ?: throw WatchMessageCodecError.InvalidField("text")

        val sentAt = requireEpochSec(payload["sentAtEpochSec"], "sentAtEpochSec")
        return WatchVoiceCaptureRequest(
            nonce = nonce,
            destination = destination,
            text = cleanText,
            sentAtEpochSec = sentAt,
        )
    }

    private fun decodeVoiceCaptureResponse(payload: JsonObject): WatchVoiceCaptureResponse {
        validateAllowedKeys(payload, WatchCompanionLimits.VOICE_CAPTURE_RESPONSE_KEYS)

        val nonce = extractString(payload["nonce"])
            ?: throw WatchMessageCodecError.InvalidField("nonce")
        if (!WatchPrivacySanitizer.isValidNonce(nonce)) {
            throw WatchMessageCodecError.InvalidField("nonce")
        }

        val status = WatchVoiceCaptureResultStatus.fromWire(extractString(payload["status"]))
            ?: throw WatchMessageCodecError.InvalidField("status")

        val destination = WatchCaptureDestination.fromWire(extractString(payload["destination"]))
            ?: throw WatchMessageCodecError.InvalidField("destination")

        val message = requireSafeLabel(
            element = payload["message"],
            field = "message",
            maxCodePoints = WatchCompanionLimits.MAX_MESSAGE_LENGTH,
        )

        return WatchVoiceCaptureResponse.create(
            nonce = nonce,
            status = status,
            destination = destination,
            message = message,
        )
    }

    // ---- Primitive field validators ----

    private fun validateAllowedKeys(obj: JsonObject, allowed: Set<String>) {
        for (key in obj.keys.sorted()) {
            if (key !in allowed) {
                throw WatchMessageCodecError.DisallowedField(key)
            }
        }
    }

    private fun extractString(element: JsonElement?): String? {
        val primitive = element as? JsonPrimitive ?: return null
        return if (primitive.isString) primitive.content else null
    }

    private fun extractExactLong(element: JsonElement?): Long? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive.isString) return null
        val content = primitive.content
        if (content == "true" || content == "false" || content == "null") return null
        return content.toLongOrNull()
    }

    private fun extractExactInt(element: JsonElement?): Int? {
        val value = extractExactLong(element) ?: return null
        if (value < Int.MIN_VALUE.toLong() || value > Int.MAX_VALUE.toLong()) return null
        return value.toInt()
    }

    private fun requireBoundedInt(
        element: JsonElement?,
        field: String,
        minVal: Int,
        maxVal: Int,
    ): Int {
        val value = extractExactInt(element) ?: throw WatchMessageCodecError.InvalidField(field)
        if (value < minVal || value > maxVal) {
            throw WatchMessageCodecError.OversizedField(field)
        }
        return value
    }

    private fun requireEpochSec(element: JsonElement?, field: String): Long {
        val value = extractExactLong(element) ?: throw WatchMessageCodecError.InvalidField(field)
        if (value < 0L || value > WatchCompanionLimits.MAX_EPOCH_SEC) {
            throw WatchMessageCodecError.InvalidField(field)
        }
        return value
    }

    private fun requireSafeLabel(
        element: JsonElement?,
        field: String,
        maxCodePoints: Int,
    ): String {
        val raw = extractString(element) ?: throw WatchMessageCodecError.InvalidField(field)
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            throw WatchMessageCodecError.InvalidField(field)
        }
        if (WatchPrivacySanitizer.hasUnpairedSurrogate(trimmed)) {
            throw WatchMessageCodecError.UnsafeContent(field)
        }
        if (WatchPrivacySanitizer.codePointCount(trimmed) > maxCodePoints) {
            throw WatchMessageCodecError.OversizedField(field)
        }
        if (WatchPrivacySanitizer.looksLikeSecretOrCommand(trimmed)) {
            throw WatchMessageCodecError.UnsafeContent(field)
        }
        return trimmed
    }
}

// ---- Counts-Only Watch Complication & Tile Snapshot + Store ----

/**
 * Counts-only snapshot rendered by Wear OS Watch Face Complications
 * (`SHORT_TEXT`, `RANGED_VALUE`, `LONG_TEXT`) and Wear Tiles.
 *
 * Mirrors [WidgetSummarySnapshot] privacy rules: NEVER carries approval IDs,
 * commands, prompts, titles, transcripts, or secrets.
 */
@ConsistentCopyVisibility
@Serializable
data class WatchComplicationSnapshot private constructor(
    val reachability: WatchReachability,
    val serverLabel: String,
    val pendingApprovals: Int,
    val runningAgents: Int,
    val codingAgents: Int,
    val pocketAgents: Int,
    val updatedAtEpochSec: Long,
) {
    val isLockedOrRestricted: Boolean
        get() = reachability.isRestricted

    val hasAttention: Boolean
        get() = !isLockedOrRestricted && pendingApprovals > 0

    val shortText: String
        get() {
            if (isLockedOrRestricted || reachability == WatchReachability.OFFLINE) return ""
            if (pendingApprovals > 0) {
                return if (pendingApprovals > 99) "99+" else pendingApprovals.toString()
            }
            return if (runningAgents > 99) "99+" else runningAgents.toString()
        }

    val shortTitle: String
        get() = when (reachability) {
            WatchReachability.LOCKED -> "LOCK"
            WatchReachability.UNAUTHENTICATED, WatchReachability.UNCONFIGURED -> "SYNC"
            WatchReachability.OFFLINE -> "OFF"
            WatchReachability.ONLINE, WatchReachability.DEGRADED -> when {
                pendingApprovals > 0 -> "WAIT"
                runningAgents > 0 -> "RUN"
                else -> "OK"
            }
        }

    /** Primary numeric value for `RANGED_VALUE` complications (0 when locked/restricted/offline). */
    val rangedValue: Float
        get() = when {
            isLockedOrRestricted || reachability == WatchReachability.OFFLINE -> 0f
            pendingApprovals > 0 -> pendingApprovals.toFloat()
            else -> runningAgents.toFloat()
        }

    val rangedMin: Float
        get() = 0f

    val rangedMax: Float
        get() = maxOf(10f, rangedValue)

    val longText: String
        get() = when (reachability) {
            WatchReachability.LOCKED -> "PocketAgent Locked"
            WatchReachability.UNCONFIGURED -> "Open PocketAgent"
            WatchReachability.UNAUTHENTICATED -> "Sign in on phone"
            WatchReachability.OFFLINE -> "PocketAgent Offline"
            WatchReachability.ONLINE, WatchReachability.DEGRADED -> when {
                pendingApprovals > 0 && runningAgents > 0 -> {
                    val apWord = if (pendingApprovals == 1) "approval" else "approvals"
                    "$pendingApprovals $apWord · $runningAgents running"
                }

                pendingApprovals > 0 -> {
                    if (pendingApprovals == 1) "1 approval waiting" else "$pendingApprovals approvals waiting"
                }

                runningAgents > 0 -> {
                    if (runningAgents == 1) "1 agent running" else "$runningAgents agents running"
                }

                else -> "PocketAgent All clear"
            }
        }

    val longTitle: String
        get() = when (reachability) {
            WatchReachability.LOCKED, WatchReachability.UNCONFIGURED -> "PocketAgent"
            else -> serverLabel
        }

    val tileHeadline: String
        get() = when (reachability) {
            WatchReachability.LOCKED -> "Locked"
            WatchReachability.UNCONFIGURED -> "No phone data"
            WatchReachability.UNAUTHENTICATED -> "Sign in required"
            WatchReachability.OFFLINE -> "Offline"
            WatchReachability.ONLINE, WatchReachability.DEGRADED -> "$pendingApprovals waiting · $runningAgents running"
        }

    val tileDetail: String
        get() = when (reachability) {
            WatchReachability.LOCKED -> "Unlock phone to view"
            WatchReachability.UNCONFIGURED -> "Open PocketAgent on phone"
            WatchReachability.UNAUTHENTICATED -> "Sign in on phone"
            WatchReachability.OFFLINE -> serverLabel
            WatchReachability.ONLINE, WatchReachability.DEGRADED -> {
                if (pendingApprovals > 0) "Tap to review approvals" else serverLabel
            }
        }

    val contentDescription: String
        get() = when (reachability) {
            WatchReachability.LOCKED -> "PocketAgent locked"
            WatchReachability.UNCONFIGURED -> "Open PocketAgent on phone"
            WatchReachability.UNAUTHENTICATED -> "Sign in on phone"
            WatchReachability.OFFLINE -> "PocketAgent offline"
            WatchReachability.ONLINE, WatchReachability.DEGRADED -> longText
        }

    companion object {
        fun create(
            reachability: WatchReachability,
            serverLabel: String = "PocketAgent",
            pendingApprovals: Int = 0,
            runningAgents: Int = 0,
            codingAgents: Int = 0,
            pocketAgents: Int = 0,
            updatedAtEpochSec: Long = System.currentTimeMillis() / 1000L,
        ): WatchComplicationSnapshot {
            val safeLabel = if (reachability == WatchReachability.LOCKED || reachability == WatchReachability.UNCONFIGURED) {
                "PocketAgent"
            } else {
                WatchPrivacySanitizer.sanitizeLabel(
                    raw = serverLabel,
                    fallback = "PocketAgent",
                    maxCodePoints = WatchCompanionLimits.MAX_SERVER_LABEL_LENGTH,
                )
            }
            return if (reachability.isRestricted) {
                WatchComplicationSnapshot(
                    reachability = reachability,
                    serverLabel = safeLabel,
                    pendingApprovals = 0,
                    runningAgents = 0,
                    codingAgents = 0,
                    pocketAgents = 0,
                    updatedAtEpochSec = maxOf(0L, updatedAtEpochSec),
                )
            } else {
                WatchComplicationSnapshot(
                    reachability = reachability,
                    serverLabel = safeLabel,
                    pendingApprovals = pendingApprovals.coerceIn(0, WatchCompanionLimits.MAX_COUNT),
                    runningAgents = runningAgents.coerceIn(0, WatchCompanionLimits.MAX_COUNT),
                    codingAgents = codingAgents.coerceIn(0, WatchCompanionLimits.MAX_COUNT),
                    pocketAgents = pocketAgents.coerceIn(0, WatchCompanionLimits.MAX_COUNT),
                    updatedAtEpochSec = maxOf(0L, updatedAtEpochSec),
                )
            }
        }
    }
}

/** Maps [WatchSummaryPayload] into counts-only [WatchComplicationSnapshot] values. */
object WatchComplicationMapper {
    fun fromSummary(summary: WatchSummaryPayload): WatchComplicationSnapshot =
        WatchComplicationSnapshot.create(
            reachability = summary.reachability,
            serverLabel = summary.serverLabel,
            pendingApprovals = summary.pendingApprovalsCount,
            runningAgents = summary.runningAgentsCount,
            codingAgents = summary.codingAgentsCount,
            pocketAgents = summary.pocketAgentsCount,
            updatedAtEpochSec = summary.updatedAtEpochSec,
        )

    fun locked(nowEpochSec: Long = System.currentTimeMillis() / 1000L): WatchComplicationSnapshot =
        WatchComplicationSnapshot.create(
            reachability = WatchReachability.LOCKED,
            serverLabel = "PocketAgent",
            updatedAtEpochSec = nowEpochSec,
        )

    fun neutralNoData(nowEpochSec: Long = System.currentTimeMillis() / 1000L): WatchComplicationSnapshot =
        WatchComplicationSnapshot.create(
            reachability = WatchReachability.UNCONFIGURED,
            serverLabel = "PocketAgent",
            updatedAtEpochSec = nowEpochSec,
        )

    fun placeholder(nowEpochSec: Long = System.currentTimeMillis() / 1000L): WatchComplicationSnapshot =
        WatchComplicationSnapshot.create(
            reachability = WatchReachability.ONLINE,
            serverLabel = "PocketAgent",
            pendingApprovals = 1,
            runningAgents = 2,
            codingAgents = 1,
            pocketAgents = 1,
            updatedAtEpochSec = nowEpochSec,
        )
}

/**
 * Atomic file store for the counts-only [WatchComplicationSnapshot] on the Watch
 * (in `noBackupFilesDir`, shared between the Watch app, Complication Service, and Tile Service).
 *
 * Fails closed to [WatchComplicationMapper.neutralNoData] on missing or corrupt files.
 */
class WatchComplicationSnapshotStore(
    val directory: File,
) {
    val file: File = File(directory, WatchCompanionLimits.COMPLICATION_SNAPSHOT_FILE_NAME)
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    fun load(nowEpochSec: Long = System.currentTimeMillis() / 1000L): WatchComplicationSnapshot = synchronized(lock) {
        if (!file.exists()) return@synchronized WatchComplicationMapper.neutralNoData(nowEpochSec)
        try {
            val decoded = json.decodeFromString<WatchComplicationSnapshot>(file.readText(Charsets.UTF_8))
            WatchComplicationSnapshot.create(
                reachability = decoded.reachability,
                serverLabel = decoded.serverLabel,
                pendingApprovals = decoded.pendingApprovals,
                runningAgents = decoded.runningAgents,
                codingAgents = decoded.codingAgents,
                pocketAgents = decoded.pocketAgents,
                updatedAtEpochSec = decoded.updatedAtEpochSec,
            )
        } catch (_: Exception) {
            WatchComplicationMapper.neutralNoData(nowEpochSec)
        }
    }

    fun save(snapshot: WatchComplicationSnapshot) = synchronized(lock) {
        val sanitized = WatchComplicationSnapshot.create(
            reachability = snapshot.reachability,
            serverLabel = snapshot.serverLabel,
            pendingApprovals = snapshot.pendingApprovals,
            runningAgents = snapshot.runningAgents,
            codingAgents = snapshot.codingAgents,
            pocketAgents = snapshot.pocketAgents,
            updatedAtEpochSec = snapshot.updatedAtEpochSec,
        )
        if (!directory.exists()) directory.mkdirs()
        val bytes = json.encodeToString(sanitized).toByteArray(Charsets.UTF_8)
        val tmp = File(directory, ".${file.name}.${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.fd.sync()
            }
            try {
                Files.move(
                    tmp.toPath(),
                    file.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: Exception) {
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (err: Exception) {
            tmp.delete()
            throw err
        }
    }

    fun clear() = synchronized(lock) {
        file.delete()
    }
}

// ---- Watch-Side Pure State Machine ----

/**
 * Pure watch-side state model updated from incoming [WatchWireMessage]s.
 * Keeps Wear Compose UI thin and makes all Watch state transitions unit-testable in `:core:test`.
 */
data class WatchCompanionState(
    val summary: WatchSummaryPayload = WatchSummaryPayload.unconfigured(),
    val isPhoneReachable: Boolean = false,
    val inFlightApprovalIds: Set<String> = emptySet(),
    val approvalResponsesById: Map<String, WatchApprovalDecisionResponse> = emptyMap(),
    val lastVoiceCaptureResponse: WatchVoiceCaptureResponse? = null,
) {
    fun applySummary(incoming: WatchSummaryPayload): WatchCompanionState =
        if (incoming.reachability.isRestricted) {
            copy(
                summary = incoming,
                inFlightApprovalIds = emptySet(),
                approvalResponsesById = emptyMap(),
                lastVoiceCaptureResponse = null,
            )
        } else {
            val validIds = incoming.pendingApprovals.mapTo(HashSet()) { it.approvalId }
            copy(
                summary = incoming,
                inFlightApprovalIds = inFlightApprovalIds.intersect(validIds),
            )
        }

    fun markApprovalInFlight(approvalId: String): WatchCompanionState =
        copy(inFlightApprovalIds = inFlightApprovalIds + approvalId)

    fun applyApprovalResponse(
        response: WatchApprovalDecisionResponse,
        nowEpochSec: Long = System.currentTimeMillis() / 1000L,
    ): WatchCompanionState {
        val nextInFlight = inFlightApprovalIds - response.approvalId
        val nextResponses = approvalResponsesById + (response.approvalId to response)

        if (response.status == WatchApprovalResultStatus.REFUSED_LOCKED) {
            return copy(
                inFlightApprovalIds = nextInFlight,
                approvalResponsesById = nextResponses,
            ).applySummary(WatchSummaryPayload.locked(nowEpochSec))
        }
        if (response.status == WatchApprovalResultStatus.REFUSED_SIGNED_OUT) {
            return copy(
                inFlightApprovalIds = nextInFlight,
                approvalResponsesById = nextResponses,
            ).applySummary(
                WatchSummaryPayload.unauthenticated(
                    serverLabel = summary.serverLabel,
                    nowEpochSec = nowEpochSec,
                ),
            )
        }
        if (response.status.clearsPendingCardLocally) {
            val remaining = summary.pendingApprovals.filter { it.approvalId != response.approvalId }
            val decremented = maxOf(remaining.size, maxOf(0, summary.pendingApprovalsCount - 1))
            val nextCount = if (remaining.size == summary.pendingApprovals.size) {
                summary.pendingApprovalsCount
            } else {
                decremented
            }
            val nextSummary = WatchSummaryPayload.create(
                reachability = summary.reachability,
                serverLabel = summary.serverLabel,
                pendingApprovalsCount = nextCount,
                runningAgentsCount = summary.runningAgentsCount,
                codingAgentsCount = summary.codingAgentsCount,
                pocketAgentsCount = summary.pocketAgentsCount,
                onlineHosts = summary.onlineHosts,
                totalHosts = summary.totalHosts,
                pendingApprovals = remaining,
                updatedAtEpochSec = summary.updatedAtEpochSec,
            )
            return copy(
                summary = nextSummary,
                inFlightApprovalIds = nextInFlight,
                approvalResponsesById = nextResponses,
            )
        }
        return copy(
            inFlightApprovalIds = nextInFlight,
            approvalResponsesById = nextResponses,
        )
    }

    fun applyVoiceCaptureResponse(
        response: WatchVoiceCaptureResponse,
        nowEpochSec: Long = System.currentTimeMillis() / 1000L,
    ): WatchCompanionState = when (response.status) {
        WatchVoiceCaptureResultStatus.REFUSED_LOCKED ->
            copy(lastVoiceCaptureResponse = response).applySummary(WatchSummaryPayload.locked(nowEpochSec))

        WatchVoiceCaptureResultStatus.REFUSED_SIGNED_OUT ->
            copy(lastVoiceCaptureResponse = response).applySummary(
                WatchSummaryPayload.unauthenticated(
                    serverLabel = summary.serverLabel,
                    nowEpochSec = nowEpochSec,
                ),
            )

        else -> copy(lastVoiceCaptureResponse = response)
    }
}
