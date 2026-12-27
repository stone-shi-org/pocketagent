package com.shifamily.pocketagent.core

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import java.net.URI
import java.net.URLDecoder
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.pow

/**
 * Closed enum of high-level route categories signaled by `syncNavState`.
 *
 * Only fixed route categories cross the bridge — never note paths, shell
 * commands, diffs, prompts, transcripts, or file paths.
 */
enum class NativeNavRouteKind(val wireValue: String) {
    HOME("home"),
    AGENTS("agents"),
    NOTES("notes"),
    HUB("hub"),
    CHAT("chat"),
    TERMINAL("terminal"),
    NOTES_BREAKOUT("notes-breakout"),
    INK_BREAKOUT("ink-breakout"),
    OTHER("other");

    /**
     * Top-level views that permit the adaptive Bottom Dock / Navigation Rail.
     *
     * Chat, Terminal, Notes/Ink Breakout, and nested detail routes strictly
     * collapse the chrome even if the web client requests `showDock = true`.
     */
    val allowsBottomDock: Boolean
        get() = when (this) {
            HOME, AGENTS, NOTES, HUB -> true
            CHAT, TERMINAL, NOTES_BREAKOUT, INK_BREAKOUT, OTHER -> false
        }

    /** True on distraction-free Notes or Ink Breakout windows where the Live Status Pill appears. */
    val isBreakout: Boolean
        get() = this == NOTES_BREAKOUT || this == INK_BREAKOUT

    companion object {
        fun fromWire(value: String?): NativeNavRouteKind? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Closed enum of selectable tabs inside the adaptive Bottom Dock / Navigation Rail. */
enum class NativeDockTab(
    val wireValue: String,
    val title: String,
) {
    HOME("home", "Home"),
    AGENTS("agents", "Agents"),
    NOTES("notes", "Notes"),
    HUB("hub", "Hub");

    companion object {
        fun fromWire(value: String?): NativeDockTab? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Material 3 adaptive navigation surface mode chosen from current window width and posture. */
enum class NativeDockLayoutMode {
    /** Floating Material 3 pill docked at the bottom center (compact phones & closed foldables). */
    BOTTOM_DOCK,

    /** Persistent vertical Material 3 NavigationRail on the start edge (tablets & unfolded foldables). */
    NAVIGATION_RAIL,
}

/**
 * Closed enum of agent types displayed in `ApprovalBanner`.
 *
 * Banner copy is strictly derived from this enum so no shell command, diff, tool
 * argument, prompt, transcript, or file path can ever be rendered in native chrome.
 */
enum class NativeApprovalAgentKind(
    val wireValue: String,
    val bannerTitle: String,
    val shortLabel: String,
) {
    CODING("coding", "Coding Agent — Approval needed", "Coding Agent"),
    POCKET("pocket", "Pocket Agent — Approval needed", "Pocket Agent");

    companion object {
        fun fromWire(value: String?): NativeApprovalAgentKind? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Closed enum of voice capture modes signaled by `syncVoiceState`. */
enum class NativeVoiceMode(
    val wireValue: String,
    val displayTitle: String,
    val compactTitle: String,
) {
    GEMINI_LIVE("gemini-live", "Gemini Live", "Gemini Live"),
    LIVE_LISTEN("live-listen", "Live Listen", "Live Listen"),
    DICTATION("dictation", "Note Dictation", "Dictation"),
    PTT("ptt", "Voice Input", "Voice");

    /** Continuous voice modes support Mute/Unmute; push-to-talk only stops. */
    val supportsMute: Boolean
        get() = this != PTT

    companion object {
        fun fromWire(value: String?): NativeVoiceMode? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Closed enum of voice session phases optionally reported in `syncVoiceState`. */
enum class NativeVoicePhase(
    val wireValue: String,
    val displayLabel: String,
) {
    IDLE("idle", "Ready"),
    CONNECTING("connecting", "Connecting…"),
    LISTENING("listening", "Listening"),
    THINKING("thinking", "Thinking…"),
    SPEAKING("speaking", "Speaking"),
    RECONNECTING("reconnecting", "Reconnecting…");

    companion object {
        fun fromWire(value: String?): NativeVoicePhase? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Closed enum of voice turn-boundary events optionally reported in `syncVoiceState`. */
enum class NativeVoiceTurnEvent(val wireValue: String) {
    SPEECH_START("speech-start"),
    TURN_COMPLETE("turn-complete"),
    PENDING_APPROVAL("pending-approval"),
    CLEAR_CAPTIONS("clear-captions");

    companion object {
        fun fromWire(value: String?): NativeVoiceTurnEvent? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Closed enum of speaker roles for optional in-memory voice caption updates. */
enum class NativeVoiceCaptionRole(
    val wireValue: String,
    val displayLabel: String,
) {
    USER("user", "You"),
    ASSISTANT("assistant", "Assistant");

    companion object {
        fun fromWire(value: String?): NativeVoiceCaptionRole? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Optional in-memory caption update validated from `syncVoiceState` (never logged or persisted). */
data class VoiceCaptionUpdate(
    val role: NativeVoiceCaptionRole,
    val text: String,
    val isFinal: Boolean? = null,
    val turnId: String? = null,
)

/** Closed enum of Native -> Web chrome actions dispatched over `pocketagent:native-chrome-action`. */
enum class NativeChromeActionKind(val wireValue: String) {
    DOCK_TAB("dock-tab"),
    QUICK_CAPTURE("quick-capture"),
    APPROVAL_OPEN("approval-open"),
    APPROVAL_ALLOW("approval-allow"),
    APPROVAL_DENY("approval-deny"),
    VOICE_TOGGLE_MUTE("voice-toggle-mute"),
    VOICE_MUTE("voice-mute"),
    VOICE_UNMUTE("voice-unmute"),
    VOICE_STOP("voice-stop"),
    VOICE_INTERRUPT("voice-interrupt"),
    VOICE_PTT_TOGGLE("voice-ptt-toggle"),
    VOICE_START("voice-start"),
    VOICE_MODE_CLOSE("voice-mode-close"),
    STATUS_PILL_OPEN_AGENTS("status-pill-open-agents");

    companion object {
        fun fromWire(value: String?): NativeChromeActionKind? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Provenance tag describing which native chrome surface triggered an action. */
enum class NativeChromeActionSource(val wireValue: String) {
    DOCK("dock"),
    APPROVAL_BANNER("approval-banner"),
    VOICE_HUD("voice-hud"),
    VOICE_MODE("voice-mode"),
    REMOTE_COMMAND("remote-command"),
    STATUS_PILL("status-pill");

    companion object {
        fun fromWire(value: String?): NativeChromeActionSource? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Hardware/Bluetooth/Lock Screen media commands received via Android `MediaSession`. */
enum class NativeRemoteMediaCommand {
    TOGGLE_PLAY_PAUSE,
    PAUSE,
    PLAY,
    STOP,
}

/** Android `MediaSession` command capabilities exposed strictly while a voice lease is held. */
enum class NativeMediaSessionCommand {
    COMMAND_PLAY_PAUSE,
    COMMAND_STOP,
}

/** Explicit user decision buttons on `ApprovalBanner` (zero auto-approve, zero timers). */
enum class NativeApprovalBannerDecision {
    OPEN,
    ALLOW,
    DENY;

    val chromeActionKind: NativeChromeActionKind
        get() = when (this) {
            OPEN -> NativeChromeActionKind.APPROVAL_OPEN
            ALLOW -> NativeChromeActionKind.APPROVAL_ALLOW
            DENY -> NativeChromeActionKind.APPROVAL_DENY
        }
}

/** Result of enqueueing a `showApprovalBanner` message into [NativeApprovalBannerQueue]. */
enum class ApprovalBannerEnqueueResult {
    /** Banner became the frontmost visible banner immediately (trigger `warning` haptic). */
    PRESENTED,

    /** Banner was queued behind an already-visible banner. */
    QUEUED,

    /** Banner `approvalId` was already tracked (refreshed in place without re-alerting). */
    DUPLICATE,

    /** App Lock was active; banner is deferred without displaying or firing haptics until unlock. */
    DEFERRED_WHILE_LOCKED,
}

/** Four screen corners to which the draggable tablet/foldable Live Status Pill snaps cleanly. */
enum class LiveStatusPillCorner {
    TOP_START,
    TOP_END,
    BOTTOM_START,
    BOTTOM_END,
}

/** Validated `syncNavState` bridge payload. */
data class NavStateSyncPayload(
    val routeKind: NativeNavRouteKind,
    val isHub: Boolean,
    val activeTab: NativeDockTab?,
    val pendingApprovals: Int,
    val runningAgents: Int,
    val showDock: Boolean,
) {
    companion object {
        val EMPTY = NavStateSyncPayload(
            routeKind = NativeNavRouteKind.OTHER,
            isHub = false,
            activeTab = null,
            pendingApprovals = 0,
            runningAgents = 0,
            showDock = false,
        )
    }
}

/**
 * Validated `showApprovalBanner` bridge payload.
 * Privacy-minimal: opaque IDs (`<= 128` chars), closed agent kind, and safe relative `#/...` route only.
 */
data class ApprovalBannerPayload(
    val approvalId: String,
    val sessionId: String,
    val hostId: String? = null,
    val agentKind: NativeApprovalAgentKind,
    val url: String,
)

/** Validated `dismissApprovalBanner` bridge payload. */
data class DismissApprovalBannerPayload(
    val approvalId: String,
)

/** Validated `syncVoiceState` bridge payload. */
data class VoiceStateSyncPayload(
    val active: Boolean,
    val mode: NativeVoiceMode?,
    val muted: Boolean,
    val level: Double,
    val playbackLevel: Double = 0.0,
    val phase: NativeVoicePhase? = null,
    val caption: VoiceCaptionUpdate? = null,
    val turnEvent: NativeVoiceTurnEvent? = null,
) {
    companion object {
        val INACTIVE = VoiceStateSyncPayload(
            active = false,
            mode = null,
            muted = false,
            level = 0.0,
        )
    }
}

/** Payload dispatched on `window` as `CustomEvent('pocketagent:native-chrome-action')`. */
data class NativeChromeActionPayload(
    val action: NativeChromeActionKind,
    val tab: NativeDockTab? = null,
    val approvalId: String? = null,
    val sessionId: String? = null,
    val hostId: String? = null,
    val agentKind: NativeApprovalAgentKind? = null,
    val url: String? = null,
    val source: NativeChromeActionSource,
) {
    fun toJson(): String = Json.encodeToString(
        buildJsonObject {
            put("action", action.wireValue)
            if (tab != null) put("tab", tab.wireValue)
            if (approvalId != null) put("approvalId", approvalId)
            if (sessionId != null) put("sessionId", sessionId)
            if (hostId != null) put("hostId", hostId)
            if (agentKind != null) put("agentKind", agentKind.wireValue)
            if (url != null) put("url", url)
            put("source", source.wireValue)
        },
    )
}

/**
 * Pure Lock Screen / MediaSession metadata snapshot derived from active voice state.
 * Carries strictly fixed generic strings — never transcripts, prompts, commands, or secrets.
 */
data class VoiceNowPlayingSnapshot(
    val title: String,
    val subtitle: String,
    val playbackRate: Double,
    val isLiveStream: Boolean = true,
) {
    val isPlaying: Boolean
        get() = playbackRate > 0.0
}

/** Hard caps and strict key allowlists for PA-375 privacy-safe native chrome messages. */
object NativeChromeLimits {
    const val MAX_COUNT: Int = 999
    const val MAX_ID_LENGTH: Int = 128
    const val MAX_URL_LENGTH: Int = 512
    const val MAX_APPROVAL_QUEUE_DEPTH: Int = 20
    const val MAX_VOICE_CAPTION_LENGTH: Int = 280
    const val MAX_VOICE_TURN_ID_LENGTH: Int = 64
    const val SOFT_KEYBOARD_MIN_HEIGHT_DP: Float = 80f

    val SYNC_NAV_STATE_KEYS: Set<String> = setOf(
        "type",
        "routeKind",
        "isHub",
        "activeTab",
        "pendingApprovals",
        "runningAgents",
        "showDock",
    )

    val SHOW_APPROVAL_BANNER_KEYS: Set<String> = setOf(
        "type",
        "approvalId",
        "sessionId",
        "hostId",
        "agentKind",
        "url",
    )

    val DISMISS_APPROVAL_BANNER_KEYS: Set<String> = setOf(
        "type",
        "approvalId",
    )

    val SYNC_VOICE_STATE_KEYS: Set<String> = setOf(
        "type",
        "active",
        "mode",
        "muted",
        "level",
        "playbackLevel",
        "phase",
        "caption",
        "turnEvent",
    )

    val VOICE_CAPTION_KEYS: Set<String> = setOf(
        "role",
        "text",
        "isFinal",
        "turnId",
    )
}

/** Strict allowlist, closed-enum, and privacy-bound validator for PA-375 bridge payloads. */
object NativeChromeValidator {
    private val sensitiveQueryParamNames: Set<String> = setOf(
        "token",
        "secret",
        "auth",
        "password",
        "passwd",
        "key",
        "apikey",
        "api_key",
        "cookie",
        "session",
        "prompt",
        "command",
        "cmd",
        "diff",
        "body",
    )

    fun isValidOpaqueId(raw: String): Boolean {
        if (raw.isEmpty() || raw.length > NativeChromeLimits.MAX_ID_LENGTH) return false
        return raw.all { ch ->
            ch in '0'..'9' ||
                ch in 'A'..'Z' ||
                ch in 'a'..'z' ||
                ch == '-' ||
                ch == '.' ||
                ch == ':' ||
                ch == '_'
        }
    }

    fun decodeSyncNavState(obj: JsonObject): NavStateSyncPayload {
        rejectExtraKeys(obj, NativeChromeLimits.SYNC_NAV_STATE_KEYS)

        val rawRouteKind = obj.requireString("routeKind")
        val routeKind = NativeNavRouteKind.fromWire(rawRouteKind)
            ?: throw BridgeMessageError.InvalidField("routeKind")

        val isHub = obj.requireBool("isHub")
        val showDock = obj.requireBool("showDock")
        val pendingApprovals = obj.requireBoundedInt(
            field = "pendingApprovals",
            min = 0,
            max = NativeChromeLimits.MAX_COUNT,
        )
        val runningAgents = obj.requireBoundedInt(
            field = "runningAgents",
            min = 0,
            max = NativeChromeLimits.MAX_COUNT,
        )

        val activeTab: NativeDockTab? = when (val rawTab = obj["activeTab"]) {
            null, is JsonNull -> null
            else -> {
                val prim = rawTab as? JsonPrimitive
                if (prim == null || !prim.isString) {
                    throw BridgeMessageError.InvalidField("activeTab")
                }
                NativeDockTab.fromWire(prim.contentOrNull)
                    ?: throw BridgeMessageError.InvalidField("activeTab")
            }
        }

        return NavStateSyncPayload(
            routeKind = routeKind,
            isHub = isHub,
            activeTab = activeTab,
            pendingApprovals = pendingApprovals,
            runningAgents = runningAgents,
            showDock = showDock,
        )
    }

    fun decodeShowApprovalBanner(
        obj: JsonObject,
        originGuard: OriginGuard?,
    ): ApprovalBannerPayload {
        rejectExtraKeys(obj, NativeChromeLimits.SHOW_APPROVAL_BANNER_KEYS)

        val approvalId = obj.requireString("approvalId").trim()
        if (!isValidOpaqueId(approvalId)) {
            throw BridgeMessageError.InvalidField("approvalId")
        }

        val sessionId = obj.requireString("sessionId").trim()
        if (!isValidOpaqueId(sessionId)) {
            throw BridgeMessageError.InvalidField("sessionId")
        }

        val hostId: String? = when (val rawHost = obj["hostId"]) {
            null, is JsonNull -> null
            else -> {
                val prim = rawHost as? JsonPrimitive
                if (prim == null || !prim.isString) {
                    throw BridgeMessageError.InvalidField("hostId")
                }
                val trimmedHost = prim.contentOrNull.orEmpty().trim()
                if (trimmedHost.isEmpty()) {
                    null
                } else {
                    if (!isValidOpaqueId(trimmedHost)) {
                        throw BridgeMessageError.InvalidField("hostId")
                    }
                    trimmedHost
                }
            }
        }

        val rawAgentKind = obj.requireString("agentKind")
        val agentKind = NativeApprovalAgentKind.fromWire(rawAgentKind)
            ?: throw BridgeMessageError.InvalidField("agentKind")

        val trimmedUrl = obj.requireString("url").trim()
        if (trimmedUrl.isEmpty() || trimmedUrl.length > NativeChromeLimits.MAX_URL_LENGTH) {
            throw BridgeMessageError.InvalidField("url")
        }
        val normalizedHashRoute = validateAndExtractSafeHashRoute(trimmedUrl, originGuard)
            ?: throw BridgeMessageError.UnsafeUrl(trimmedUrl)

        if (containsSensitiveQueryParameter(normalizedHashRoute)) {
            throw BridgeMessageError.UnsafeUrl(trimmedUrl)
        }

        return ApprovalBannerPayload(
            approvalId = approvalId,
            sessionId = sessionId,
            hostId = hostId,
            agentKind = agentKind,
            url = normalizedHashRoute,
        )
    }

    fun decodeDismissApprovalBanner(obj: JsonObject): DismissApprovalBannerPayload {
        rejectExtraKeys(obj, NativeChromeLimits.DISMISS_APPROVAL_BANNER_KEYS)

        val approvalId = obj.requireString("approvalId").trim()
        if (!isValidOpaqueId(approvalId)) {
            throw BridgeMessageError.InvalidField("approvalId")
        }
        return DismissApprovalBannerPayload(approvalId = approvalId)
    }

    fun decodeSyncVoiceState(obj: JsonObject): VoiceStateSyncPayload {
        rejectExtraKeys(obj, NativeChromeLimits.SYNC_VOICE_STATE_KEYS)

        val active = obj.requireBool("active")
        val muted = obj.requireBool("muted")
        val level = obj.requireBoundedDouble("level", min = 0.0, max = 1.0)

        val playbackLevel = when (obj["playbackLevel"]) {
            null, is JsonNull -> 0.0
            else -> obj.requireBoundedDouble("playbackLevel", min = 0.0, max = 1.0)
        }

        val phase: NativeVoicePhase? = when (val rawPhase = obj["phase"]) {
            null, is JsonNull -> null
            else -> {
                val prim = rawPhase as? JsonPrimitive
                if (prim == null || !prim.isString) {
                    throw BridgeMessageError.InvalidField("phase")
                }
                NativeVoicePhase.fromWire(prim.contentOrNull)
                    ?: throw BridgeMessageError.InvalidField("phase")
            }
        }

        val caption: VoiceCaptionUpdate? = when (val rawCaption = obj["caption"]) {
            null, is JsonNull -> null
            is JsonObject -> decodeVoiceCaption(rawCaption)
            else -> throw BridgeMessageError.InvalidField("caption")
        }

        val turnEvent: NativeVoiceTurnEvent? = when (val rawEvent = obj["turnEvent"]) {
            null, is JsonNull -> null
            else -> {
                val prim = rawEvent as? JsonPrimitive
                if (prim == null || !prim.isString) {
                    throw BridgeMessageError.InvalidField("turnEvent")
                }
                NativeVoiceTurnEvent.fromWire(prim.contentOrNull)
                    ?: throw BridgeMessageError.InvalidField("turnEvent")
            }
        }

        val mode: NativeVoiceMode? = when (val rawMode = obj["mode"]) {
            null, is JsonNull -> {
                if (active) throw BridgeMessageError.InvalidField("mode")
                null
            }

            else -> {
                val prim = rawMode as? JsonPrimitive
                if (prim == null || !prim.isString) {
                    throw BridgeMessageError.InvalidField("mode")
                }
                NativeVoiceMode.fromWire(prim.contentOrNull)
                    ?: throw BridgeMessageError.InvalidField("mode")
            }
        }

        return VoiceStateSyncPayload(
            active = active,
            mode = mode,
            muted = muted,
            level = level,
            playbackLevel = playbackLevel,
            phase = phase,
            caption = caption,
            turnEvent = turnEvent,
        )
    }

    private fun decodeVoiceCaption(obj: JsonObject): VoiceCaptionUpdate {
        rejectExtraKeys(obj, NativeChromeLimits.VOICE_CAPTION_KEYS)
        val rawRole = obj.requireString("role")
        val role = NativeVoiceCaptionRole.fromWire(rawRole)
            ?: throw BridgeMessageError.InvalidField("caption.role")
        val rawText = obj.requireString("text")
        val cleanText = sanitizeBoundedCaptionText(rawText, NativeChromeLimits.MAX_VOICE_CAPTION_LENGTH)

        val isFinal: Boolean? = when (val rawFinal = obj["isFinal"]) {
            null, is JsonNull -> null
            else -> {
                val prim = rawFinal as? JsonPrimitive
                if (prim == null || prim.isString) {
                    throw BridgeMessageError.InvalidField("caption.isFinal")
                }
                prim.booleanOrNull ?: throw BridgeMessageError.InvalidField("caption.isFinal")
            }
        }

        val turnId: String? = when (val rawTurnId = obj["turnId"]) {
            null, is JsonNull -> null
            else -> {
                val prim = rawTurnId as? JsonPrimitive
                if (prim == null || !prim.isString) {
                    throw BridgeMessageError.InvalidField("caption.turnId")
                }
                val trimmed = prim.contentOrNull.orEmpty().trim()
                if (trimmed.isEmpty()) {
                    null
                } else {
                    if (trimmed.length > NativeChromeLimits.MAX_VOICE_TURN_ID_LENGTH || !isValidOpaqueId(trimmed)) {
                        throw BridgeMessageError.InvalidField("caption.turnId")
                    }
                    trimmed
                }
            }
        }

        return VoiceCaptionUpdate(
            role = role,
            text = cleanText,
            isFinal = isFinal,
            turnId = turnId,
        )
    }

    private fun validateAndExtractSafeHashRoute(
        trimmedUrl: String,
        originGuard: OriginGuard?,
    ): String? {
        if (trimmedUrl.any { it.code < 0x20 || it.code == 0x7f || it == '\\' }) return null

        if (trimmedUrl.startsWith("#") || trimmedUrl.startsWith("/#")) {
            return DeepLinkRouter.normalizeHashRoute(trimmedUrl)
        }

        val lower = trimmedUrl.lowercase()
        if (lower.startsWith("http://") || lower.startsWith("https://")) {
            if (originGuard == null || !originGuard.isSameOriginNavigation(trimmedUrl)) {
                return null
            }
            val uri = try {
                URI(trimmedUrl)
            } catch (_: Exception) {
                return null
            }
            val fragment = uri.rawFragment
            if (fragment.isNullOrEmpty()) return null
            return DeepLinkRouter.normalizeHashRoute("#$fragment")
        }

        return null
    }

    internal fun containsSensitiveQueryParameter(route: String): Boolean {
        val qIdx = route.indexOf('?')
        if (qIdx < 0) return false
        val query = route.substring(qIdx + 1)
        for (part in query.split('&')) {
            val rawName = part.substringBefore('=')
            val decodedName = try {
                URLDecoder.decode(rawName, Charsets.UTF_8.name())
            } catch (_: Exception) {
                rawName
            }
            if (rawName.lowercase() in sensitiveQueryParamNames ||
                decodedName.lowercase() in sensitiveQueryParamNames
            ) {
                return true
            }
        }
        return false
    }

    private fun rejectExtraKeys(obj: JsonObject, allowed: Set<String>) {
        for (key in obj.keys.sorted()) {
            if (key !in allowed) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }
    }

    private fun JsonObject.requireString(field: String): String {
        val prim = this[field] as? JsonPrimitive
            ?: throw BridgeMessageError.InvalidField(field)
        if (!prim.isString) throw BridgeMessageError.InvalidField(field)
        return prim.contentOrNull ?: throw BridgeMessageError.InvalidField(field)
    }

    private fun JsonObject.requireBool(field: String): Boolean {
        val prim = this[field] as? JsonPrimitive
            ?: throw BridgeMessageError.InvalidField(field)
        if (prim.isString) throw BridgeMessageError.InvalidField(field)
        return prim.booleanOrNull ?: throw BridgeMessageError.InvalidField(field)
    }

    private fun JsonObject.requireBoundedInt(field: String, min: Int, max: Int): Int {
        val prim = this[field] as? JsonPrimitive
            ?: throw BridgeMessageError.InvalidField(field)
        if (prim.isString || prim.booleanOrNull != null) {
            throw BridgeMessageError.InvalidField(field)
        }
        val d = prim.doubleOrNull ?: throw BridgeMessageError.InvalidField(field)
        if (!d.isFinite() || floor(d) != d || d < min.toDouble() || d > max.toDouble()) {
            throw BridgeMessageError.InvalidField(field)
        }
        return d.toInt()
    }

    private fun JsonObject.requireBoundedDouble(field: String, min: Double, max: Double): Double {
        val prim = this[field] as? JsonPrimitive
            ?: throw BridgeMessageError.InvalidField(field)
        if (prim.isString || prim.booleanOrNull != null) {
            throw BridgeMessageError.InvalidField(field)
        }
        val d = prim.doubleOrNull ?: throw BridgeMessageError.InvalidField(field)
        if (!d.isFinite() || d < min || d > max) {
            throw BridgeMessageError.InvalidField(field)
        }
        return d
    }

    private fun sanitizeBoundedCaptionText(raw: String, maxCodePoints: Int): String {
        val collapsed = raw.replace(Regex("[\\r\\n\\t\\u0000-\\u001f\\u007f-\\u009f]+"), " ").trim()
        if (collapsed.isEmpty()) return ""
        val sb = StringBuilder()
        var count = 0
        var i = 0
        while (i < collapsed.length && count < maxCodePoints) {
            val cp = collapsed.codePointAt(i)
            val charCount = Character.charCount(cp)
            if (Character.isValidCodePoint(cp) && cp !in 0xD800..0xDFFF) {
                sb.appendCodePoint(cp)
                count += 1
            }
            i += charCount
        }
        return sb.toString().trim()
    }
}

// ============================================================================
// Pure Kotlin/JVM State Machines (unit-testable in :core:test)
// ============================================================================

/**
 * Pure state machine governing adaptive Material 3 Bottom Dock (compact phone / closed foldable)
 * and persistent NavigationRail (tablet / unfolded foldable) visibility, tabs, badge formatting,
 * IME/lock collapse rules, and `html.android-native[data-native-dock='visible']` sync.
 */
data class NativeDockStateMachine(
    val nav: NavStateSyncPayload = NavStateSyncPayload.EMPTY,
    val isAuthenticated: Boolean = false,
    val isLocked: Boolean = false,
    val isKeyboardVisible: Boolean = false,
    val isPresentedAsSheet: Boolean = false,
    val hasLoadError: Boolean = false,
    val layoutMode: NativeDockLayoutMode = NativeDockLayoutMode.BOTTOM_DOCK,
) {
    /** True when the active route and auth/error state qualify for adaptive navigation chrome. */
    val isRouteEligibleForChrome: Boolean
        get() = isAuthenticated &&
            !isPresentedAsSheet &&
            !hasLoadError &&
            nav.showDock &&
            nav.routeKind.allowsBottomDock

    /**
     * Adaptive dock / rail is visible ONLY on authenticated top-level views while unlocked,
     * without an open IME soft keyboard, modal sheet presentation, or load error.
     */
    val isVisible: Boolean
        get() = isRouteEligibleForChrome && !isLocked && !isKeyboardVisible

    /** True strictly when rendering the floating Material 3 bottom pill dock (compact screens). */
    val isBottomDockVisible: Boolean
        get() = isVisible && layoutMode == NativeDockLayoutMode.BOTTOM_DOCK

    /** True strictly when rendering the persistent Material 3 NavigationRail (expanded screens). */
    val isNavigationRailVisible: Boolean
        get() = isVisible && layoutMode == NativeDockLayoutMode.NAVIGATION_RAIL

    /**
     * WebView reserves matching bottom clearance (`html.android-native[data-native-dock='visible']`)
     * strictly while the floating Bottom Dock overlays the bottom edge of the WebView.
     * Collapses immediately on Chat, Terminal, Breakout, IME open, App Lock, load error, or when
     * NavigationRail sits beside the WebView in a Row without bottom overlap.
     */
    val shouldReserveBottomInset: Boolean
        get() = isBottomDockVisible

    /**
     * Shows the slim top server-switcher header bar when the adaptive chrome is not active for
     * the current route (Login, Chat, Terminal, Load Error), deliberately independent of
     * `isKeyboardVisible` so opening the IME on Home/Notes never shifts the WebView downward.
     */
    val shouldShowTopServerBar: Boolean
        get() = !isLocked && !isPresentedAsSheet && !isRouteEligibleForChrome

    val visibleTabs: List<NativeDockTab>
        get() = if (nav.isHub) {
            listOf(NativeDockTab.HOME, NativeDockTab.AGENTS, NativeDockTab.NOTES, NativeDockTab.HUB)
        } else {
            listOf(NativeDockTab.HOME, NativeDockTab.AGENTS, NativeDockTab.NOTES)
        }

    val pendingApprovalsBadgeText: String?
        get() = when {
            nav.pendingApprovals <= 0 -> null
            nav.pendingApprovals > 99 -> "99+"
            else -> nav.pendingApprovals.toString()
        }

    fun actionForTabTap(tab: NativeDockTab): NativeChromeActionPayload? {
        if (!AppLockPolicy.allows(NativeChromeActionKind.DOCK_TAB, isLocked = isLocked)) {
            return null
        }
        if (tab == NativeDockTab.HUB && !nav.isHub) {
            return null
        }
        return NativeChromeActionPayload(
            action = NativeChromeActionKind.DOCK_TAB,
            tab = tab,
            source = NativeChromeActionSource.DOCK,
        )
    }

    fun actionForQuickCapture(): NativeChromeActionPayload? {
        if (!AppLockPolicy.allows(NativeChromeActionKind.QUICK_CAPTURE, isLocked = isLocked)) {
            return null
        }
        return NativeChromeActionPayload(
            action = NativeChromeActionKind.QUICK_CAPTURE,
            source = NativeChromeActionSource.DOCK,
        )
    }

    fun actionForVoiceTap(): NativeChromeActionPayload? {
        if (!AppLockPolicy.allows(NativeChromeActionKind.VOICE_START, isLocked = isLocked)) {
            return null
        }
        return NativeChromeActionPayload(
            action = NativeChromeActionKind.VOICE_START,
            source = NativeChromeActionSource.DOCK,
        )
    }

    fun inboxTargetHashRoute(): String? {
        if (!AppLockPolicy.allows(NativeChromeActionKind.DOCK_TAB, isLocked = isLocked)) {
            return null
        }
        return if (nav.isHub) "#/hub/agents" else "#/agents"
    }

    fun clearedOnLogoutOrServerSwitch(): NativeDockStateMachine = copy(
        nav = NavStateSyncPayload.EMPTY,
        isAuthenticated = false,
        isKeyboardVisible = false,
    )

    companion object {
        /**
         * Chooses compact floating Bottom Dock (`pixel`, closed `fold`, narrow split-screen)
         * vs persistent NavigationRail (`tablet`, unfolded `fold` with `windowWidthDp >= 600dp`).
         */
        fun resolveLayoutMode(layoutProfile: DeviceLayoutProfile): NativeDockLayoutMode =
            if (layoutProfile.windowWidthDp >= DeviceLayoutProfile.EXPANDED_WIDTH_DP &&
                layoutProfile.layoutKind != DeviceLayoutKind.FOLD_CLOSED
            ) {
                NativeDockLayoutMode.NAVIGATION_RAIL
            } else {
                NativeDockLayoutMode.BOTTOM_DOCK
            }

        /**
         * Returns true when the visible IME height above the navigation bar indicates an active
         * soft keyboard (`>= 80dp`), ignoring tiny hardware-keyboard suggestion strips.
         */
        fun isSoftKeyboardOpen(imeVisibleHeightDp: Float): Boolean =
            imeVisibleHeightDp.isFinite() && imeVisibleHeightDp >= NativeChromeLimits.SOFT_KEYBOARD_MIN_HEIGHT_DP
    }
}

/**
 * Pure FIFO approval banner queue enforcing:
 * - Never auto-approve (zero timers, explicit human tap required).
 * - Strict App Lock gating (hidden while locked; incoming banners defer until unlock;
 *   Open/Allow/Deny actions strictly denied while locked; dismiss works while locked so
 *   already-resolved approvals never flash on unlock).
 * - Bounded queue capacity ([NativeChromeLimits.MAX_APPROVAL_QUEUE_DEPTH]).
 */
data class NativeApprovalBannerQueue(
    val visibleQueue: List<ApprovalBannerPayload> = emptyList(),
    val deferredQueue: List<ApprovalBannerPayload> = emptyList(),
) {
    fun currentBanner(isLocked: Boolean): ApprovalBannerPayload? =
        if (isLocked) null else visibleQueue.firstOrNull()

    fun additionalQueuedCount(isLocked: Boolean): Int =
        if (isLocked) 0 else (visibleQueue.size - 1).coerceAtLeast(0)

    fun enqueue(
        banner: ApprovalBannerPayload,
        isLocked: Boolean,
    ): Pair<NativeApprovalBannerQueue, ApprovalBannerEnqueueResult> {
        val visibleIdx = visibleQueue.indexOfFirst { it.approvalId == banner.approvalId }
        if (visibleIdx >= 0) {
            val updated = visibleQueue.toMutableList().apply { this[visibleIdx] = banner }
            return copy(visibleQueue = updated) to ApprovalBannerEnqueueResult.DUPLICATE
        }
        val deferredIdx = deferredQueue.indexOfFirst { it.approvalId == banner.approvalId }
        if (deferredIdx >= 0) {
            val updated = deferredQueue.toMutableList().apply { this[deferredIdx] = banner }
            return copy(deferredQueue = updated) to ApprovalBannerEnqueueResult.DUPLICATE
        }

        if (isLocked) {
            val nextDeferred = deferredQueue.toMutableList()
            if (nextDeferred.size >= NativeChromeLimits.MAX_APPROVAL_QUEUE_DEPTH) {
                nextDeferred.removeAt(0)
            }
            nextDeferred.add(banner)
            return copy(deferredQueue = nextDeferred) to ApprovalBannerEnqueueResult.DEFERRED_WHILE_LOCKED
        }

        val wasEmpty = visibleQueue.isEmpty()
        val nextVisible = visibleQueue.toMutableList()
        if (nextVisible.size >= NativeChromeLimits.MAX_APPROVAL_QUEUE_DEPTH) {
            nextVisible.removeAt(0)
        }
        nextVisible.add(banner)
        val result = if (wasEmpty) {
            ApprovalBannerEnqueueResult.PRESENTED
        } else {
            ApprovalBannerEnqueueResult.QUEUED
        }
        return copy(visibleQueue = nextVisible) to result
    }

    /**
     * Promotes deferred banners into the visible queue upon unlock.
     * Returns `(updatedQueue, shouldTriggerWarningHaptic)` where the boolean is `true`
     * iff a newly visible head banner appeared.
     */
    fun promoteDeferredOnUnlock(isLocked: Boolean): Pair<NativeApprovalBannerQueue, Boolean> {
        if (isLocked || deferredQueue.isEmpty()) return this to false
        val previousHeadId = visibleQueue.firstOrNull()?.approvalId
        val nextVisible = visibleQueue.toMutableList()
        for (banner in deferredQueue) {
            val existingIdx = nextVisible.indexOfFirst { it.approvalId == banner.approvalId }
            if (existingIdx >= 0) {
                nextVisible[existingIdx] = banner
                continue
            }
            if (nextVisible.size >= NativeChromeLimits.MAX_APPROVAL_QUEUE_DEPTH) {
                nextVisible.removeAt(0)
            }
            nextVisible.add(banner)
        }
        val newHeadId = nextVisible.firstOrNull()?.approvalId
        val shouldAlert = newHeadId != null && newHeadId != previousHeadId
        return copy(visibleQueue = nextVisible, deferredQueue = emptyList()) to shouldAlert
    }

    /**
     * Dismisses an approval banner by ID from both visible and deferred queues
     * (allowed even while locked so resolved approvals never flash on unlock).
     */
    fun dismiss(approvalId: String): Pair<NativeApprovalBannerQueue, Boolean> {
        val nextVisible = visibleQueue.filterNot { it.approvalId == approvalId }
        val nextDeferred = deferredQueue.filterNot { it.approvalId == approvalId }
        val changed = nextVisible.size != visibleQueue.size || nextDeferred.size != deferredQueue.size
        return copy(visibleQueue = nextVisible, deferredQueue = nextDeferred) to changed
    }

    /** Hides the visible head banner locally without deciding (never approves or denies). */
    fun dismissCurrentLocallyWithoutDecision(isLocked: Boolean): Pair<NativeApprovalBannerQueue, Boolean> {
        if (isLocked || visibleQueue.isEmpty()) return this to false
        return copy(visibleQueue = visibleQueue.drop(1)) to true
    }

    /**
     * Processes an explicit human tap on Open / Allow / Deny.
     * Strictly returns `null` when `isLocked` is true (never defers Allow/Deny, never auto-approves).
     */
    fun triggerDecision(
        decision: NativeApprovalBannerDecision,
        isLocked: Boolean,
    ): Pair<NativeApprovalBannerQueue, NativeChromeActionPayload?> {
        if (!AppLockPolicy.allows(decision.chromeActionKind, isLocked = isLocked) || visibleQueue.isEmpty()) {
            return this to null
        }
        val banner = visibleQueue.first()
        val payload = NativeChromeActionPayload(
            action = decision.chromeActionKind,
            approvalId = banner.approvalId,
            sessionId = banner.sessionId,
            hostId = banner.hostId,
            agentKind = banner.agentKind,
            url = banner.url,
            source = NativeChromeActionSource.APPROVAL_BANNER,
        )
        return copy(visibleQueue = visibleQueue.drop(1)) to payload
    }

    fun cleared(): NativeApprovalBannerQueue = NativeApprovalBannerQueue()
}

/**
 * Pure state machine governing `VoiceHUD`, Android `MediaSession` Now Playing metadata,
 * and Bluetooth earbud / Lock Screen `COMMAND_PLAY_PAUSE` & `COMMAND_STOP` command routing.
 */
data class NativeVoiceHUDStateMachine(
    val voice: VoiceStateSyncPayload = VoiceStateSyncPayload.INACTIVE,
    val hasAudioLease: Boolean = false,
) {
    /** Floating Voice HUD is visible only while active and unlocked. */
    fun isHudVisible(isLocked: Boolean): Boolean =
        !isLocked && voice.active && voice.mode != null

    /** Android `MediaSession` is created & active strictly while a voice lease is held. */
    val shouldRegisterMediaSession: Boolean
        get() = hasAudioLease

    /** Supported `MediaSession` Bluetooth/media commands strictly while a voice lease is held. */
    val supportedMediaCommands: Set<NativeMediaSessionCommand>
        get() = if (hasAudioLease) {
            setOf(
                NativeMediaSessionCommand.COMMAND_PLAY_PAUSE,
                NativeMediaSessionCommand.COMMAND_STOP,
            )
        } else {
            emptySet()
        }

    /**
     * Now Playing metadata is published strictly while a voice lease is held and
     * cleared immediately (`null`) when the lease releases. Strictly generic copy only.
     */
    val nowPlayingSnapshot: VoiceNowPlayingSnapshot?
        get() {
            if (!hasAudioLease) return null
            val title = voice.mode?.displayTitle ?: "PocketAgent Voice"
            val subtitle = if (voice.muted) "PocketAgent · Muted" else "PocketAgent · Live"
            return VoiceNowPlayingSnapshot(
                title = title,
                subtitle = subtitle,
                playbackRate = if (voice.muted) 0.0 else 1.0,
                isLiveStream = true,
            )
        }

    fun withVoiceSync(payload: VoiceStateSyncPayload): NativeVoiceHUDStateMachine =
        copy(voice = payload)

    fun withAudioLease(active: Boolean): NativeVoiceHUDStateMachine =
        if (active) {
            copy(hasAudioLease = true)
        } else {
            copy(hasAudioLease = false, voice = VoiceStateSyncPayload.INACTIVE)
        }

    fun cleared(): NativeVoiceHUDStateMachine = NativeVoiceHUDStateMachine()

    fun actionForHudToggleMute(isLocked: Boolean): NativeChromeActionPayload? {
        if (!AppLockPolicy.allows(NativeChromeActionKind.VOICE_TOGGLE_MUTE, isLocked = isLocked) ||
            !voice.active ||
            voice.mode?.supportsMute != true
        ) {
            return null
        }
        return NativeChromeActionPayload(
            action = NativeChromeActionKind.VOICE_TOGGLE_MUTE,
            source = NativeChromeActionSource.VOICE_HUD,
        )
    }

    fun actionForHudStop(isLocked: Boolean): NativeChromeActionPayload? {
        if (!AppLockPolicy.allows(NativeChromeActionKind.VOICE_STOP, isLocked = isLocked) ||
            !voice.active
        ) {
            return null
        }
        return NativeChromeActionPayload(
            action = NativeChromeActionKind.VOICE_STOP,
            source = NativeChromeActionSource.VOICE_HUD,
        )
    }

    /**
     * Resolves Bluetooth earbud / Lock Screen `MediaSession` commands strictly while a voice
     * lease is held.
     *
     * - Without an active lease, every command is ignored (`null`).
     * - When App Lock is OFF (`isLocked == false`), all 4 commands work hands-free.
     * - When App Lock is active (`isLocked == true`), only silencing/stopping (`STOP`, `PAUSE`,
     *   or `TOGGLE_PLAY_PAUSE` while unmuted) is allowed; unmuting (`PLAY` or toggling while
     *   muted) is strictly denied.
     */
    fun actionForRemoteCommand(
        command: NativeRemoteMediaCommand,
        isLocked: Boolean,
    ): NativeChromeActionPayload? {
        val kind = AppLockPolicy.resolveRemoteVoiceCommand(
            command = command,
            isLocked = isLocked,
            isMuted = voice.muted,
            hasActiveAudioLease = hasAudioLease,
        ) ?: return null
        return NativeChromeActionPayload(
            action = kind,
            source = NativeChromeActionSource.REMOTE_COMMAND,
        )
    }

    companion object {
        private const val BASELINE_BAR_HEIGHT = 0.18

        /** Computes normalized reactive level bar heights (`0.18..1.0`) for `VoiceHUD`. */
        fun barLevels(
            level: Double,
            muted: Boolean,
            barCount: Int = 5,
        ): List<Double> {
            val count = barCount.coerceAtLeast(1)
            if (muted || !level.isFinite() || level <= 0.001) {
                return List(count) { BASELINE_BAR_HEIGHT }
            }
            val clamped = level.coerceIn(0.0, 1.0)
            // Emphasize quiet conversational RMS (~0.02..0.25) smoothly without clipping.
            val shaped = clamped.pow(0.55).coerceAtMost(1.0)
            val mid = (count - 1) / 2.0
            return (0 until count).map { index ->
                val distance = if (mid > 0.0) abs(index - mid) / mid else 0.0
                val weight = 1.0 - (distance * 0.42)
                (BASELINE_BAR_HEIGHT + (1.0 - BASELINE_BAR_HEIGHT) * shaped * weight)
                    .coerceIn(BASELINE_BAR_HEIGHT, 1.0)
            }
        }
    }
}

/**
 * Pure state machine governing `LiveStatusPill` on Tablet / unfolded Foldable Notes & Ink
 * Breakout windows whenever background agents are running or waiting on an approval.
 */
data class NativeLiveStatusPillStateMachine(
    val nav: NavStateSyncPayload = NavStateSyncPayload.EMPTY,
    val isLargeScreen: Boolean = false,
    val isAuthenticated: Boolean = false,
    val isLocked: Boolean = false,
    val hasLoadError: Boolean = false,
    val isCollapsed: Boolean = false,
) {
    val isVisible: Boolean
        get() = isLargeScreen &&
            isAuthenticated &&
            !isLocked &&
            !hasLoadError &&
            nav.routeKind.isBreakout &&
            (nav.runningAgents > 0 || nav.pendingApprovals > 0)

    val hasPendingApprovals: Boolean
        get() = nav.pendingApprovals > 0

    val collapsedBadgeCount: Int
        get() = if (nav.pendingApprovals > 0) nav.pendingApprovals else nav.runningAgents

    val statusLabel: String?
        get() {
            val approvals = nav.pendingApprovals
            val running = nav.runningAgents
            if (approvals <= 0 && running <= 0) return null
            val approvalText = if (approvals == 1) "1 approval waiting" else "$approvals approvals waiting"
            val runningText = if (running == 1) "1 agent running" else "$running agents running"
            return when {
                approvals > 0 && running > 0 -> "$approvalText · $running running"
                approvals > 0 -> approvalText
                else -> runningText
            }
        }

    val agentsTargetHashRoute: String
        get() = if (nav.isHub) "#/hub/agents" else "#/agents"

    fun actionForTapOpenAgents(): NativeChromeActionPayload? {
        if (!AppLockPolicy.allows(NativeChromeActionKind.STATUS_PILL_OPEN_AGENTS, isLocked = isLocked) ||
            !isVisible
        ) {
            return null
        }
        return NativeChromeActionPayload(
            action = NativeChromeActionKind.STATUS_PILL_OPEN_AGENTS,
            url = agentsTargetHashRoute,
            source = NativeChromeActionSource.STATUS_PILL,
        )
    }

    fun clearedOnLogoutOrServerSwitch(): NativeLiveStatusPillStateMachine = copy(
        nav = NavStateSyncPayload.EMPTY,
        isAuthenticated = false,
        isCollapsed = false,
    )

    companion object {
        /** Snaps a dragged pill release position cleanly to the nearest of the four corners. */
        fun snapToCorner(
            currentCorner: LiveStatusPillCorner,
            dragDeltaX: Float,
            dragDeltaY: Float,
            containerWidthPx: Float,
            containerHeightPx: Float,
        ): LiveStatusPillCorner {
            if (containerWidthPx <= 0f || containerHeightPx <= 0f) return currentCorner
            val anchorX = when (currentCorner) {
                LiveStatusPillCorner.TOP_START, LiveStatusPillCorner.BOTTOM_START -> containerWidthPx * 0.2f
                LiveStatusPillCorner.TOP_END, LiveStatusPillCorner.BOTTOM_END -> containerWidthPx * 0.8f
            }
            val anchorY = when (currentCorner) {
                LiveStatusPillCorner.TOP_START, LiveStatusPillCorner.TOP_END -> containerHeightPx * 0.2f
                LiveStatusPillCorner.BOTTOM_START, LiveStatusPillCorner.BOTTOM_END -> containerHeightPx * 0.8f
            }
            val isStart = (anchorX + dragDeltaX) < (containerWidthPx / 2f)
            val isTop = (anchorY + dragDeltaY) < (containerHeightPx / 2f)
            return when {
                isTop && isStart -> LiveStatusPillCorner.TOP_START
                isTop && !isStart -> LiveStatusPillCorner.TOP_END
                !isTop && isStart -> LiveStatusPillCorner.BOTTOM_START
                else -> LiveStatusPillCorner.BOTTOM_END
            }
        }
    }
}
