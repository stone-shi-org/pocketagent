package com.shifamily.pocketagent.core

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Constants for Android `ActivityManager.TaskDescription` & multi-window header title sync (PA-377). */
object WindowTitleConstants {
    const val DEFAULT_TITLE: String = "PocketAgent"
    const val MAX_TITLE_CODE_POINTS: Int = 80
    const val MAX_SUBTITLE_CODE_POINTS: Int = 80
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf("type", "title", "subtitle")
}

/** Validated task/window title & optional subtitle for `setWindowTitle({ title, subtitle? })`. */
data class WindowTitlePayload(
    val title: String,
    val subtitle: String? = null,
) {
    /** Formats a single-line task label suitable for `ActivityManager.TaskDescription` & `Activity.title`. */
    fun formatTaskLabel(): String =
        if (subtitle.isNullOrBlank()) title else "$title — $subtitle"

    companion object {
        val DEFAULT = WindowTitlePayload(
            title = WindowTitleConstants.DEFAULT_TITLE,
            subtitle = null,
        )
    }
}

/**
 * Strictly validates and sanitizes `setWindowTitle` bridge payloads:
 * rejects unexpected keys and non-string fields, strips control characters/newlines,
 * collapses whitespace, skips unpaired surrogates, and caps lengths by Unicode code-point count.
 */
object WindowTitleValidator {
    fun decode(obj: JsonObject): WindowTitlePayload {
        for (key in obj.keys.sorted()) {
            if (key !in WindowTitleConstants.ALLOWED_TOP_LEVEL_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }

        val titleEl = obj["title"] as? JsonPrimitive
        if (titleEl == null || !titleEl.isString) {
            throw BridgeMessageError.InvalidField("title")
        }
        val title = sanitize(titleEl.contentOrNull.orEmpty(), WindowTitleConstants.MAX_TITLE_CODE_POINTS)
            ?: throw BridgeMessageError.InvalidField("title")

        val subtitle = if ("subtitle" in obj && obj["subtitle"] !is JsonNull) {
            val subEl = obj["subtitle"] as? JsonPrimitive
            if (subEl == null || !subEl.isString) {
                throw BridgeMessageError.InvalidField("subtitle")
            }
            sanitize(subEl.contentOrNull.orEmpty(), WindowTitleConstants.MAX_SUBTITLE_CODE_POINTS)
        } else {
            null
        }

        return WindowTitlePayload(title = title, subtitle = subtitle)
    }

    /**
     * Strips control characters and newlines, collapses runs of whitespace into a single space,
     * trims ends, and caps at [maxCodePoints] valid Unicode code points.
     */
    fun sanitize(raw: String, maxCodePoints: Int): String? {
        if (maxCodePoints <= 0) return null
        val out = StringBuilder(minOf(raw.length, maxCodePoints))
        var codePointCount = 0
        var lastWasSpace = false
        var i = 0

        while (i < raw.length && codePointCount < maxCodePoints) {
            val cp = raw.codePointAt(i)
            val charCount = Character.charCount(cp)
            i += charCount
            if (!Character.isValidCodePoint(cp) || cp in 0xD800..0xDFFF) continue

            val isControlOrSpace = Character.isISOControl(cp) ||
                Character.getType(cp) == Character.CONTROL.toInt() ||
                Character.isWhitespace(cp) ||
                cp == '\n'.code ||
                cp == '\r'.code

            if (isControlOrSpace) {
                if (out.isNotEmpty() && !lastWasSpace) {
                    out.append(' ')
                    codePointCount += 1
                    lastWasSpace = true
                }
            } else {
                out.appendCodePoint(cp)
                codePointCount += 1
                lastWasSpace = false
            }
        }

        return out.toString().trim().ifEmpty { null }
    }
}

/**
 * Pure-JVM state machine managing an Activity's `ActivityManager.TaskDescription` and
 * Compose multi-window header title across App Lock, logout, and server switches (PA-377).
 *
 * Guarantees that locked Recents entries and logged-out windows ALWAYS display `"PocketAgent"`
 * with an empty subtitle — never leaking session, host, or note titles.
 */
data class WindowTitleStateMachine(
    val isLocked: Boolean = false,
    val isLoggedOut: Boolean = false,
    private val unlockedMetadata: WindowTitlePayload = WindowTitlePayload.DEFAULT,
) {
    val effective: WindowTitlePayload
        get() = if (isLocked || isLoggedOut) WindowTitlePayload.DEFAULT else unlockedMetadata

    fun apply(payload: WindowTitlePayload): WindowTitleStateMachine {
        if (isLoggedOut) return this
        return copy(unlockedMetadata = payload)
    }

    fun withLocked(locked: Boolean): WindowTitleStateMachine =
        copy(isLocked = locked)

    fun withAuthenticated(authenticated: Boolean): WindowTitleStateMachine =
        if (authenticated) {
            copy(isLoggedOut = false)
        } else {
            copy(isLoggedOut = true, unlockedMetadata = WindowTitlePayload.DEFAULT)
        }

    fun resetForServerSwitch(): WindowTitleStateMachine =
        copy(isLoggedOut = false, unlockedMetadata = WindowTitlePayload.DEFAULT)
}
