package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.security.MessageDigest
import java.util.Locale

// ---- Mermaid Diagrams & LaTeX Math Parsing, Gating & Sandboxed Renderer Policy (PA-451) ----
//
// Pure Kotlin/JVM (`:core`), reusable by both Android Native Chat and Android Native Notes.
// Mirrors `apps/ios/Sources/PocketAgentCore/NativeChatRichContent.swift` (`PA-441` Part 3)
// and `apps/web/src/agent/math.ts` (Pandoc / Obsidian / GitHub currency-safe delimiter rules).

object NativeRichContentLimits {
    /** Maximum Mermaid source length accepted for sandboxed rendering (32 KiB). */
    const val MAX_MERMAID_SOURCE_CHARS: Int = 32_768

    /** Maximum LaTeX expression length accepted for sandboxed KaTeX rendering (8 KiB). */
    const val MAX_MATH_SOURCE_CHARS: Int = 8_192

    /** Maximum rendered logical dimension in dp (clamped before snapshot to cap RAM). */
    const val MAX_RENDERED_DIMENSION_DP: Double = 2_400.0

    /** Maximum rasterized bitmap edge in physical pixels to prevent OOM on high-DPI displays. */
    const val MAX_RENDERED_BITMAP_EDGE_PX: Int = 4_096

    /** Hard timeout per sandboxed render job before tearing down the off-screen WebView. */
    const val RENDER_TIMEOUT_MS: Long = 5_000L

    /** Maximum entries retained in the memory-only LRU snapshot cache. */
    const val MAX_CACHE_ENTRIES: Int = 60

    /** Maximum total estimated RAM bytes retained in the memory-only LRU snapshot cache (32 MiB). */
    const val MAX_CACHE_BYTES: Int = 32 * 1024 * 1024

    /** Minimum random byte length for per-session CSP nonces (128-bit = 16 bytes -> 32 hex chars). */
    const val MIN_NONCE_BYTES: Int = 16

    /** Maximum KaTeX `maxSize` option enforced in the sandbox harness. */
    const val KATEX_MAX_SIZE: Int = 500

    /** Maximum KaTeX `maxExpand` option enforced in the sandbox harness. */
    const val KATEX_MAX_EXPAND: Int = 1_000
}

/** Kind of rich content block rendered by the sandboxed off-screen WebView pipeline. */
enum class NativeRichRenderKind(val wireValue: String) {
    MERMAID("mermaid"),
    MATH_BLOCK("mathBlock"),
    MATH_INLINE("mathInline"),
}

/**
 * Block-level segment produced by [NativeChatRichMarkdownSplitter].
 * Keeps [NativeNoteMarkdownBlock] unchanged so existing callers stay unaffected.
 */
sealed class NativeRichBlockSegment {
    data class Markdown(val block: NativeNoteMarkdownBlock) : NativeRichBlockSegment()
    data class MermaidDiagram(val source: String, val isComplete: Boolean) : NativeRichBlockSegment()
    data class MathBlock(val tex: String) : NativeRichBlockSegment()
}

/**
 * Inline token emitted when splitting prose around LaTeX math expressions
 * (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`), skipping inline `` `code` `` spans.
 */
sealed class NativeInlineMathToken {
    data class Text(val value: String) : NativeInlineMathToken()
    data class Math(
        val tex: String,
        val displayMode: Boolean,
        val raw: String,
    ) : NativeInlineMathToken()
}

/** Pure, zero-Android gating rules for Mermaid diagrams and LaTeX math. */
object NativeChatMermaidDetector {
    fun isMermaidLanguage(language: String?): Boolean {
        val trimmed = language?.trim()?.lowercase(Locale.US) ?: return false
        return trimmed == "mermaid"
    }

    /**
     * Ultra-fast pre-check avoiding any extra Markdown/math scanning on ordinary plain prose
     * and ensuring zero per-token overhead for turns without diagrams or math.
     */
    fun hasRichContentHints(markdown: String): Boolean {
        if (markdown.contains('$')) return true
        if (markdown.contains("\\(") || markdown.contains("\\[")) return true
        if (markdown.contains("mermaid", ignoreCase = true)) return true
        return false
    }

    /**
     * Mermaid blocks render strictly when the message is finished (`!isStreaming`),
     * the fence is explicitly closed (`isFenceClosed`), App Lock is inactive, and
     * source length is within [NativeRichContentLimits.MAX_MERMAID_SOURCE_CHARS].
     */
    fun shouldRenderMermaid(
        source: String,
        isStreaming: Boolean,
        isFenceClosed: Boolean,
        isLocked: Boolean,
    ): Boolean {
        if (isStreaming || !isFenceClosed || isLocked) return false
        if (source.trim().isEmpty()) return false
        if (source.length > NativeRichContentLimits.MAX_MERMAID_SOURCE_CHARS) return false
        if (source.indexOf('\u0000') >= 0) return false
        return true
    }

    /**
     * LaTeX math renders strictly when the message is finished (`!isStreaming`),
     * App Lock is inactive, and source length is within [NativeRichContentLimits.MAX_MATH_SOURCE_CHARS].
     */
    fun shouldRenderMath(
        tex: String,
        isStreaming: Boolean,
        isLocked: Boolean,
    ): Boolean {
        if (isStreaming || isLocked) return false
        if (tex.trim().isEmpty()) return false
        if (tex.length > NativeRichContentLimits.MAX_MATH_SOURCE_CHARS) return false
        if (tex.indexOf('\u0000') >= 0) return false
        return true
    }
}

// ---- LaTeX Math Delimiter Scanner (Exact Parity with `apps/web/src/agent/math.ts` & Swift) ----

data class NativeInlineMathMatch(
    val startIndex: Int,
    val endIndex: Int,
    val tex: String,
    val displayMode: Boolean,
)

data class NativeBlockMathMatch(
    val tex: String,
    val nextIndex: Int,
)

object NativeChatMathParser {
    /**
     * Splits a single prose block into alternating [NativeInlineMathToken.Text] and
     * [NativeInlineMathToken.Math] tokens, skipping inline `` `code` `` spans so
     * `` `$x$` `` never renders as math.
     */
    fun splitInlineMath(text: String): List<NativeInlineMathToken> {
        if (text.isEmpty()) return emptyList()
        if (!text.contains('$') && !text.contains("\\(") && !text.contains("\\[")) {
            return listOf(NativeInlineMathToken.Text(text))
        }

        val tokens = ArrayList<NativeInlineMathToken>()
        var textStart = 0
        var idx = 0
        var inCodeTicks = 0

        fun flushText(end: Int) {
            if (textStart < end) {
                val slice = text.substring(textStart, end)
                if (slice.isNotEmpty()) {
                    tokens.add(NativeInlineMathToken.Text(slice))
                }
            }
        }

        while (idx < text.length) {
            val ch = text[idx]

            // Respect inline code spans (`...`, ``...``).
            if (ch == '`') {
                var runEnd = idx
                while (runEnd < text.length && text[runEnd] == '`') {
                    runEnd += 1
                }
                val count = runEnd - idx
                if (inCodeTicks == 0) {
                    inCodeTicks = count
                } else if (inCodeTicks == count) {
                    inCodeTicks = 0
                }
                idx = runEnd
                continue
            }

            if (inCodeTicks == 0 && (ch == '$' || ch == '\\')) {
                val match = matchInlineMathAt(text, idx)
                if (match != null) {
                    flushText(match.startIndex)
                    tokens.add(
                        NativeInlineMathToken.Math(
                            tex = match.tex,
                            displayMode = match.displayMode,
                            raw = text.substring(match.startIndex, match.endIndex),
                        ),
                    )
                    idx = match.endIndex
                    textStart = idx
                    continue
                }
                // Skip consecutive `$` runs so an unmatched `$$` is not re-checked as `$`.
                if (ch == '$' && idx + 1 < text.length && text[idx + 1] == '$') {
                    var skip = idx + 1
                    while (skip < text.length && text[skip] == '$') {
                        skip += 1
                    }
                    idx = skip
                    continue
                }
            }

            idx += 1
        }

        flushText(text.length)
        return tokens
    }

    /**
     * Attempts to match an inline math expression (`$...$`, `$$...$$`, `\(...\)`, or `\[...\]`)
     * starting at [index] in [src]. Stays within a single line and applies currency guards
     * matching `matchInlineMathAt` in `apps/web/src/agent/math.ts` and `NativeChatRichContent.swift`.
     */
    fun matchInlineMathAt(src: String, index: Int): NativeInlineMathMatch? {
        if (index < 0 || index >= src.length) return null
        val ch = src[index]

        if (ch == '$') {
            if (isEscaped(src, index)) return null
            val afterFirst = index + 1
            if (afterFirst >= src.length) return null

            // Inline display math `$$...$$`
            if (src[afterFirst] == '$') {
                val afterSecond = afterFirst + 1
                if (afterSecond >= src.length) return null
                // Do not match `$$$` as empty `$$` + `$`.
                if (src[afterSecond] == '$') return null

                var cursor = afterSecond
                while (cursor < src.length && !isLineBreak(src[cursor])) {
                    if (src[cursor] == '\\') {
                        cursor = if (cursor + 1 < src.length) cursor + 2 else src.length
                        continue
                    }
                    if (src[cursor] == '$' && cursor + 1 < src.length && src[cursor + 1] == '$') {
                        val tex = src.substring(afterSecond, cursor)
                        if (tex.trim().isEmpty()) return null
                        return NativeInlineMathMatch(
                            startIndex = index,
                            endIndex = cursor + 2,
                            tex = tex,
                            displayMode = true,
                        )
                    }
                    cursor += 1
                }
                return null
            }

            // Inline single-dollar math `$...$` (Pandoc / Obsidian / GitHub currency-safe rules).
            if (index > 0) {
                val prev = src[index - 1]
                if (isAsciiAlphaNum(prev) || prev == '$') return null
            }
            val firstInner = src[afterFirst]
            if (isSpaceOrTab(firstInner) || isLineBreak(firstInner) || firstInner == '$') {
                return null
            }

            var cursor = afterFirst
            while (cursor < src.length && !isLineBreak(src[cursor])) {
                if (src[cursor] == '\\') {
                    cursor = if (cursor + 1 < src.length) cursor + 2 else src.length
                    continue
                }
                if (src[cursor] == '$') {
                    val prevChar = src[cursor - 1]
                    val afterClose = cursor + 1
                    val nextChar = if (afterClose < src.length) src[afterClose] else null
                    if (isSpaceOrTab(prevChar) ||
                        (nextChar != null && isAsciiDigit(nextChar)) ||
                        nextChar == '$' ||
                        cursor == afterFirst
                    ) {
                        return null
                    }
                    val tex = src.substring(afterFirst, cursor)
                    return NativeInlineMathMatch(
                        startIndex = index,
                        endIndex = afterClose,
                        tex = tex,
                        displayMode = false,
                    )
                }
                cursor += 1
            }
            return null
        }

        // LaTeX inline `\(...\)` or inline `\[...\]`
        if (ch == '\\' && !isEscaped(src, index)) {
            val openerIdx = index + 1
            if (openerIdx >= src.length) return null
            val opener = src[openerIdx]
            if (opener != '(' && opener != '[') return null
            val closer = if (opener == '(') ')' else ']'
            val contentStart = openerIdx + 1
            var cursor = contentStart

            while (cursor < src.length && !isLineBreak(src[cursor])) {
                if (src[cursor] == '\\') {
                    val next = cursor + 1
                    if (next < src.length && src[next] == closer) {
                        val tex = src.substring(contentStart, cursor)
                        if (tex.trim().isEmpty()) return null
                        return NativeInlineMathMatch(
                            startIndex = index,
                            endIndex = next + 1,
                            tex = tex,
                            displayMode = opener == '[',
                        )
                    }
                    cursor = if (next < src.length) next + 1 else src.length
                    continue
                }
                cursor += 1
            }
            return null
        }

        return null
    }

    /**
     * Matches a block-level display math block (`$$ ... $$` or `\[ ... \]`, single-line or
     * multi-line with optional 0-3 spaces/tabs indent) starting at `lines[startIndex]`.
     */
    fun matchBlockMath(lines: List<String>, startIndex: Int): NativeBlockMathMatch? {
        if (startIndex < 0 || startIndex >= lines.size) return null
        val firstLine = lines[startIndex]

        // Optional 0-3 leading spaces/tabs matching `^[ \t]{0,3}(\$\$|\\\[)`.
        var leadIdx = 0
        var leadCount = 0
        while (leadIdx < firstLine.length && leadCount < 3 && isSpaceOrTab(firstLine[leadIdx])) {
            leadIdx += 1
            leadCount += 1
        }
        val remainder = firstLine.substring(leadIdx)
        val isDollar: Boolean
        val contentStartOnFirstLine: Int
        when {
            remainder.startsWith("$$") -> {
                val afterOpen = leadIdx + 2
                // Do not treat `$$$` as a `$$` block delimiter.
                if (afterOpen < firstLine.length && firstLine[afterOpen] == '$') return null
                isDollar = true
                contentStartOnFirstLine = afterOpen
            }
            remainder.startsWith("\\[") -> {
                isDollar = false
                contentStartOnFirstLine = leadIdx + 2
            }
            else -> return null
        }

        // Case 1: Single-line block (`$$ E = mc^2 $$` or `\[ E = mc^2 \]`).
        val firstRest = firstLine.substring(contentStartOnFirstLine)
        val closedOnFirst = extractBlockMathClose(firstRest, isDollar)
        if (closedOnFirst != null) {
            val tex = closedOnFirst.trim()
            return if (tex.isNotEmpty()) NativeBlockMathMatch(tex = tex, nextIndex = startIndex + 1) else null
        }

        // Case 2: Multi-line block spanning subsequent lines until closing `$$` or `\]`.
        val collected = ArrayList<String>()
        if (firstRest.trim().isNotEmpty()) {
            collected.add(firstRest)
        }
        var lineIdx = startIndex + 1
        while (lineIdx < lines.size) {
            val line = lines[lineIdx]
            val closedBefore = extractBlockMathClose(line, isDollar)
            if (closedBefore != null) {
                if (closedBefore.trim().isNotEmpty()) {
                    collected.add(closedBefore)
                }
                val tex = collected.joinToString("\n").trim()
                return if (tex.isNotEmpty()) NativeBlockMathMatch(tex = tex, nextIndex = lineIdx + 1) else null
            }
            collected.add(line)
            lineIdx += 1
        }
        return null
    }

    private fun extractBlockMathClose(line: String, isDollar: Boolean): String? {
        var idx = 0
        while (idx < line.length) {
            if (line[idx] == '\\') {
                val next = idx + 1
                if (!isDollar && next < line.length && line[next] == ']') {
                    val tail = line.substring(next + 1)
                    return if (tail.all(::isSpaceOrTab)) line.substring(0, idx) else null
                }
                idx = if (next < line.length) next + 1 else line.length
                continue
            }
            if (isDollar && line[idx] == '$') {
                val next = idx + 1
                if (next < line.length && line[next] == '$') {
                    val afterClose = next + 1
                    if (afterClose < line.length && line[afterClose] == '$') {
                        // `$$$` is not a valid closing delimiter.
                        idx = afterClose
                        continue
                    }
                    val tail = line.substring(afterClose)
                    return if (tail.all(::isSpaceOrTab)) line.substring(0, idx) else null
                }
            }
            idx += 1
        }
        return null
    }

    private fun isEscaped(src: String, index: Int): Boolean {
        var count = 0
        var cursor = index - 1
        while (cursor >= 0 && src[cursor] == '\\') {
            count += 1
            cursor -= 1
        }
        return (count and 1) == 1
    }

    private fun isAsciiAlphaNum(ch: Char): Boolean =
        ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z'

    private fun isAsciiDigit(ch: Char): Boolean = ch in '0'..'9'

    private fun isSpaceOrTab(ch: Char): Boolean = ch == ' ' || ch == '\t'

    private fun isLineBreak(ch: Char): Boolean = ch == '\n' || ch == '\r'
}

// ---- Block-Level Rich Markdown Splitter (Zero Streaming Overhead) ----

object NativeChatRichMarkdownSplitter {
    private data class FenceOpen(val char: Char, val count: Int, val language: String?)

    /**
     * Splits Markdown into standard [NativeNoteMarkdownBlock] segments interleaved with
     * finished [NativeRichBlockSegment.MermaidDiagram] and [NativeRichBlockSegment.MathBlock]
     * segments.
     *
     * Performance invariant:
     * - While [isStreaming] is `true`, or when [NativeChatMermaidDetector.hasRichContentHints]
     *   is `false`, delegates directly to [NativeNoteMarkdownParser.parse] with zero extra
     *   diagram/math scanning so streaming and ordinary turns stay identical and flicker-free.
     */
    fun parseBlocks(
        markdown: String,
        isStreaming: Boolean,
        parseFrontmatter: Boolean = false,
        parseObsidianInline: Boolean = false,
    ): List<NativeRichBlockSegment> {
        if (markdown.isEmpty()) return emptyList()

        if (isStreaming || !NativeChatMermaidDetector.hasRichContentHints(markdown)) {
            return NativeNoteMarkdownParser.parse(
                raw = markdown,
                parseFrontmatter = parseFrontmatter,
                parseObsidianInline = parseObsidianInline,
            ).blocks.map { NativeRichBlockSegment.Markdown(it) }
        }

        val normalized = markdown
            .replace("\r\n", "\n")
            .replace('\r', '\n')
        val allLines = normalized.split('\n')
        val startLineIndex = if (parseFrontmatter) {
            NativeNoteMarkdownParser.parseFrontmatter(normalized).second
        } else {
            0
        }
        val lines = if (startLineIndex in 1..allLines.size) {
            allLines.subList(startLineIndex, allLines.size)
        } else {
            allLines
        }

        val segments = ArrayList<NativeRichBlockSegment>()
        val markdownBuffer = ArrayList<String>()

        fun flushMarkdownBuffer() {
            if (markdownBuffer.isEmpty()) return
            val chunk = markdownBuffer.joinToString("\n")
            markdownBuffer.clear()
            val blocks = NativeNoteMarkdownParser.parse(
                raw = chunk,
                parseFrontmatter = false,
                parseObsidianInline = parseObsidianInline,
            ).blocks
            for (block in blocks) {
                segments.add(NativeRichBlockSegment.Markdown(block))
            }
        }

        var idx = 0
        while (idx < lines.size) {
            val rawLine = lines[idx]
            val trimmed = rawLine.trim()

            // 1. Fenced code block (``` or ~~~) — intercept `mermaid` fences while keeping
            // all non-mermaid fences intact inside `markdownBuffer` so code blocks render
            // normally and never have `$...$` or `$$...$$` extracted from code.
            val fence = parseFenceOpen(trimmed)
            if (fence != null) {
                val bodyLines = ArrayList<String>()
                var scanIdx = idx + 1
                var isClosed = false
                while (scanIdx < lines.size) {
                    val candidate = lines[scanIdx]
                    if (isFenceClose(candidate.trim(), fence.char, fence.count)) {
                        isClosed = true
                        scanIdx += 1
                        break
                    }
                    bodyLines.add(candidate)
                    scanIdx += 1
                }

                if (NativeChatMermaidDetector.isMermaidLanguage(fence.language)) {
                    flushMarkdownBuffer()
                    segments.add(
                        NativeRichBlockSegment.MermaidDiagram(
                            source = bodyLines.joinToString("\n"),
                            isComplete = isClosed,
                        ),
                    )
                } else {
                    for (lineIdx in idx until scanIdx) {
                        markdownBuffer.add(lines[lineIdx])
                    }
                }
                idx = scanIdx
                continue
            }

            // 2. Block-level display math (`$$ ... $$` or `\[ ... \]`).
            val blockMath = NativeChatMathParser.matchBlockMath(lines, idx)
            if (blockMath != null) {
                flushMarkdownBuffer()
                segments.add(NativeRichBlockSegment.MathBlock(tex = blockMath.tex))
                idx = blockMath.nextIndex
                continue
            }

            markdownBuffer.add(rawLine)
            idx += 1
        }

        flushMarkdownBuffer()
        return segments
    }

    private fun parseFenceOpen(trimmed: String): FenceOpen? {
        if (trimmed.length < 3) return null
        val first = trimmed[0]
        if (first != '`' && first != '~') return null
        var count = 0
        while (count < trimmed.length && trimmed[count] == first) {
            count += 1
        }
        if (count < 3) return null
        val rest = trimmed.substring(count).trim()
        if (first == '`' && rest.contains('`')) return null
        val lang = rest.split(' ', '\t').firstOrNull()?.takeIf { it.isNotEmpty() }
        return FenceOpen(char = first, count = count, language = lang)
    }

    private fun isFenceClose(trimmed: String, char: Char, minCount: Int): Boolean {
        if (trimmed.length < minCount) return false
        var count = 0
        for (ch in trimmed) {
            if (ch == char) count += 1 else return false
        }
        return count >= minCount
    }
}

// ---- Sandboxed Off-Screen Android WebView Security Policy & HTML Shell Builder ----

/**
 * Pure-JVM specification of every security & isolation setting applied to the single shared
 * off-screen Android `WebView` in `ChatSandboxedRichRenderer`. Kept in `:core` so `:core:test`
 * directly verifies every invariant.
 */
data class SandboxedRichWebViewSettingsPolicy(
    val profileName: String = PROFILE_NAME,
    val loadBaseUrl: String? = null,
    val loadMimeType: String = "text/html",
    val loadEncoding: String = "utf-8",
    val loadHistoryUrl: String? = null,
    val javaScriptEnabled: Boolean = true,
    val blockNetworkLoads: Boolean = true,
    val blockNetworkImage: Boolean = true,
    val allowFileAccess: Boolean = false,
    val allowContentAccess: Boolean = false,
    val allowFileAccessFromFileURLs: Boolean = false,
    val allowUniversalAccessFromFileURLs: Boolean = false,
    val domStorageEnabled: Boolean = false,
    val databaseEnabled: Boolean = false,
    val cacheModeName: String = "LOAD_NO_CACHE",
    val supportMultipleWindows: Boolean = false,
    val javaScriptCanOpenWindowsAutomatically: Boolean = false,
    val geolocationEnabled: Boolean = false,
    val acceptCookiesOnDedicatedProfile: Boolean = false,
    val acceptThirdPartyCookies: Boolean = false,
    val javascriptInterfaceBridgeCount: Int = 0,
    val interceptedRequestHttpStatus: Int = 403,
    val cancelAllOverrideUrlNavigations: Boolean = true,
    val renderTimeoutMs: Long = NativeRichContentLimits.RENDER_TIMEOUT_MS,
) {
    companion object {
        const val PROFILE_NAME: String = "pocketagent_rich_renderer_sandbox"
        const val ASSET_DIR: String = "rich-renderers"
        const val MERMAID_ASSET_PATH: String = "$ASSET_DIR/mermaid.min.js"
        const val KATEX_JS_ASSET_PATH: String = "$ASSET_DIR/katex.min.js"
        const val KATEX_CSS_ASSET_PATH: String = "$ASSET_DIR/katex-inlined.min.css"
    }
}

/** Bundled offline renderer source blobs read from `assets/rich-renderers/`. */
data class RichRendererBundledAssets(
    val mermaidJs: String?,
    val katexJs: String?,
    val katexCss: String?,
) {
    val hasMermaid: Boolean get() = !mermaidJs.isNullOrEmpty()
    val hasKaTeX: Boolean get() = !katexJs.isNullOrEmpty() && !katexCss.isNullOrEmpty()
    val hasAnyRenderer: Boolean get() = hasMermaid || hasKaTeX
}

/** Pure-JVM security policy, CSP builder, cache-key hasher, and HTML/JS shell builder. */
object NativeRichRendererSecurityPolicy {
    val webViewPolicy: SandboxedRichWebViewSettingsPolicy = SandboxedRichWebViewSettingsPolicy()

    /**
     * Encodes cryptographically random bytes (>= 128 bits / 16 bytes) into a lowercase hex
     * CSP nonce. Rejects short byte arrays so callers cannot accidentally weaken nonce entropy.
     */
    fun encodeNonceHex(randomBytes: ByteArray): String {
        require(randomBytes.size >= NativeRichContentLimits.MIN_NONCE_BYTES) {
            "CSP nonce requires at least ${NativeRichContentLimits.MIN_NONCE_BYTES} random bytes (128 bits)."
        }
        val hex = CharArray(randomBytes.size * 2)
        val digits = "0123456789abcdef"
        for (i in randomBytes.indices) {
            val v = randomBytes[i].toInt() and 0xFF
            hex[i * 2] = digits[v ushr 4]
            hex[i * 2 + 1] = digits[v and 0x0F]
        }
        return String(hex)
    }

    /**
     * Strict CSP `<meta>` header allowing ONLY the single nonce-tagged bundled script
     * (`mermaid.min.js` / `katex.min.js` + harness), inline styles (required by SVG/KaTeX
     * layout), and `data:` images/fonts (inlined KaTeX woff2), with zero network egress,
     * zero `'unsafe-eval'`, zero `'unsafe-inline'` scripts, and zero frames/objects/forms.
     */
    fun buildCSPHeader(nonce: String): String {
        val cleanNonce = nonce.filter { ch ->
            ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z'
        }
        val scriptSrc = if (cleanNonce.isEmpty()) "'none'" else "'nonce-$cleanNonce'"
        return "default-src 'none'; script-src $scriptSrc; style-src 'unsafe-inline'; " +
            "img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; " +
            "object-src 'none'; media-src 'none'; form-action 'none'; base-uri 'none';"
    }

    /**
     * Request interception policy enforced by `WebViewClient.shouldInterceptRequest`:
     * permits ONLY Chromium WebView's single synthetic main-frame placeholder URL
     * (`data:text/html;charset=utf-8;base64,` / `data:text/html;charset=utf-8,`) emitted
     * internally by `loadDataWithBaseURL(null, html, "text/html", "utf-8", null)` before
     * [hasLoadedInitialShell] flips to `true`. Every subresource, every post-shell request,
     * and every `http:`, `https:`, `file:`, `content:`, `ws:`, `ftp:`, `blob:`, `javascript:`,
     * or arbitrary `data:` URL returns `false` and is denied unconditionally with HTTP 403.
     */
    fun isAllowedInitialShellIntercept(
        url: String?,
        isForMainFrame: Boolean,
        hasLoadedInitialShell: Boolean,
    ): Boolean {
        if (!isForMainFrame || hasLoadedInitialShell) return false
        val trimmed = url?.trim() ?: return false
        return trimmed.equals("data:text/html;charset=utf-8;base64,", ignoreCase = true) ||
            trimmed.equals("data:text/html;charset=utf-8,", ignoreCase = true)
    }

    /**
     * Navigation allowlist mirroring iOS/macOS `NativeRichRendererSecurityPolicy`:
     * permits strictly the initial opaque `about:blank` shell load before
     * [hasLoadedInitialShell] becomes `true`, and cancels every subsequent navigation
     * (`http:`, `https:`, `file:`, `content:`, `javascript:`, `data:`, `intent:`).
     */
    fun isAllowedNavigation(url: String?, hasLoadedInitialShell: Boolean): Boolean {
        if (hasLoadedInitialShell) return false
        val trimmed = url?.trim().orEmpty()
        return trimmed.isEmpty() || trimmed.equals("about:blank", ignoreCase = true)
    }

    /**
     * Validates and bounds untrusted Mermaid or LaTeX source prior to invoking the renderer.
     */
    fun validateSource(source: String, kind: NativeRichRenderKind): String? {
        if (source.indexOf('\u0000') >= 0) return null
        val trimmed = source.trim()
        if (trimmed.isEmpty()) return null
        val limit = when (kind) {
            NativeRichRenderKind.MERMAID -> NativeRichContentLimits.MAX_MERMAID_SOURCE_CHARS
            NativeRichRenderKind.MATH_BLOCK,
            NativeRichRenderKind.MATH_INLINE,
            -> NativeRichContentLimits.MAX_MATH_SOURCE_CHARS
        }
        if (source.length > limit) return null
        return trimmed
    }

    /** Quantizes layout widths into 40 dp buckets clamped to `240..1200` dp for high cache hit rate. */
    fun widthBucketDp(widthDp: Float): Int {
        val rounded = (Math.round(widthDp / 40.0) * 40).toInt()
        return rounded.coerceIn(240, 1_200)
    }

    /** Deterministic SHA-256 memory-cache key for a rendered diagram or math snapshot. */
    fun cacheKey(
        kind: NativeRichRenderKind,
        source: String,
        isDark: Boolean,
        isHighContrast: Boolean = false,
        maxWidthBucketDp: Int,
        densityBucket: Int = 200,
    ): String {
        val clampedWidth = maxOf(64, maxWidthBucketDp)
        val clampedDensity = densityBucket.coerceIn(100, 600)
        val payload = "${kind.wireValue}|${if (isDark) "d" else "l"}|${if (isHighContrast) "hc" else "std"}|$clampedWidth|$clampedDensity|$source"
        val digest = MessageDigest.getInstance("SHA-256").digest(payload.toByteArray(Charsets.UTF_8))
        val out = CharArray(digest.size * 2)
        val digits = "0123456789abcdef"
        for (i in digest.indices) {
            val v = digest[i].toInt() and 0xFF
            out[i * 2] = digits[v ushr 4]
            out[i * 2 + 1] = digits[v and 0x0F]
        }
        return String(out)
    }

    /** Escapes closing `</script` sequences case-insensitively before inlining JS into HTML. */
    fun escapeClosingScriptTag(script: String): String =
        Regex("</script", RegexOption.IGNORE_CASE).replace(script, "<\\/script")

    /** Escapes closing `</style` sequences case-insensitively before inlining CSS into HTML. */
    fun escapeClosingStyleTag(css: String): String =
        Regex("</style", RegexOption.IGNORE_CASE).replace(css, "<\\/style")

    /**
     * Builds the strictly offline, nonce-CSP-hardened HTML shell loaded via
     * `loadDataWithBaseURL(null, html, "text/html", "utf-8", null)` (opaque `null` origin).
     *
     * Mirrors `MacSandboxedRichRenderer.buildSandboxedShellHTML` (`PA-441` Part 3):
     * - Per-session 128-bit nonce CSP with NO `'unsafe-eval'` and zero network egress.
     * - Zero `@JavascriptInterface` bridges: jobs are triggered via one-way `evaluateJavascript`
     *   calling `window.__paStartRender(payload)` and polled via `window.__paPollRender(jobId)`.
     * - Mermaid `securityLevel: 'strict'`, `htmlLabels: false`, plus SVG DOM sanitization
     *   stripping forbidden tags (`script`, `foreignObject`, `iframe`, `object`, `embed`, etc.),
     *   `on*` event handlers, and non-fragment `href`/`xlink:href`/`src` attributes.
     * - KaTeX `trust: false`, `throwOnError: true`, `maxSize: 500`, `maxExpand: 1000`, awaiting
     *   `document.fonts.ready`, plus baseline descent measurement for inline math alignment.
     */
    fun buildSandboxedShellHtml(
        nonce: String,
        assets: RichRendererBundledAssets,
    ): String {
        val cleanNonce = nonce.filter { ch ->
            ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z'
        }
        val csp = buildCSPHeader(cleanNonce)
        val katexStyle = assets.katexCss?.let { "<style>${escapeClosingStyleTag(it)}</style>" }.orEmpty()
        val mermaidScript = assets.mermaidJs?.let {
            "<script nonce=\"$cleanNonce\">${escapeClosingScriptTag(it)}</script>"
        }.orEmpty()
        val katexScript = assets.katexJs?.let {
            "<script nonce=\"$cleanNonce\">${escapeClosingScriptTag(it)}</script>"
        }.orEmpty()

        return """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">
        <meta http-equiv="Content-Security-Policy" content="$csp">
        $katexStyle
        <style>
        html, body {
          margin: 0;
          padding: 0;
          background: transparent;
          overflow: hidden;
          font-family: Roboto, -apple-system, BlinkMacSystemFont, sans-serif;
          -webkit-font-smoothing: antialiased;
        }
        #pa-root {
          display: inline-block;
          box-sizing: border-box;
          background: transparent;
        }
        #pa-root.pa-dark { color: #f2f4f8; }
        #pa-root.pa-light { color: #0b0b0d; }
        #pa-root.pa-block-math {
          padding: 8px 12px;
          font-size: 16px;
        }
        #pa-root.pa-inline-math {
          padding: 1px 2px;
          font-size: 15px;
          line-height: 1.25;
        }
        #pa-root.pa-mermaid {
          padding: 10px;
        }
        #pa-root svg {
          display: block;
          max-width: 100%;
          height: auto;
        }
        </style>
        </head>
        <body>
        <div id="pa-root"></div>
        $mermaidScript
        $katexScript
        <script nonce="$cleanNonce">
        window.__paRenderSeq = 0;
        window.__paJobState = null;

        window.__paSanitizeSvg = function(container) {
          var forbidden = container.querySelectorAll('script, foreignObject, iframe, object, embed, link, meta, audio, video, form, input');
          for (var i = 0; i < forbidden.length; i++) {
            forbidden[i].remove();
          }
          var all = container.querySelectorAll('*');
          for (var j = 0; j < all.length; j++) {
            var el = all[j];
            var attrs = Array.prototype.slice.call(el.attributes || []);
            for (var k = 0; k < attrs.length; k++) {
              var name = attrs[k].name.toLowerCase();
              var val = String(attrs[k].value || '').trim().toLowerCase();
              if (name.indexOf('on') === 0) {
                el.removeAttribute(attrs[k].name);
              } else if (name === 'href' || name === 'xlink:href' || name === 'src' || name === 'action' || name === 'formaction') {
                if (val.indexOf('#') !== 0) {
                  el.removeAttribute(attrs[k].name);
                }
              }
            }
          }
        };

        window.__paStartRender = function(payload) {
          var jobId = Number(payload && payload.jobId) || 0;
          var kind = String((payload && payload.kind) || '');
          var source = String((payload && payload.source) || '');
          var isDark = Boolean(payload && payload.isDark);
          var maxWidth = Math.max(240, Math.min(2400, Number(payload && payload.maxWidth) || 640));
          window.__paJobState = { id: jobId, status: 'pending', result: null };

          (async function() {
            var root = document.getElementById('pa-root');
            if (!root) {
              if (window.__paJobState && window.__paJobState.id === jobId) {
                window.__paJobState = { id: jobId, status: 'done', result: { ok: false, width: 0, height: 0, descent: 0 } };
              }
              return;
            }
            root.innerHTML = '';
            root.className = isDark ? 'pa-dark' : 'pa-light';
            root.style.maxWidth = maxWidth + 'px';

            try {
              if (kind === 'mermaid') {
                if (typeof mermaid === 'undefined' || !mermaid || typeof mermaid.render !== 'function') {
                  throw new Error('Mermaid renderer not bundled.');
                }
                root.classList.add('pa-mermaid');
                mermaid.initialize({
                  startOnLoad: false,
                  securityLevel: 'strict',
                  htmlLabels: false,
                  theme: isDark ? 'dark' : 'default',
                  flowchart: { htmlLabels: false },
                  class: { htmlLabels: false }
                });
                await mermaid.parse(source);
                window.__paRenderSeq = (window.__paRenderSeq || 0) + 1;
                var diagramId = 'pa_mmd_' + window.__paRenderSeq;
                var rendered = await mermaid.render(diagramId, source);
                var svgText = rendered && typeof rendered.svg === 'string' ? rendered.svg : '';
                if (!svgText) {
                  throw new Error('Empty Mermaid SVG.');
                }
                root.innerHTML = svgText;
                if (typeof window.__paSanitizeSvg === 'function') {
                  window.__paSanitizeSvg(root);
                }
                var stray = document.getElementById('d' + diagramId);
                if (stray) stray.remove();
                var rect = root.getBoundingClientRect();
                var out = {
                  ok: rect.width > 1 && rect.height > 1,
                  width: rect.width,
                  height: rect.height,
                  descent: 0
                };
                if (window.__paJobState && window.__paJobState.id === jobId) {
                  window.__paJobState = { id: jobId, status: 'done', result: out };
                }
                return;
              }

              if (kind === 'mathBlock' || kind === 'mathInline') {
                if (typeof katex === 'undefined' || !katex || typeof katex.render !== 'function') {
                  throw new Error('KaTeX renderer not bundled.');
                }
                var isBlock = (kind === 'mathBlock');
                root.classList.add(isBlock ? 'pa-block-math' : 'pa-inline-math');
                var target = document.createElement(isBlock ? 'div' : 'span');
                root.appendChild(target);
                katex.render(source, target, {
                  displayMode: isBlock,
                  throwOnError: true,
                  strict: false,
                  trust: false,
                  maxSize: ${NativeRichContentLimits.KATEX_MAX_SIZE},
                  maxExpand: ${NativeRichContentLimits.KATEX_MAX_EXPAND},
                  output: 'html'
                });
                if (target.querySelector('a, script, iframe, object, embed, foreignObject')) {
                  throw new Error('Forbidden KaTeX node.');
                }
                void root.offsetWidth;
                if (document.fonts && document.fonts.ready) {
                  await document.fonts.ready;
                }
                var mRect = root.getBoundingClientRect();
                var descent = 0;
                if (!isBlock) {
                  var probe = document.createElement('span');
                  probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
                  target.appendChild(probe);
                  descent = mRect.bottom - probe.getBoundingClientRect().bottom;
                  probe.remove();
                }
                var mathOut = {
                  ok: mRect.width > 1 && mRect.height > 1,
                  width: mRect.width,
                  height: mRect.height,
                  descent: descent
                };
                if (window.__paJobState && window.__paJobState.id === jobId) {
                  window.__paJobState = { id: jobId, status: 'done', result: mathOut };
                }
                return;
              }

              throw new Error('Unknown render kind.');
            } catch (err) {
              root.innerHTML = '';
              if (window.__paJobState && window.__paJobState.id === jobId) {
                window.__paJobState = { id: jobId, status: 'done', result: { ok: false, width: 0, height: 0, descent: 0 } };
              }
            }
          })();
          return 'started';
        };

        window.__paPollRender = function(jobId) {
          var st = window.__paJobState;
          if (!st || st.id !== jobId) return JSON.stringify({ status: 'stale' });
          if (st.status !== 'done') return JSON.stringify({ status: 'pending' });
          return JSON.stringify({ status: 'done', result: st.result });
        };
        </script>
        </body>
        </html>
        """.trimIndent()
    }

    /**
     * Builds a safe one-way `evaluateJavascript` call passing JSON-encoded untrusted input
     * into `window.__paStartRender(JSON.parse(...))` so untrusted Mermaid/LaTeX characters
     * (quotes, newlines, `</script>`, U+2028/U+2029) can never break out into JS code.
     */
    fun buildStartRenderScript(
        jobId: Long,
        kind: NativeRichRenderKind,
        source: String,
        isDark: Boolean,
        maxWidthDp: Int,
    ): String {
        val payloadJson = buildJsonObject {
            put("jobId", jobId)
            put("kind", kind.wireValue)
            put("source", source)
            put("isDark", isDark)
            put("maxWidth", maxWidthDp.coerceIn(240, NativeRichContentLimits.MAX_RENDERED_DIMENSION_DP.toInt()))
        }.toString()
        val encodedLiteral = Json.encodeToString(payloadJson)
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
            .replace("</", "<\\/")
        return "window.__paStartRender && window.__paStartRender(JSON.parse($encodedLiteral));"
    }

    /** Builds the one-way `evaluateJavascript` poll expression for [jobId]. */
    fun buildPollRenderScript(jobId: Long): String =
        "window.__paPollRender ? window.__paPollRender($jobId) : '{\"status\":\"stale\"}';"
}
