package com.shifamily.pocketagent.core

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Closed enum of native transient toast styles accepted by `showToast(...)` (PA-377). */
enum class NativeToastKind(val wireValue: String) {
    CLIPBOARD("clipboard"),
    INFO("info"),
    SUCCESS("success");

    companion object {
        fun fromWire(value: String): NativeToastKind? = entries.firstOrNull { it.wireValue == value }
    }
}

/**
 * Validated payload for `window.__pocketAgentNative.showToast({ kind, message })`.
 *
 * Strictly bounded to short confirmation labels (e.g. `"Copied from terminal"`).
 * Clipboard contents are never carried, logged, or persisted.
 */
data class NativeToastPayload(
    val kind: NativeToastKind,
    val message: String,
)

/** Strict validator for `showToast` bridge messages (PA-377, mirrors iOS `ToastPayload.swift`). */
object NativeToastValidator {
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf("type", "kind", "message")
    const val MAX_MESSAGE_CODE_POINTS: Int = 120
    const val DEFAULT_DURATION_MS: Long = 1_600L

    fun decode(obj: JsonObject): NativeToastPayload {
        for (key in obj.keys.sorted()) {
            if (key !in ALLOWED_TOP_LEVEL_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }

        val kindEl = obj["kind"] as? JsonPrimitive
        if (kindEl == null || !kindEl.isString) {
            throw BridgeMessageError.InvalidField("kind")
        }
        val kind = NativeToastKind.fromWire(kindEl.contentOrNull.orEmpty())
            ?: throw BridgeMessageError.InvalidField("kind")

        val msgEl = obj["message"] as? JsonPrimitive
        if (msgEl == null || !msgEl.isString) {
            throw BridgeMessageError.InvalidField("message")
        }
        val rawMessage = msgEl.contentOrNull.orEmpty()

        // Reject raw control characters, newlines, or unpaired surrogates rather than rendering
        // multi-line or spoofed toasts.
        var i = 0
        while (i < rawMessage.length) {
            val ch = rawMessage[i]
            if (Character.isHighSurrogate(ch)) {
                if (i + 1 >= rawMessage.length || !Character.isLowSurrogate(rawMessage[i + 1])) {
                    throw BridgeMessageError.InvalidField("message")
                }
                i += 2
                continue
            }
            if (Character.isLowSurrogate(ch)) {
                throw BridgeMessageError.InvalidField("message")
            }
            val cp = rawMessage.codePointAt(i)
            if (Character.isISOControl(cp) ||
                Character.getType(cp) == Character.CONTROL.toInt() ||
                cp == '\n'.code ||
                cp == '\r'.code
            ) {
                throw BridgeMessageError.InvalidField("message")
            }
            i += 1
        }

        val trimmed = rawMessage.trim()
        val codePoints = trimmed.codePointCount(0, trimmed.length)
        if (trimmed.isEmpty() || codePoints > MAX_MESSAGE_CODE_POINTS) {
            throw BridgeMessageError.InvalidField("message")
        }

        return NativeToastPayload(kind = kind, message = trimmed)
    }
}
