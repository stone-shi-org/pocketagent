package com.shifamily.pocketagent.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import java.net.URI
import java.util.UUID
import kotlin.math.max

// ---- Page Watch `page_delta` Event Models & Plain-Text Sanitizer (PA-450) ----
//
// Security invariant:
// Page text, titles, URLs, tags, and transcripts captured from watched browser tabs are
// UNTRUSTED content. Views MUST render every field strictly as plain text — never Markdown,
// never clickable links, never HTML/WebView.

object NativePageDeltaLimits {
    const val MAX_URL_LENGTH: Int = 4_096
    const val MAX_TITLE_LENGTH: Int = 512
    const val MAX_REGION_LABEL_LENGTH: Int = 128
    const val MAX_BLOCK_KEY_LENGTH: Int = 256
    const val MAX_BLOCK_TAG_LENGTH: Int = 32
    const val MAX_BLOCK_TEXT_LENGTH: Int = 16_384
    const val MAX_TRANSCRIPT_TEXT_LENGTH: Int = 32_768
    const val MAX_TITLE_DISPLAY_LENGTH: Int = 48
    const val MAX_FALLBACK_HOST_LENGTH: Int = 40
}

enum class NativePageDeltaSource(val wireValue: String) {
    DOM("dom"),
    TAB_AUDIO("tab-audio"),
    MIC("mic");

    companion object {
        fun fromWire(raw: String?): NativePageDeltaSource? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

enum class NativePageDeltaSpeaker(val wireValue: String) {
    OTHER("other"),
    USER("user");

    companion object {
        fun fromWire(raw: String?): NativePageDeltaSpeaker? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/**
 * Sanitizes untrusted Page Watch strings for plain-text rendering by stripping NUL,
 * non-printable C0/C1 controls, and Unicode BiDi override/isolate code points while
 * enforcing protocol length limits.
 */
object NativePageDeltaSanitizer {
    fun sanitizePlainText(
        raw: String,
        maxChars: Int,
        allowNewlines: Boolean,
    ): String {
        if (raw.isEmpty() || maxChars <= 0) return ""
        val sb = StringBuilder(minOf(raw.length, maxChars))
        var count = 0
        var i = 0
        while (i < raw.length && count < maxChars) {
            val cp = raw.codePointAt(i)
            val charCount = Character.charCount(cp)
            i += charCount

            // Reject NUL and unpaired surrogates.
            if (cp == 0 || (cp in 0xD800..0xDFFF)) continue

            // Strip Unicode BiDi override/isolate/mark controls (Trojan Source / UI spoofing).
            if ((cp in 0x202A..0x202E) ||
                (cp in 0x2066..0x2069) ||
                cp == 0x200E || cp == 0x200F || cp == 0x061C
            ) {
                continue
            }

            if (cp == 0x0A || cp == 0x0D) {
                if (allowNewlines) {
                    if (cp == 0x0A) {
                        sb.append('\n')
                        count += 1
                    }
                } else {
                    sb.append(' ')
                    count += 1
                }
                continue
            }

            if (cp == 0x09) {
                sb.append(if (allowNewlines) '\t' else ' ')
                count += 1
                continue
            }

            // Strip remaining C0, DEL, and C1 controls.
            if (cp <= 0x1F || (cp in 0x7F..0x9F)) continue

            sb.appendCodePoint(cp)
            count += 1
        }

        val str = sb.toString()
        return if (allowNewlines) str else str.trim { it == ' ' }
    }
}

data class NativePageDeltaBlock(
    val rawKey: String,
    val rawTag: String,
    val rawText: String,
) {
    val key: String = NativePageDeltaSanitizer.sanitizePlainText(
        rawKey,
        maxChars = NativePageDeltaLimits.MAX_BLOCK_KEY_LENGTH,
        allowNewlines = false,
    )
    val tag: String = NativePageDeltaSanitizer.sanitizePlainText(
        rawTag,
        maxChars = NativePageDeltaLimits.MAX_BLOCK_TAG_LENGTH,
        allowNewlines = false,
    )
    val text: String = NativePageDeltaSanitizer.sanitizePlainText(
        rawText,
        maxChars = NativePageDeltaLimits.MAX_BLOCK_TEXT_LENGTH,
        allowNewlines = true,
    )
    val id: String get() = key

    companion object {
        fun parse(obj: JsonObject): NativePageDeltaBlock? {
            val rawKey = obj.pdStr("key") ?: return null
            val rawTag = obj.pdStr("tag") ?: return null
            val block = NativePageDeltaBlock(
                rawKey = rawKey,
                rawTag = rawTag,
                rawText = obj.pdStr("text").orEmpty(),
            )
            return if (block.key.isNotEmpty() && block.tag.isNotEmpty()) block else null
        }
    }
}

data class NativeChatPageDeltaItem(
    val id: String,
    val source: NativePageDeltaSource,
    val speaker: NativePageDeltaSpeaker? = null,
    val rawTabId: Int = 0,
    val rawUrl: String = "",
    val rawTitle: String? = null,
    val rawRegionLabel: String? = null,
    val seq: Int? = null,
    val capturedAt: Long? = null,
    val added: List<NativePageDeltaBlock> = emptyList(),
    val updated: List<NativePageDeltaBlock> = emptyList(),
    val rawRemovedKeys: List<String> = emptyList(),
    val rawText: String? = null,
) {
    val tabId: Int = max(0, rawTabId)
    val url: String = NativePageDeltaSanitizer.sanitizePlainText(
        rawUrl,
        maxChars = NativePageDeltaLimits.MAX_URL_LENGTH,
        allowNewlines = false,
    )
    val title: String? = rawTitle?.let {
        NativePageDeltaSanitizer.sanitizePlainText(it, NativePageDeltaLimits.MAX_TITLE_LENGTH, allowNewlines = false)
            .takeIf { s -> s.isNotEmpty() }
    }
    val regionLabel: String? = rawRegionLabel?.let {
        NativePageDeltaSanitizer.sanitizePlainText(it, NativePageDeltaLimits.MAX_REGION_LABEL_LENGTH, allowNewlines = false)
            .takeIf { s -> s.isNotEmpty() }
    }
    val removedKeys: List<String> = rawRemovedKeys
        .map { NativePageDeltaSanitizer.sanitizePlainText(it, NativePageDeltaLimits.MAX_BLOCK_KEY_LENGTH, allowNewlines = false) }
        .filter { it.isNotEmpty() }
    val text: String? = rawText?.let {
        NativePageDeltaSanitizer.sanitizePlainText(it, NativePageDeltaLimits.MAX_TRANSCRIPT_TEXT_LENGTH, allowNewlines = true)
            .takeIf { s -> s.trim().isNotEmpty() }
    }

    val sourceLabel: String
        get() = when (source) {
            NativePageDeltaSource.TAB_AUDIO ->
                if (speaker == NativePageDeltaSpeaker.USER) "Tab audio · You" else "Tab audio · Other"
            NativePageDeltaSource.MIC ->
                if (speaker == NativePageDeltaSpeaker.OTHER) "Mic · Other" else "Mic · You"
            NativePageDeltaSource.DOM -> "Page changed"
        }

    val tabLabel: String
        get() = if (!title.isNullOrEmpty()) {
            "Tab #$tabId · ${title.take(NativePageDeltaLimits.MAX_TITLE_DISPLAY_LENGTH)}"
        } else {
            "Tab #$tabId"
        }

    val countsSummary: String?
        get() {
            val counts = mutableListOf<String>()
            if (added.isNotEmpty()) counts.add("+${added.size} added")
            if (updated.isNotEmpty()) counts.add("${updated.size} updated")
            if (removedKeys.isNotEmpty()) counts.add("-${removedKeys.size} removed")
            if (counts.isEmpty() && !text.isNullOrEmpty()) counts.add("transcript")
            return if (counts.isEmpty()) null else counts.joinToString(", ")
        }

    val hostLabel: String
        get() {
            val host = try {
                URI(url).host?.takeIf { it.isNotEmpty() }
            } catch (_: Exception) {
                null
            }
            return host ?: url.take(NativePageDeltaLimits.MAX_FALLBACK_HOST_LENGTH)
        }

    val collapsedSummaryLine: String
        get() = listOfNotNull(
            sourceLabel,
            tabLabel,
            regionLabel?.takeIf { it.isNotEmpty() },
            countsSummary?.takeIf { it.isNotEmpty() },
            hostLabel.takeIf { it.isNotEmpty() },
        ).joinToString(" · ")

    val hasExpandableBody: Boolean
        get() = url.isNotEmpty() || added.isNotEmpty() || updated.isNotEmpty() || removedKeys.isNotEmpty() || text != null

    fun accessibilityLabel(isExpanded: Boolean): String =
        "$collapsedSummaryLine, ${if (isExpanded) "expanded" else "collapsed"}"

    companion object {
        fun parse(obj: JsonObject): NativeChatPageDeltaItem? {
            val source = NativePageDeltaSource.fromWire(obj.pdStr("source")) ?: return null
            val id = obj.pdStr("id")?.takeIf { it.isNotEmpty() } ?: UUID.randomUUID().toString()
            val speaker = NativePageDeltaSpeaker.fromWire(obj.pdStr("speaker"))
            val tabId = obj.pdInt("tabId") ?: 0
            val url = obj.pdStr("url").orEmpty()
            val added = (obj["added"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let { b -> NativePageDeltaBlock.parse(b) } }
                .orEmpty()
            val updated = (obj["updated"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let { b -> NativePageDeltaBlock.parse(b) } }
                .orEmpty()
            val removedKeys = (obj["removedKeys"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
                .orEmpty()
            return NativeChatPageDeltaItem(
                id = id,
                source = source,
                speaker = speaker,
                rawTabId = tabId,
                rawUrl = url,
                rawTitle = obj.pdStr("title"),
                rawRegionLabel = obj.pdStr("regionLabel"),
                seq = obj.pdInt("seq"),
                capturedAt = obj.pdLong("capturedAt"),
                added = added,
                updated = updated,
                rawRemovedKeys = removedKeys,
                rawText = obj.pdStr("text"),
            )
        }
    }
}

private fun JsonObject.pdStr(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

private fun JsonObject.pdInt(key: String): Int? =
    (this[key] as? JsonPrimitive)?.intOrNull

private fun JsonObject.pdLong(key: String): Long? =
    (this[key] as? JsonPrimitive)?.longOrNull
