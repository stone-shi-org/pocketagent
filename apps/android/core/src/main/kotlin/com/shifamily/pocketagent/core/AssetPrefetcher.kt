package com.shifamily.pocketagent.core

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.net.URI

/** Tuning bounds for the persistent 100 MiB OkHttp static asset cache and prefetcher (PA-373). */
object AssetCacheConfig {
    /** 100 MiB persistent on-disk HTTP cache so immutable Vite chunks and fonts survive relaunches. */
    const val DISK_CACHE_CAPACITY_BYTES: Long = 100L * 1024L * 1024L

    /** Dedicated subdirectory inside the app's cache directory (excluded from Android Auto Backup). */
    const val DISK_CACHE_SUBDIRECTORY: String = "pocketagent_web_asset_cache"

    /** Upper bound on static assets warmed from a single `index.html` document. */
    const val MAX_ASSETS_PER_RUN: Int = 32

    /** Upper bound on HTML bytes scanned for static asset tags. */
    const val MAX_HTML_BYTES: Int = 512 * 1024

    /** Upper bound on a single cached static asset body (15 MiB). */
    const val MAX_SINGLE_ASSET_BYTES: Int = 15 * 1024 * 1024

    /** Network timeout (seconds) for cookie-free background asset warming requests. */
    const val REQUEST_TIMEOUT_SECONDS: Long = 15L

    /** Maximum tracked public static asset URLs remembered per origin for targeted eviction. */
    const val MAX_TRACKED_URLS_PER_ORIGIN: Int = 64

    /** Maximum raw `src` / `href` attribute length accepted by [AssetPrefetcher]. */
    const val MAX_ASSET_URL_LENGTH: Int = 512
}

/** Static asset category discovered in `index.html`. */
enum class AssetPrefetchKind(val wireValue: String) {
    SCRIPT("script"),
    STYLESHEET("stylesheet"),
    MODULE_PRELOAD("modulePreload"),
    FONT_PRELOAD("fontPreload"),
}

/** A validated, same-origin public static asset eligible for cache warming. */
data class PrefetchAssetTarget(
    val url: String,
    val kind: AssetPrefetchKind,
)

/**
 * Pure-JVM response metadata evaluated by [AssetPrefetcher.shouldCacheResponse]
 * before retaining any static asset response in the persistent disk cache.
 */
data class AssetResponseMetadata(
    val statusCode: Int,
    val finalUrl: String?,
    val dataLength: Int,
    val headers: Map<String, List<String>> = emptyMap(),
)

/** Observable status of background cookie-free asset prefetch runs. */
sealed class AssetPrefetchRunStatus {
    data object NeverRun : AssetPrefetchRunStatus()
    data class Running(val targetCount: Int) : AssetPrefetchRunStatus()
    data class Completed(
        val warmedCount: Int,
        val cacheHitCount: Int,
        val failedCount: Int,
        val finishedAtEpochMs: Long,
    ) : AssetPrefetchRunStatus()

    data class Cleared(val atEpochMs: Long) : AssetPrefetchRunStatus()
}

/**
 * Pure Kotlin/JVM static asset extractor and security filter for persistent OkHttp/WebView
 * cache warming (PA-373, mirroring iOS PA-346 `AssetPrefetcher.swift`).
 *
 * Extracts only public static assets referenced by `index.html`:
 * - `<script src="/assets/...">`
 * - `<link rel="stylesheet" href="/assets/...">`
 * - `<link rel="modulepreload" href="/assets/...">`
 * - `<link rel="preload" href="/fonts/...">` (and `/assets/...`)
 *
 * Strictly enforces [OriginGuard] (exact scheme, host, and effective port) and
 * rejects cross-origin URLs, `/api/...`, `/h/...`, `/code/...`, `/mcp`, `/sw.js`, `/health`,
 * dot-segment traversals, percent-encoded slashes/dots, non-HTTP(S) schemes, credentials,
 * and query strings so prefetching never touches auth cookies or private session endpoints.
 */
object AssetPrefetcher {
    val SCRIPT_ALLOWED_PREFIXES: List<String> = listOf("/assets/")
    val STYLESHEET_ALLOWED_PREFIXES: List<String> = listOf("/assets/")
    val PRELOAD_ALLOWED_PREFIXES: List<String> = listOf("/fonts/", "/assets/")
    val ALL_ALLOWED_PREFIXES: List<String> = listOf("/assets/", "/fonts/")

    private val FORBIDDEN_PREFIXES: List<String> = listOf(
        "/api/",
        "/h/",
        "/code/",
        "/mcp/",
    )

    private val FORBIDDEN_EXACT_PATHS: Set<String> = setOf(
        "/api",
        "/h",
        "/code",
        "/mcp",
        "/sw.js",
        "/health",
    )

    /** Extracts deduplicated, ordered, origin-verified static asset URLs from [html]. */
    fun extractAssetUrls(
        html: String,
        baseUrl: String,
        originGuard: OriginGuard,
    ): List<String> = extractAssetTargets(html, baseUrl, originGuard).map { it.url }

    /** Extracts deduplicated, ordered, origin-verified static asset targets from [html]. */
    fun extractAssetTargets(
        html: String,
        baseUrl: String,
        originGuard: OriginGuard,
    ): List<PrefetchAssetTarget> {
        if (html.isEmpty() || !originGuard.isAllowed(baseUrl, isMainFrame = true)) {
            return emptyList()
        }

        val boundedHtml = truncateUtf8(html, AssetCacheConfig.MAX_HTML_BYTES)
        val stripped = stripHtmlComments(boundedHtml)
        val tags = scanAssetTags(stripped)

        val results = ArrayList<PrefetchAssetTarget>(minOf(tags.size, AssetCacheConfig.MAX_ASSETS_PER_RUN))
        val seen = HashSet<String>()

        for (tag in tags) {
            if (results.size >= AssetCacheConfig.MAX_ASSETS_PER_RUN) break

            val target: PrefetchAssetTarget? = when (tag.name) {
                "script" -> {
                    val src = tag.attributes["src"]
                    if (src != null) {
                        validateAssetUrl(
                            rawRef = src,
                            baseUrl = baseUrl,
                            originGuard = originGuard,
                            allowedPrefixes = SCRIPT_ALLOWED_PREFIXES,
                        )?.let { PrefetchAssetTarget(url = it, kind = AssetPrefetchKind.SCRIPT) }
                    } else {
                        null
                    }
                }

                "link" -> {
                    val relTokens = (tag.attributes["rel"] ?: "")
                        .lowercase()
                        .split(Regex("\\s+"))
                        .filter { it.isNotEmpty() }
                        .toSet()
                    val href = tag.attributes["href"]
                    if (href == null) {
                        null
                    } else when {
                        "stylesheet" in relTokens -> {
                            validateAssetUrl(
                                rawRef = href,
                                baseUrl = baseUrl,
                                originGuard = originGuard,
                                allowedPrefixes = STYLESHEET_ALLOWED_PREFIXES,
                            )?.let { PrefetchAssetTarget(url = it, kind = AssetPrefetchKind.STYLESHEET) }
                        }

                        "modulepreload" in relTokens -> {
                            validateAssetUrl(
                                rawRef = href,
                                baseUrl = baseUrl,
                                originGuard = originGuard,
                                allowedPrefixes = STYLESHEET_ALLOWED_PREFIXES,
                            )?.let { PrefetchAssetTarget(url = it, kind = AssetPrefetchKind.MODULE_PRELOAD) }
                        }

                        "preload" in relTokens -> {
                            validateAssetUrl(
                                rawRef = href,
                                baseUrl = baseUrl,
                                originGuard = originGuard,
                                allowedPrefixes = PRELOAD_ALLOWED_PREFIXES,
                            )?.let { PrefetchAssetTarget(url = it, kind = AssetPrefetchKind.FONT_PRELOAD) }
                        }

                        else -> null
                    }
                }

                else -> null
            }

            if (target != null && seen.add(target.url)) {
                results.add(target)
            }
        }

        return results
    }

    /**
     * Validates that [rawRef] resolves to an exact same-origin HTTP(S) public static asset
     * URL under one of [allowedPrefixes] (never `/api/...`, cross-origin, traversal, query strings,
     * credentials, or non-HTTP schemes).
     */
    fun validateAssetUrl(
        rawRef: String,
        baseUrl: String,
        originGuard: OriginGuard,
        allowedPrefixes: List<String> = ALL_ALLOWED_PREFIXES,
    ): String? {
        if (!originGuard.isAllowed(baseUrl, isMainFrame = true)) return null

        val trimmed = rawRef.trim()
        if (trimmed.isEmpty() || trimmed.length > AssetCacheConfig.MAX_ASSET_URL_LENGTH) return null
        if (trimmed.any { it.code < 0x20 || it.code == 0x7f || it == '\r' || it == '\n' }) return null
        if (trimmed.contains('\\') || trimmed.startsWith("//")) return null

        // Reject query strings (including bare trailing '?') so cache keys never carry tokens.
        if (trimmed.contains('?')) return null

        // Reject percent-encoded traversal or slash smuggling before URI resolution.
        val lowerRaw = trimmed.lowercase()
        if (lowerRaw.contains("%2e") || lowerRaw.contains("%2f") || lowerRaw.contains("%5c")) {
            return null
        }

        // Reject explicit non-HTTP(S) schemes (`javascript:`, `data:`, `file:`, `blob:`, etc.).
        val colonIdx = trimmed.indexOf(':')
        if (colonIdx >= 0 && !trimmed.startsWith("/")) {
            val prefixBeforeColon = trimmed.substring(0, colonIdx)
            if (!prefixBeforeColon.contains('/')) {
                val scheme = prefixBeforeColon.lowercase()
                if (scheme != "http" && scheme != "https") return null
            }
        }

        // Reject dot-segments in the raw path before URI normalization can mask `/api/../assets/`.
        val rawWithoutFragment = trimmed.substringBefore('#')
        val rawPathPortion = if (rawWithoutFragment.startsWith("http://", ignoreCase = true) ||
            rawWithoutFragment.startsWith("https://", ignoreCase = true)
        ) {
            val afterScheme = rawWithoutFragment.indexOf("://") + 3
            val pathStart = rawWithoutFragment.indexOf('/', startIndex = afterScheme)
            if (pathStart >= 0) rawWithoutFragment.substring(pathStart) else ""
        } else {
            rawWithoutFragment
        }
        if (rawPathPortion.split('/').any { it == ".." }) return null

        val resolvedUri = try {
            URI(baseUrl).resolve(rawWithoutFragment)
        } catch (_: Exception) {
            return null
        }
        if (resolvedUri.rawUserInfo != null || resolvedUri.rawQuery != null) return null

        val normalizedUri = resolvedUri.normalize()
        val normalizedOrigin = Origin.fromUri(normalizedUri) ?: return null
        if (!originGuard.isAllowed(normalizedOrigin, isMainFrame = true)) return null

        val rawPath = normalizedUri.rawPath ?: return null
        if (!isAllowedPublicAssetPath(rawPath, allowedPrefixes)) return null

        return normalizedOrigin.serialized + rawPath
    }

    /**
     * Verifies that a normalized URL path is strictly inside [allowedPrefixes] and never
     * targets `/api/...`, `/h/...`, `/code/...`, `/mcp`, `/sw.js`, or `/health`.
     */
    fun isAllowedPublicAssetPath(
        path: String,
        allowedPrefixes: List<String> = ALL_ALLOWED_PREFIXES,
    ): Boolean {
        if (!path.startsWith("/") ||
            path.contains("..") ||
            path.contains('\\') ||
            path.contains("//")
        ) {
            return false
        }
        val lowerPath = path.lowercase()
        if (lowerPath in FORBIDDEN_EXACT_PATHS) return false
        for (forbidden in FORBIDDEN_PREFIXES) {
            if (lowerPath.startsWith(forbidden)) return false
        }
        for (prefix in allowedPrefixes) {
            if (path.startsWith(prefix)) {
                val suffix = path.substring(prefix.length)
                if (suffix.isNotEmpty() && !suffix.startsWith("/")) {
                    return true
                }
            }
        }
        return false
    }

    /**
     * Pure predicate deciding whether a WebView subresource request may be served from
     * the cookie-free 100 MiB OkHttp static asset cache without ever touching main-frame
     * documents, `HttpOnly` cookie endpoints, `/api/...`, `/code/...`, `/h/...`, `Range` requests,
     * non-GET methods, or cross-origin URLs.
     */
    fun isEligibleForStaticAssetCache(
        url: String?,
        method: String?,
        isMainFrame: Boolean,
        hasRangeHeader: Boolean,
        originGuard: OriginGuard?,
    ): Boolean {
        if (isMainFrame || hasRangeHeader || originGuard == null || url.isNullOrBlank()) return false
        if (!method.equals("GET", ignoreCase = true)) return false
        return validateAssetUrl(
            rawRef = url,
            baseUrl = url,
            originGuard = originGuard,
            allowedPrefixes = ALL_ALLOWED_PREFIXES,
        ) != null
    }

    /**
     * Verifies that an HTTP response may safely be retained in the persistent static asset cache.
     * Rejects non-200 responses, redirected cross-origin or `/api/...` targets, `Set-Cookie`,
     * `Cache-Control: no-store` / `private`, empty bodies, and bodies above [AssetCacheConfig.MAX_SINGLE_ASSET_BYTES].
     */
    fun shouldCacheResponse(
        response: AssetResponseMetadata,
        originGuard: OriginGuard,
    ): Boolean {
        if (response.statusCode != 200) return false
        if (response.dataLength <= 0 || response.dataLength > AssetCacheConfig.MAX_SINGLE_ASSET_BYTES) {
            return false
        }
        val finalUrl = response.finalUrl ?: return false
        if (!originGuard.isAllowed(finalUrl, isMainFrame = true)) return false

        val normalizedFinal = validateAssetUrl(
            rawRef = finalUrl,
            baseUrl = finalUrl,
            originGuard = originGuard,
            allowedPrefixes = ALL_ALLOWED_PREFIXES,
        ) ?: return false
        if (!originGuard.isAllowed(normalizedFinal, isMainFrame = true)) return false

        for ((rawKey, values) in response.headers) {
            val key = rawKey.lowercase()
            if (key == "set-cookie" && values.isNotEmpty()) {
                return false
            }
            if (key == "cache-control") {
                for (rawValue in values) {
                    val directives = rawValue
                        .lowercase()
                        .split(',')
                        .map { it.trim() }
                    if (directives.any { it == "no-store" || it == "private" || it.startsWith("private=") }) {
                        return false
                    }
                }
            }
        }
        return true
    }

    /**
     * Builds an origin-checked JS snippet that extracts only `<link[href]>` and `<script[src]>`
     * outerHTML tags from the already-loaded `index.html` document without re-fetching HTML or
     * reading private DOM body content.
     */
    fun makeAssetTagsSnapshotScript(allowedOrigin: Origin): String {
        val originJson = Json.encodeToString(allowedOrigin.serialized)
        return """
            (function(){
              if (typeof window === 'undefined' || window !== window.top) return '';
              try {
                if (!window.location || window.location.origin !== $originJson) return '';
              } catch (e) {
                return '';
              }
              if (typeof document === 'undefined' || !document) return '';
              var out = [];
              var links = document.querySelectorAll('link[href]');
              for (var i = 0; i < links.length && out.length < 64; i++) {
                out.push(links[i].outerHTML);
              }
              var scripts = document.querySelectorAll('script[src]');
              for (var j = 0; j < scripts.length && out.length < 96; j++) {
                out.push(scripts[j].outerHTML);
              }
              return out.join('\n');
            })();
        """.trimIndent()
    }

    // ---- Minimal, non-backtracking HTML tag/attribute scanner ----

    private data class ScannedTag(
        val name: String,
        val attributes: Map<String, String>,
    )

    private fun truncateUtf8(input: String, maxBytes: Int): String {
        val bytes = input.toByteArray(Charsets.UTF_8)
        if (bytes.size <= maxBytes) return input
        var end = maxBytes
        // Step back past any incomplete trailing UTF-8 multi-byte sequence.
        while (end > 0 && (bytes[end].toInt() and 0xC0) == 0x80) {
            end -= 1
        }
        return String(bytes, 0, end, Charsets.UTF_8)
    }

    private fun stripHtmlComments(input: String): String {
        val sb = StringBuilder(input.length)
        var cursor = 0
        while (cursor < input.length) {
            val open = input.indexOf("<!--", startIndex = cursor)
            if (open < 0) {
                sb.append(input, cursor, input.length)
                break
            }
            sb.append(input, cursor, open)
            val close = input.indexOf("-->", startIndex = open + 4)
            if (close < 0) {
                break
            }
            cursor = close + 3
        }
        return sb.toString()
    }

    private fun scanAssetTags(html: String): List<ScannedTag> {
        val tags = ArrayList<ScannedTag>()
        var index = 0
        val len = html.length

        while (index < len) {
            val lt = html.indexOf('<', startIndex = index)
            if (lt < 0) break
            val afterLt = lt + 1
            if (afterLt >= len) break

            var nameEnd = afterLt
            while (nameEnd < len) {
                val ch = html[nameEnd]
                if ((ch in 'a'..'z') || (ch in 'A'..'Z')) {
                    nameEnd += 1
                } else {
                    break
                }
            }
            val tagName = html.substring(afterLt, nameEnd).lowercase()
            if ((tagName != "script" && tagName != "link") ||
                nameEnd >= len ||
                (!html[nameEnd].isWhitespace() && html[nameEnd] != '>' && html[nameEnd] != '/')
            ) {
                index = afterLt
                continue
            }

            var cursor = nameEnd
            var inQuote: Char? = null
            while (cursor < len) {
                val ch = html[cursor]
                if (inQuote != null) {
                    if (ch == inQuote) {
                        inQuote = null
                    }
                } else {
                    if (ch == '"' || ch == '\'') {
                        inQuote = ch
                    } else if (ch == '>') {
                        break
                    }
                }
                cursor += 1
            }
            if (cursor >= len) break

            val attrs = parseAttributes(html, nameEnd, cursor)
            tags.add(ScannedTag(name = tagName, attributes = attrs))
            index = cursor + 1
        }

        return tags
    }

    private fun parseAttributes(html: String, start: Int, end: Int): Map<String, String> {
        val attrs = LinkedHashMap<String, String>()
        var cursor = start

        while (cursor < end) {
            while (cursor < end && (html[cursor].isWhitespace() || html[cursor] == '/')) {
                cursor += 1
            }
            if (cursor >= end) break

            val nameStart = cursor
            while (cursor < end &&
                !html[cursor].isWhitespace() &&
                html[cursor] != '=' &&
                html[cursor] != '/' &&
                html[cursor] != '>'
            ) {
                cursor += 1
            }
            val rawName = html.substring(nameStart, cursor).lowercase()
            if (rawName.isEmpty()) {
                if (cursor < end) cursor += 1
                continue
            }

            while (cursor < end && html[cursor].isWhitespace()) {
                cursor += 1
            }
            if (cursor >= end || html[cursor] != '=') {
                // Boolean attribute (e.g. `crossorigin`)
                attrs.putIfAbsent(rawName, "")
                continue
            }

            cursor += 1 // consume '='
            while (cursor < end && html[cursor].isWhitespace()) {
                cursor += 1
            }
            if (cursor >= end) break

            val first = html[cursor]
            val value: String
            if (first == '"' || first == '\'') {
                val quote = first
                cursor += 1
                val valStart = cursor
                while (cursor < end && html[cursor] != quote) {
                    cursor += 1
                }
                value = html.substring(valStart, cursor)
                if (cursor < end) cursor += 1
            } else {
                val valStart = cursor
                while (cursor < end && !html[cursor].isWhitespace() && html[cursor] != '>') {
                    cursor += 1
                }
                value = html.substring(valStart, cursor)
            }

            attrs.putIfAbsent(rawName, value)
        }

        return attrs
    }
}

/**
 * In-memory index of validated public static asset URLs grouped by serialized server origin
 * so deleting a server profile evicts its cached entries cleanly without persisting server
 * hostnames to unencrypted preferences.
 */
class PrefetchedAssetIndex(
    initial: Map<String, List<String>> = emptyMap(),
) {
    private val lock = Any()
    private val map = LinkedHashMap<String, MutableList<String>>().apply {
        for ((k, v) in initial) {
            put(k, v.toMutableList())
        }
    }

    fun snapshot(): Map<String, List<String>> = synchronized(lock) {
        map.mapValues { it.value.toList() }
    }

    fun urlsFor(origin: Origin): List<String> = synchronized(lock) {
        map[origin.serialized]?.toList().orEmpty()
    }

    fun record(urls: List<String>, origin: Origin) = synchronized(lock) {
        val key = origin.serialized
        val existing = map.getOrPut(key) { ArrayList() }
        val seen = existing.toHashSet()
        for (url in urls) {
            if (seen.add(url)) {
                existing.add(url)
            }
        }
        if (existing.size > AssetCacheConfig.MAX_TRACKED_URLS_PER_ORIGIN) {
            val trimCount = existing.size - AssetCacheConfig.MAX_TRACKED_URLS_PER_ORIGIN
            existing.subList(0, trimCount).clear()
        }
    }

    fun remove(origin: Origin): List<String> = synchronized(lock) {
        map.remove(origin.serialized)?.toList().orEmpty()
    }

    fun removeAll() = synchronized(lock) {
        map.clear()
    }
}
