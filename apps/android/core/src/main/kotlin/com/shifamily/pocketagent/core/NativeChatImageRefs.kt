package com.shifamily.pocketagent.core

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.io.ByteArrayOutputStream
import java.net.URI
import java.util.Base64
import java.util.Locale

// ---- Inline Message Images & Same-Origin Local / Artifact Path Rules (PA-450) ----

object NativeChatImageLimits {
    const val MAX_IMAGE_BYTES: Int = 12 * 1024 * 1024
    const val MAX_INLINE_BASE64_CHARS: Int = 17_000_000
    const val MAX_LOCAL_PATH_LENGTH: Int = 2_048
    const val MAX_ARTIFACT_NAME_LENGTH: Int = 512
}

/**
 * Inline base64 image carried by `user_prompt.image` or `tool_result.image`.
 * Strictly memory-only.
 */
data class NativeInlineImageData(
    val mediaType: String,
    val base64Data: String,
) {
    /** Decodes base64 bytes while enforcing [NativeChatImageLimits.MAX_IMAGE_BYTES]. */
    fun decodedBytes(): ByteArray? {
        if (base64Data.length > NativeChatImageLimits.MAX_INLINE_BASE64_CHARS) return null
        val cleaned = base64Data.filter { !it.isWhitespace() }
        if (cleaned.isEmpty()) return null
        val bytes = try {
            Base64.getDecoder().decode(cleaned)
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (bytes.isEmpty() || bytes.size > NativeChatImageLimits.MAX_IMAGE_BYTES) return null
        return bytes
    }

    fun preferredFilename(prefix: String = "image"): String {
        val ext = QuickLookMimeAllowlist.preferredExtension(mediaType)
        return "$prefix.$ext"
    }

    companion object {
        val ALLOWED_MEDIA_TYPES: Set<String> = setOf(
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
        )

        fun parse(obj: JsonObject?): NativeInlineImageData? {
            if (obj == null) return null
            val rawMedia = (obj["mediaType"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
            val rawData = (obj["data"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
            val media = rawMedia.substringBefore(';').trim().lowercase(Locale.US)
            if (media !in ALLOWED_MEDIA_TYPES ||
                rawData.isEmpty() ||
                rawData.length > NativeChatImageLimits.MAX_INLINE_BASE64_CHARS
            ) {
                return null
            }
            return NativeInlineImageData(mediaType = media, base64Data = rawData)
        }
    }
}

sealed class NativeLocalImageRefParseResult {
    data object NotLocalImage : NativeLocalImageRefParseResult()
    data class Invalid(val displayName: String) : NativeLocalImageRefParseResult()
    data class Valid(val path: String, val fromFileUrl: Boolean) : NativeLocalImageRefParseResult()
}

sealed class NativeArtifactRefParseResult {
    data object NotArtifactRef : NativeArtifactRefParseResult()
    data class Invalid(val displayName: String) : NativeArtifactRefParseResult()
    data class Valid(val name: String, val isInlineImage: Boolean) : NativeArtifactRefParseResult()
}

sealed class NativeMarkdownImageResolution {
    data class SameOriginServer(
        val url: String,
        val filename: String,
        val mimeType: String,
        val altText: String,
    ) : NativeMarkdownImageResolution()

    /** Remote `http(s)://` image: NEVER auto-loaded; render strictly as a safe link. */
    data class RemoteLink(
        val url: String,
        val label: String,
    ) : NativeMarkdownImageResolution()

    data class Unavailable(
        val name: String,
        val altText: String,
    ) : NativeMarkdownImageResolution()
}

sealed class NativeMarkdownProseToken {
    data class Text(val text: String) : NativeMarkdownProseToken()
    data class Image(val alt: String, val href: String) : NativeMarkdownProseToken()
}

object NativeChatImageRefParser {
    private val INLINE_IMAGE_EXTENSIONS: Set<String> = setOf("png", "jpg", "jpeg", "gif", "webp", "svg")

    fun isInlineImageExtension(path: String): Boolean {
        val cleaned = stripQueryAndFragment(path)
        val dot = cleaned.lastIndexOf('.')
        if (dot < 0 || dot >= cleaned.length - 1) return false
        val slash = cleaned.lastIndexOf('/')
        if (dot < slash) return false
        return cleaned.substring(dot + 1).lowercase(Locale.US) in INLINE_IMAGE_EXTENSIONS
    }

    fun mimeTypeForPath(path: String): String? {
        val cleaned = stripQueryAndFragment(path)
        val dot = cleaned.lastIndexOf('.')
        if (dot < 0 || dot >= cleaned.length - 1) return null
        val slash = cleaned.lastIndexOf('/')
        if (dot < slash) return null
        return when (cleaned.substring(dot + 1).lowercase(Locale.US)) {
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "gif" -> "image/gif"
            "webp" -> "image/webp"
            "svg" -> "image/svg+xml"
            else -> null
        }
    }

    fun basename(path: String): String {
        val stripped = stripQueryAndFragment(path)
        val idx = stripped.lastIndexOf('/')
        if (idx >= 0) {
            val tail = stripped.substring(idx + 1)
            return tail.ifEmpty { stripped }
        }
        return stripped
    }

    fun parseLocalImageRef(href: String): NativeLocalImageRefParseResult {
        val trimmed = href.trim()
        if (trimmed.isEmpty() || trimmed.startsWith("#") || trimmed.startsWith("//")) {
            return NativeLocalImageRefParseResult.NotLocalImage
        }

        val rawPath: String
        val fromFileUrl: Boolean
        val lower = trimmed.lowercase(Locale.US)

        when {
            lower.startsWith("file://") -> {
                val rest = trimmed.substring("file://".length)
                when {
                    rest.startsWith("/") -> {
                        rawPath = rest
                        fromFileUrl = true
                    }
                    rest.lowercase(Locale.US).startsWith("localhost/") -> {
                        rawPath = rest.substring("localhost".length)
                        fromFileUrl = true
                    }
                    else -> {
                        val withoutQuery = stripQueryAndFragment(trimmed)
                        return if (isInlineImageExtension(withoutQuery)) {
                            NativeLocalImageRefParseResult.Invalid(basename(withoutQuery))
                        } else {
                            NativeLocalImageRefParseResult.NotLocalImage
                        }
                    }
                }
            }
            lower.startsWith("file:") -> {
                val withoutQuery = stripQueryAndFragment(trimmed)
                return if (isInlineImageExtension(withoutQuery)) {
                    NativeLocalImageRefParseResult.Invalid(basename(withoutQuery))
                } else {
                    NativeLocalImageRefParseResult.NotLocalImage
                }
            }
            hasSchemePrefix(trimmed) -> return NativeLocalImageRefParseResult.NotLocalImage
            else -> {
                rawPath = trimmed
                fromFileUrl = false
            }
        }

        val stripped = stripQueryAndFragment(rawPath)
        if (stripped.isEmpty()) return NativeLocalImageRefParseResult.NotLocalImage

        val decoded = strictPercentDecode(stripped)
            ?: return if (isInlineImageExtension(stripped)) {
                NativeLocalImageRefParseResult.Invalid(basename(stripped))
            } else {
                NativeLocalImageRefParseResult.NotLocalImage
            }

        if (!isInlineImageExtension(decoded)) {
            return NativeLocalImageRefParseResult.NotLocalImage
        }

        if (!fromFileUrl && (decoded.startsWith("/api/") || decoded.startsWith("/h/"))) {
            return NativeLocalImageRefParseResult.NotLocalImage
        }

        if (decoded.length > NativeChatImageLimits.MAX_LOCAL_PATH_LENGTH ||
            decoded.contains('\\') ||
            containsControlChar(decoded)
        ) {
            return NativeLocalImageRefParseResult.Invalid(basename(decoded))
        }

        if (decoded.split('/').any { it == ".." }) {
            return NativeLocalImageRefParseResult.Invalid(basename(decoded))
        }

        return NativeLocalImageRefParseResult.Valid(path = decoded, fromFileUrl = fromFileUrl)
    }

    fun parseArtifactImageRef(href: String): NativeArtifactRefParseResult {
        val trimmed = href.trim()
        if (trimmed.isEmpty()) return NativeArtifactRefParseResult.NotArtifactRef
        val lower = trimmed.lowercase(Locale.US)
        val raw = when {
            lower.startsWith("artifact:") -> trimmed.substring("artifact:".length).trimStart('/')
            trimmed.startsWith("./artifacts/") -> trimmed.substring("./artifacts/".length)
            trimmed.startsWith("artifacts/") -> trimmed.substring("artifacts/".length)
            else -> return NativeArtifactRefParseResult.NotArtifactRef
        }
        val decoded = strictPercentDecode(raw)
            ?: return NativeArtifactRefParseResult.Invalid(basename(raw))
        val name = stripQueryAndFragment(decoded)
        if (name.isEmpty() ||
            name.length > NativeChatImageLimits.MAX_ARTIFACT_NAME_LENGTH ||
            name.contains('\\') ||
            containsControlChar(name)
        ) {
            return NativeArtifactRefParseResult.Invalid(if (name.isEmpty()) trimmed else basename(name))
        }
        val segments = name.split('/')
        if (segments.any { it.isEmpty() || it == "." || it == ".." }) {
            return NativeArtifactRefParseResult.Invalid(basename(name))
        }
        return NativeArtifactRefParseResult.Valid(name = name, isInlineImage = isInlineImageExtension(name))
    }

    fun sessionFileUrl(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        path: String,
        originGuard: OriginGuard? = null,
    ): String? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val guard = originGuard ?: OriginGuard.fromUrlString(normalized) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encSession = FastPathRouteBuilder.encodeSegment(sessionId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(path)
        val candidate = "$normalized$prefix/api/sessions/$encSession/file?path=$encPath"
        return if (guard.isSameOriginNavigation(candidate)) candidate else null
    }

    fun conversationFileUrl(
        baseUrlString: String,
        hostId: String?,
        conversationId: String,
        path: String,
        originGuard: OriginGuard? = null,
    ): String? {
        if (conversationId.isBlank() || conversationId.contains('/') || conversationId.contains("..")) return null
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val guard = originGuard ?: OriginGuard.fromUrlString(normalized) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encConv = FastPathRouteBuilder.encodeSegment(conversationId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(path)
        val candidate = "$normalized$prefix/api/conversations/$encConv/file?path=$encPath"
        return if (guard.isSameOriginNavigation(candidate)) candidate else null
    }

    fun plannerArtifactFileUrl(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        name: String,
        originGuard: OriginGuard? = null,
    ): String? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val guard = originGuard ?: OriginGuard.fromUrlString(normalized) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encChat = FastPathRouteBuilder.encodeSegment(chatId)
        val encName = AttentionInboxRequestBuilder.encodeQueryValue(name)
        val candidate = "$normalized$prefix/api/planner/chats/$encChat/artifacts/file?name=$encName"
        return if (guard.isSameOriginNavigation(candidate)) candidate else null
    }

    fun resolveMarkdownImage(
        alt: String,
        href: String,
        target: FastPathTargetSelection,
        baseUrlString: String,
    ): NativeMarkdownImageResolution {
        val trimmedHref = href.trim()
        val trimmedAlt = alt.trim()

        // 1. Remote HTTP(S): NEVER auto-fetched; surface safe link instead.
        val lower = trimmedHref.lowercase(Locale.US)
        if (lower.startsWith("http://") || lower.startsWith("https://")) {
            val uri = try {
                URI(trimmedHref)
            } catch (_: Exception) {
                null
            }
            val scheme = uri?.scheme?.lowercase(Locale.US)
            if (uri != null && (scheme == "http" || scheme == "https") && !uri.host.isNullOrBlank()) {
                val tail = uri.path?.substringAfterLast('/')?.takeIf { it.isNotEmpty() }
                val label = trimmedAlt.ifEmpty { tail ?: trimmedHref }
                return NativeMarkdownImageResolution.RemoteLink(url = trimmedHref, label = label)
            }
            return NativeMarkdownImageResolution.Unavailable(basename(trimmedHref), trimmedAlt)
        }

        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return NativeMarkdownImageResolution.Unavailable(basename(trimmedHref), trimmedAlt)
        }
        val originGuard = OriginGuard.fromUrlString(normalized)
            ?: return NativeMarkdownImageResolution.Unavailable(basename(trimmedHref), trimmedAlt)

        // 2. Pocket Agent `artifact:` / `artifacts/` refs.
        if (target is FastPathTargetSelection.PlannerChat) {
            when (val art = parseArtifactImageRef(trimmedHref)) {
                is NativeArtifactRefParseResult.Valid -> {
                    val mime = if (art.isInlineImage) mimeTypeForPath(art.name) else null
                    val url = if (mime != null) {
                        plannerArtifactFileUrl(normalized, target.hostId, target.chatId, art.name, originGuard)
                    } else {
                        null
                    }
                    val fname = basename(art.name)
                    return if (mime != null && url != null) {
                        NativeMarkdownImageResolution.SameOriginServer(
                            url = url,
                            filename = fname,
                            mimeType = mime,
                            altText = trimmedAlt.ifEmpty { fname },
                        )
                    } else {
                        NativeMarkdownImageResolution.Unavailable(fname, trimmedAlt)
                    }
                }
                is NativeArtifactRefParseResult.Invalid -> {
                    return NativeMarkdownImageResolution.Unavailable(art.displayName.ifEmpty { trimmedHref }, trimmedAlt)
                }
                NativeArtifactRefParseResult.NotArtifactRef -> Unit
            }
        }

        // 3. Already-routed same-origin `/api/...` or `/h/...` image URLs (refusing decoded `..`).
        if (trimmedHref.startsWith("/api/") || trimmedHref.startsWith("/h/")) {
            val decodedHref = strictPercentDecode(trimmedHref)
            val candidate = "$normalized$trimmedHref"
            if (decodedHref != null &&
                !decodedHref.contains("..") &&
                !decodedHref.contains('\\') &&
                !containsControlChar(decodedHref) &&
                originGuard.isSameOriginNavigation(candidate)
            ) {
                val inferredName = inferFilenameFromRoute(candidate) ?: "image.png"
                val mime = mimeTypeForPath(inferredName) ?: "image/png"
                return NativeMarkdownImageResolution.SameOriginServer(
                    url = candidate,
                    filename = inferredName,
                    mimeType = mime,
                    altText = trimmedAlt.ifEmpty { inferredName },
                )
            }
            return NativeMarkdownImageResolution.Unavailable(basename(trimmedHref), trimmedAlt)
        }

        // 4. Local filesystem image references (relative, absolute, or `file://`).
        return when (val local = parseLocalImageRef(trimmedHref)) {
            is NativeLocalImageRefParseResult.Valid -> {
                val fname = basename(local.path)
                val mime = mimeTypeForPath(local.path)
                    ?: return NativeMarkdownImageResolution.Unavailable(fname, trimmedAlt)
                val resolvedUrl = when (target) {
                    is FastPathTargetSelection.CodingSession ->
                        sessionFileUrl(normalized, target.hostId, target.sessionId, local.path, originGuard)
                    is FastPathTargetSelection.Conversation ->
                        conversationFileUrl(normalized, target.hostId, target.conversationId, local.path, originGuard)
                    else -> null
                } ?: return NativeMarkdownImageResolution.Unavailable(fname, trimmedAlt)
                NativeMarkdownImageResolution.SameOriginServer(
                    url = resolvedUrl,
                    filename = fname,
                    mimeType = mime,
                    altText = trimmedAlt.ifEmpty { fname },
                )
            }
            is NativeLocalImageRefParseResult.Invalid ->
                NativeMarkdownImageResolution.Unavailable(local.displayName.ifEmpty { trimmedHref }, trimmedAlt)
            NativeLocalImageRefParseResult.NotLocalImage ->
                NativeMarkdownImageResolution.Unavailable(basename(trimmedHref), trimmedAlt)
        }
    }

    /** Splits Markdown prose into interleaved text and `![alt](href)` image tokens, skipping inline code spans. */
    fun splitMarkdownProseAndImages(text: String): List<NativeMarkdownProseToken> {
        if (!text.contains("![")) {
            return if (text.isEmpty()) emptyList() else listOf(NativeMarkdownProseToken.Text(text))
        }
        val tokens = mutableListOf<NativeMarkdownProseToken>()
        var textStart = 0
        var idx = 0
        var inCodeTicks = 0

        fun flushText(end: Int) {
            if (textStart < end) {
                val slice = text.substring(textStart, end)
                if (slice.isNotEmpty()) tokens.add(NativeMarkdownProseToken.Text(slice))
            }
        }

        while (idx < text.length) {
            val ch = text[idx]
            if (ch == '`') {
                var runEnd = idx
                while (runEnd < text.length && text[runEnd] == '`') runEnd += 1
                val count = runEnd - idx
                if (inCodeTicks == 0) inCodeTicks = count
                else if (inCodeTicks == count) inCodeTicks = 0
                idx = runEnd
                continue
            }
            if (inCodeTicks == 0 && ch == '!' && idx + 1 < text.length && text[idx + 1] == '[') {
                val parsed = parseImageSyntax(text, idx)
                if (parsed != null) {
                    flushText(idx)
                    tokens.add(NativeMarkdownProseToken.Image(alt = parsed.alt, href = parsed.href))
                    idx = parsed.endIndex
                    textStart = idx
                    continue
                }
            }
            idx += 1
        }
        flushText(text.length)
        return tokens
    }

    private data class ParsedImageSyntax(val alt: String, val href: String, val endIndex: Int)

    private fun parseImageSyntax(text: String, start: Int): ParsedImageSyntax? {
        val altStart = start + 2
        var cursor = altStart
        var bracketDepth = 1
        while (cursor < text.length && bracketDepth > 0) {
            val c = text[cursor]
            if (c == '\\' && cursor + 1 < text.length) {
                cursor += 2
                continue
            }
            if (c == '[') bracketDepth += 1
            else if (c == ']') {
                bracketDepth -= 1
                if (bracketDepth == 0) break
            }
            cursor += 1
        }
        if (bracketDepth != 0 || cursor >= text.length) return null
        val alt = text.substring(altStart, cursor)

        val parenStart = cursor + 1
        if (parenStart >= text.length || text[parenStart] != '(') return null

        var destCursor = parenStart + 1
        while (destCursor < text.length && text[destCursor] == ' ') destCursor += 1
        if (destCursor >= text.length) return null

        val href: String
        var closeCursor: Int

        if (text[destCursor] == '<') {
            val innerStart = destCursor + 1
            var scan = innerStart
            while (scan < text.length && text[scan] != '>' && text[scan] != '\n') scan += 1
            if (scan >= text.length || text[scan] != '>') return null
            href = text.substring(innerStart, scan)
            closeCursor = scan + 1
            while (closeCursor < text.length && text[closeCursor] != ')') {
                if (text[closeCursor] == '\n') return null
                closeCursor += 1
            }
            if (closeCursor >= text.length || text[closeCursor] != ')') return null
        } else {
            var scan = destCursor
            var parenDepth = 0
            var hrefEnd = -1
            while (scan < text.length) {
                val c = text[scan]
                if (c == '\n') return null
                if (c == '\\' && scan + 1 < text.length) {
                    scan += 2
                    continue
                }
                if (c == '(') {
                    parenDepth += 1
                } else if (c == ')') {
                    if (parenDepth == 0) {
                        if (hrefEnd < 0) hrefEnd = scan
                        break
                    }
                    parenDepth -= 1
                } else if ((c == ' ' || c == '\t') && parenDepth == 0 && hrefEnd < 0) {
                    hrefEnd = scan
                }
                scan += 1
            }
            if (scan >= text.length || text[scan] != ')' || hrefEnd < 0) return null
            href = text.substring(destCursor, hrefEnd)
            closeCursor = scan
        }

        val trimmedHref = href.trim()
        if (trimmedHref.isEmpty()) return null
        return ParsedImageSyntax(alt = alt, href = trimmedHref, endIndex = closeCursor + 1)
    }

    private fun stripQueryAndFragment(raw: String): String {
        val idx = raw.indexOfFirst { it == '?' || it == '#' }
        return if (idx >= 0) raw.substring(0, idx) else raw
    }

    private fun hasSchemePrefix(raw: String): Boolean {
        if (raw.isEmpty()) return false
        val first = raw[0]
        if (first !in 'A'..'Z' && first !in 'a'..'z') return false
        for (i in 1 until raw.length) {
            val c = raw[i]
            if (c == ':') return true
            val ok = (c in 'A'..'Z') || (c in 'a'..'z') || (c in '0'..'9') || c == '+' || c == '.' || c == '-'
            if (!ok) return false
        }
        return false
    }

    private fun containsControlChar(raw: String): Boolean =
        raw.any { it.code <= 0x1F || it.code == 0x7F }

    /** Strict UTF-8 percent-decoding rejecting malformed `%` escapes. */
    private fun strictPercentDecode(raw: String): String? {
        if (!raw.contains('%')) return raw
        val out = ByteArrayOutputStream(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            if (ch == '%') {
                if (i + 2 >= raw.length) return null
                val hi = hexDigit(raw[i + 1])
                val lo = hexDigit(raw[i + 2])
                if (hi < 0 || lo < 0) return null
                out.write((hi shl 4) or lo)
                i += 3
            } else {
                val bytes = ch.toString().toByteArray(Charsets.UTF_8)
                out.write(bytes)
                i += 1
            }
        }
        return out.toString(Charsets.UTF_8.name())
    }

    private fun hexDigit(c: Char): Int = when (c) {
        in '0'..'9' -> c - '0'
        in 'A'..'F' -> c - 'A' + 10
        in 'a'..'f' -> c - 'a' + 10
        else -> -1
    }

    private fun inferFilenameFromRoute(url: String): String? {
        val uri = try {
            URI(url)
        } catch (_: Exception) {
            return null
        }
        val query = uri.rawQuery
        if (!query.isNullOrEmpty()) {
            for (part in query.split('&')) {
                val eq = part.indexOf('=')
                if (eq > 0) {
                    val key = part.substring(0, eq)
                    if (key == "path" || key == "name") {
                        val decoded = strictPercentDecode(part.substring(eq + 1))
                        if (!decoded.isNullOrEmpty()) return basename(decoded)
                    }
                }
            }
        }
        val path = uri.path ?: return null
        return path.substringAfterLast('/').takeIf { it.isNotEmpty() }
    }
}
