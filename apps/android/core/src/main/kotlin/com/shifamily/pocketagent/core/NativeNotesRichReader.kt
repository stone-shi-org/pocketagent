package com.shifamily.pocketagent.core

import java.net.URI
import java.net.URLDecoder
import java.util.Locale

// ---- Inline Vault Image Resolution (PA-457) ----

/**
 * Resolution outcome for an inline image (`![[image.png]]`, `![[image.png|300]]`, or
 * relative `![alt](path)`) inside a native Markdown note.
 *
 * Security invariants:
 * - Vault images resolve strictly to same-origin
 *   `GET [/h/<hostId>]/api/doc-workspaces/:id/files/download?path=<encoded>&inline=1`,
 *   verified against [OriginGuard] and [NativeNotesPathPolicy].
 * - Remote `http(s)://` images are NEVER auto-fetched; they resolve strictly to [RemoteLink].
 */
sealed class NativeVaultImageResolution {
    data class SameOriginVaultImage(
        val url: String,
        val vaultPath: String,
        val filename: String,
        val mimeType: String,
        val altText: String,
        val preferredWidthDp: Int? = null,
    ) : NativeVaultImageResolution()

    data class RemoteLink(
        val url: String,
        val label: String,
    ) : NativeVaultImageResolution()

    data class Unavailable(
        val name: String,
        val altText: String,
    ) : NativeVaultImageResolution()
}

/**
 * Pure-JVM vault image resolver mirroring `NativeNotesRichReader.swift` and
 * `apps/web/src/notes/note-markdown.ts`.
 */
object NativeVaultImageResolver {
    const val MIN_EMBED_WIDTH: Int = 16
    const val MAX_EMBED_WIDTH: Int = 4096

    /** Parses an Obsidian width specifier after `|` (`300` or `300x200`), clamped to 16..4096. */
    fun parseEmbedWidth(alias: String?): Int? {
        val raw = alias?.trim().orEmpty()
        if (raw.isEmpty()) return null
        val parts = raw.lowercase(Locale.US).split('x')
        if (parts.size != 1 && parts.size != 2) return null
        if (parts.any { p -> p.isEmpty() || p.any { it !in '0'..'9' } }) return null
        val width = parts[0].toIntOrNull() ?: return null
        return width.takeIf { it in MIN_EMBED_WIDTH..MAX_EMBED_WIDTH }
    }

    fun mimeTypeForVaultPath(path: String): String? = when (NativeNotesPathPolicy.fileExtension(path)) {
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        "svg" -> "image/svg+xml"
        "bmp" -> "image/bmp"
        "avif" -> "image/avif"
        else -> null
    }

    /**
     * Builds `GET [/h/<hostId>]/api/doc-workspaces/:id/files/download?path=<encoded>&inline=1`
     * verified against [OriginGuard] and [NativeNotesPathPolicy].
     */
    fun downloadUrl(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        vaultPath: String,
        inline: Boolean = true,
        originGuard: OriginGuard? = null,
    ): String? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(vaultPath) ?: return null
        val normalized = runCatching { ServerURLNormalizer.normalize(baseUrlString) }.getOrNull() ?: return null
        val guardToUse = originGuard ?: OriginGuard.fromUrlString(normalized) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        val inlineSuffix = if (inline) "&inline=1" else ""
        val url = "$normalized$prefix/api/doc-workspaces/$encVault/files/download?path=$encPath$inlineSuffix"
        return if (guardToUse.isSameOriginNavigation(url)) url else null
    }

    /**
     * Resolves an Obsidian image embed `![[...]]`.
     * Returns `null` when [rawInner] points to a non-image target (e.g. a Markdown note embed)
     * so callers can render nested note transclusions separately.
     */
    fun resolveObsidianImageEmbed(
        rawInner: String,
        entries: List<NativeVaultTreeEntry>,
        sourcePath: String?,
        aliasesByPath: Map<String, List<String>> = emptyMap(),
        vaultId: String,
        hostId: String?,
        baseUrlString: String,
        isTreeTruncated: Boolean = false,
    ): NativeVaultImageResolution? {
        val parsed = NativeWikilinkResolver.parseInner(rawInner)
        val resolved = NativeWikilinkResolver.resolve(
            inner = rawInner,
            entries = entries,
            sourcePath = sourcePath,
            aliasesByPath = aliasesByPath,
        )
        val width = parseEmbedWidth(parsed.alias)

        return when (resolved) {
            is ResolvedNativeWikilink.Resolved -> {
                if (!resolved.isImage) return null
                val filename = NativeNotesPathPolicy.baseName(resolved.path)
                val alt = if (width != null) filename else (parsed.alias ?: filename)
                val mime = mimeTypeForVaultPath(resolved.path)
                    ?: return NativeVaultImageResolution.Unavailable(filename, alt)
                val url = downloadUrl(
                    baseUrlString = baseUrlString,
                    hostId = hostId,
                    vaultId = vaultId,
                    vaultPath = resolved.path,
                    inline = true,
                ) ?: return NativeVaultImageResolution.Unavailable(filename, alt)
                NativeVaultImageResolution.SameOriginVaultImage(
                    url = url,
                    vaultPath = resolved.path,
                    filename = filename,
                    mimeType = mime,
                    altText = alt,
                    preferredWidthDp = width,
                )
            }

            is ResolvedNativeWikilink.Unresolved -> {
                if (!NativeNotesPathPolicy.isImagePath(resolved.target)) return null
                val filename = NativeNotesPathPolicy.baseName(resolved.target)
                val alt = if (width != null) filename else (parsed.alias ?: filename)
                if (isTreeTruncated || entries.isEmpty()) {
                    val safeDirect = resolveRelativeVaultPath(resolved.target, sourcePath)
                    val mime = safeDirect?.let(::mimeTypeForVaultPath)
                    val url = if (safeDirect != null && mime != null) {
                        downloadUrl(
                            baseUrlString = baseUrlString,
                            hostId = hostId,
                            vaultId = vaultId,
                            vaultPath = safeDirect,
                            inline = true,
                        )
                    } else {
                        null
                    }
                    if (safeDirect != null && mime != null && url != null) {
                        return NativeVaultImageResolution.SameOriginVaultImage(
                            url = url,
                            vaultPath = safeDirect,
                            filename = NativeNotesPathPolicy.baseName(safeDirect),
                            mimeType = mime,
                            altText = alt,
                            preferredWidthDp = width,
                        )
                    }
                }
                NativeVaultImageResolution.Unavailable(filename.ifEmpty { rawInner }, alt)
            }
        }
    }

    /**
     * Resolves a standard Markdown image `![alt](href)` inside a vault note.
     * Remote `http(s)` images NEVER auto-fetch and return [NativeVaultImageResolution.RemoteLink].
     */
    fun resolveMarkdownImage(
        alt: String,
        href: String,
        entries: List<NativeVaultTreeEntry>,
        sourcePath: String?,
        aliasesByPath: Map<String, List<String>> = emptyMap(),
        vaultId: String,
        hostId: String?,
        baseUrlString: String,
        isTreeTruncated: Boolean = false,
    ): NativeVaultImageResolution {
        val trimmedHref = href.trim()
        val trimmedAlt = alt.trim()
        if (trimmedHref.isEmpty()) {
            return NativeVaultImageResolution.Unavailable("Image", trimmedAlt)
        }

        // 1. Remote http(s) images NEVER auto-fetch; render as quiet clickable link.
        val lower = trimmedHref.lowercase(Locale.US)
        if (lower.startsWith("http://") || lower.startsWith("https://")) {
            val uri = runCatching { URI(trimmedHref) }.getOrNull()
            val scheme = uri?.scheme?.lowercase(Locale.US)
            if (uri != null && (scheme == "http" || scheme == "https") && !uri.host.isNullOrBlank()) {
                val lastSeg = uri.path?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
                val label = trimmedAlt.ifEmpty { lastSeg ?: trimmedHref }
                return NativeVaultImageResolution.RemoteLink(url = trimmedHref, label = label)
            }
            return NativeVaultImageResolution.Unavailable(NativeNotesPathPolicy.baseName(trimmedHref), trimmedAlt)
        }

        // 2. Reject protocol-relative or other schemes (`file:`, `data:`, `javascript:`, etc.).
        if (trimmedHref.startsWith("//") || hasSchemePrefix(trimmedHref)) {
            return NativeVaultImageResolution.Unavailable(NativeNotesPathPolicy.baseName(trimmedHref), trimmedAlt)
        }

        val cutIdx = trimmedHref.indexOfFirst { it == '#' || it == '?' }
        val rawPathPart = if (cutIdx >= 0) trimmedHref.substring(0, cutIdx) else trimmedHref
        if (rawPathPart.isEmpty()) {
            return NativeVaultImageResolution.Unavailable(NativeNotesPathPolicy.baseName(trimmedHref), trimmedAlt)
        }
        val decodedPath = strictPercentDecode(rawPathPart)
            ?: return NativeVaultImageResolution.Unavailable(NativeNotesPathPolicy.baseName(trimmedHref), trimmedAlt)
        if (containsControlChar(decodedPath)) {
            return NativeVaultImageResolution.Unavailable(NativeNotesPathPolicy.baseName(trimmedHref), trimmedAlt)
        }

        val candidate = resolveRelativeVaultPath(decodedPath, sourcePath)
            ?: return NativeVaultImageResolution.Unavailable(NativeNotesPathPolicy.baseName(decodedPath), trimmedAlt)

        val canonicalPath: String? = if (entries.isNotEmpty()) {
            val resolved = NativeWikilinkResolver.resolve(
                inner = candidate,
                entries = entries,
                sourcePath = sourcePath,
                aliasesByPath = aliasesByPath,
            )
            when {
                resolved is ResolvedNativeWikilink.Resolved && resolved.isImage -> resolved.path
                isTreeTruncated && NativeNotesPathPolicy.isImagePath(candidate) -> candidate
                else -> null
            }
        } else if (NativeNotesPathPolicy.isImagePath(candidate)) {
            candidate
        } else {
            null
        }

        val resolvedPath = canonicalPath
            ?: return NativeVaultImageResolution.Unavailable(NativeNotesPathPolicy.baseName(candidate), trimmedAlt)
        val mime = mimeTypeForVaultPath(resolvedPath)
            ?: return NativeVaultImageResolution.Unavailable(NativeNotesPathPolicy.baseName(resolvedPath), trimmedAlt)
        val url = downloadUrl(
            baseUrlString = baseUrlString,
            hostId = hostId,
            vaultId = vaultId,
            vaultPath = resolvedPath,
            inline = true,
        ) ?: return NativeVaultImageResolution.Unavailable(NativeNotesPathPolicy.baseName(resolvedPath), trimmedAlt)

        val filename = NativeNotesPathPolicy.baseName(resolvedPath)
        return NativeVaultImageResolution.SameOriginVaultImage(
            url = url,
            vaultPath = resolvedPath,
            filename = filename,
            mimeType = mime,
            altText = trimmedAlt.ifEmpty { filename },
            preferredWidthDp = null,
        )
    }

    internal fun resolveRelativeVaultPath(decodedPath: String, sourcePath: String?): String? {
        val normalizedSlashes = decodedPath.replace('\\', '/')
        val isVaultRootRelative = normalizedSlashes.startsWith("/")
        val stack = ArrayList<String>()
        if (!isVaultRootRelative && sourcePath != null) {
            val parent = NativeNotesPathPolicy.parentDir(sourcePath)
            if (parent.isNotEmpty()) {
                stack.addAll(parent.split('/').filter { it.isNotEmpty() })
            }
        }
        for (seg in normalizedSlashes.split('/')) {
            if (seg.isEmpty() || seg == ".") continue
            if (seg == "..") {
                if (stack.isEmpty()) return null
                stack.removeAt(stack.lastIndex)
            } else {
                stack.add(seg)
            }
        }
        if (stack.isEmpty()) return null
        return NativeNotesPathPolicy.normalizeSafeVaultPath(stack.joinToString("/"))
    }

    private fun hasSchemePrefix(raw: String): Boolean {
        if (raw.isEmpty()) return false
        val first = raw[0]
        if (first !in 'A'..'Z' && first !in 'a'..'z') return false
        for (i in 1 until raw.length) {
            val c = raw[i]
            if (c == ':') return true
            val ok = c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' || c == '+' || c == '.' || c == '-'
            if (!ok) return false
        }
        return false
    }

    private fun containsControlChar(raw: String): Boolean =
        raw.any { it.code <= 0x1F || it.code == 0x7F }

    private fun strictPercentDecode(raw: String): String? {
        var i = 0
        while (i < raw.length) {
            if (raw[i] == '%') {
                if (i + 2 >= raw.length) return null
                if (!isHexDigit(raw[i + 1]) || !isHexDigit(raw[i + 2])) return null
                i += 3
            } else {
                i += 1
            }
        }
        return runCatching {
            // Preserve literal `+` while percent-decoding `%XX` escapes.
            URLDecoder.decode(raw.replace("+", "%2B"), "UTF-8")
        }.getOrNull()
    }

    private fun isHexDigit(ch: Char): Boolean =
        ch in '0'..'9' || ch in 'A'..'F' || ch in 'a'..'f'
}

// ---- Nested Markdown Note Embeds (Bounded Depth <= 3 + Cycle Detection, PA-457) ----

object NativeNoteEmbedLimits {
    const val MAX_DEPTH: Int = 3
    const val MAX_EMBEDDED_NOTES_PER_ROOT: Int = 16
    const val MAX_CACHED_EMBEDDED_NOTES: Int = 32
}

data class NativeNoteEmbedTarget(
    val rawInner: String,
    val path: String,
    val title: String,
    val heading: String? = null,
)

enum class NativeNoteEmbedBlockReason {
    MAX_DEPTH_REACHED,
    CYCLE_DETECTED,
}

sealed class NativeNoteEmbedEvaluation {
    data class Allowed(
        val path: String,
        val title: String,
        val heading: String?,
        val childDepth: Int,
        val childVisitedPaths: Set<String>,
    ) : NativeNoteEmbedEvaluation()

    data class Blocked(
        val reason: NativeNoteEmbedBlockReason,
        val path: String,
        val title: String,
        val heading: String?,
    ) : NativeNoteEmbedEvaluation()
}

object NativeNoteEmbedResolver {
    /**
     * Extracts unique resolved Markdown note embed targets (`![[Other Note]]`,
     * `![[Other Note#Heading]]`) from [markdown], skipping frontmatter, fenced code
     * blocks, and inline `` `code` `` spans.
     */
    fun extractEmbeddedNoteTargets(
        markdown: String,
        entries: List<NativeVaultTreeEntry>,
        sourcePath: String?,
        aliasesByPath: Map<String, List<String>> = emptyMap(),
    ): List<NativeNoteEmbedTarget> {
        val normalized = markdown.replace("\r\n", "\n").replace('\r', '\n')
        val bodyStartIdx = NativeNoteMarkdownParser.parseFrontmatter(normalized).second
        val allLines = normalized.split('\n')
        val bodyLines = if (bodyStartIdx in 0..allLines.size) {
            allLines.subList(bodyStartIdx, allLines.size)
        } else {
            emptyList()
        }

        val nonCodeLines = ArrayList<String>(bodyLines.size)
        var activeFenceChar: Char? = null
        var activeFenceLen = 0
        for (line in bodyLines) {
            val trimmed = line.trim()
            val fc = activeFenceChar
            if (fc != null) {
                var run = 0
                while (run < trimmed.length && trimmed[run] == fc) run++
                if (run >= activeFenceLen && trimmed.substring(run).isBlank()) {
                    activeFenceChar = null
                    activeFenceLen = 0
                }
                continue
            }
            if (trimmed.isNotEmpty() && (trimmed[0] == '`' || trimmed[0] == '~')) {
                val c = trimmed[0]
                var run = 0
                while (run < trimmed.length && trimmed[run] == c) run++
                if (run >= 3) {
                    val rest = trimmed.substring(run)
                    if (!(c == '`' && rest.contains('`'))) {
                        activeFenceChar = c
                        activeFenceLen = run
                        continue
                    }
                }
            }
            nonCodeLines.add(line)
        }

        val body = nonCodeLines.joinToString("\n")
        val segments = NativeNoteMarkdownParser.parseInlineSegments(body)
        val seen = HashSet<String>()
        val results = ArrayList<NativeNoteEmbedTarget>()

        for (seg in segments) {
            if (seg !is NativeMarkdownInlineSegment.Wikilink || !seg.isEmbed) continue
            val target = resolveNoteEmbed(
                rawInner = seg.rawInner,
                entries = entries,
                sourcePath = sourcePath,
                aliasesByPath = aliasesByPath,
            ) ?: continue
            val dedupKey = "${target.path.lowercase(Locale.US)}#${target.heading?.lowercase(Locale.US).orEmpty()}"
            if (seen.add(dedupKey)) {
                results.add(target)
            }
        }
        return results
    }

    /**
     * Resolves a single `![[...]]` inner string to a Markdown note embed target,
     * returning `null` for images, unresolved targets, or non-Markdown files.
     */
    fun resolveNoteEmbed(
        rawInner: String,
        entries: List<NativeVaultTreeEntry>,
        sourcePath: String?,
        aliasesByPath: Map<String, List<String>> = emptyMap(),
    ): NativeNoteEmbedTarget? {
        val parsed = NativeWikilinkResolver.parseInner(rawInner)
        val resolved = NativeWikilinkResolver.resolve(
            inner = rawInner,
            entries = entries,
            sourcePath = sourcePath,
            aliasesByPath = aliasesByPath,
        )
        if (resolved !is ResolvedNativeWikilink.Resolved) return null
        if (!resolved.isMarkdown || resolved.isImage || NativeNotesPathPolicy.prefersFullWebEditor(resolved.path)) {
            return null
        }
        val title = parsed.alias?.takeIf { it.isNotBlank() }
            ?: NativeNotesPathPolicy.displayTitle(resolved.path)
        return NativeNoteEmbedTarget(
            rawInner = rawInner,
            path = resolved.path,
            title = title,
            heading = resolved.heading,
        )
    }

    /** Evaluates cycle detection and bounded depth (`< MAX_DEPTH`) before rendering a nested embed. */
    fun evaluate(
        targetPath: String,
        title: String,
        heading: String?,
        depth: Int,
        visitedPaths: Set<String>,
    ): NativeNoteEmbedEvaluation {
        val key = targetPath.lowercase(Locale.US)
        if (key in visitedPaths) {
            return NativeNoteEmbedEvaluation.Blocked(
                reason = NativeNoteEmbedBlockReason.CYCLE_DETECTED,
                path = targetPath,
                title = title,
                heading = heading,
            )
        }
        if (depth >= NativeNoteEmbedLimits.MAX_DEPTH) {
            return NativeNoteEmbedEvaluation.Blocked(
                reason = NativeNoteEmbedBlockReason.MAX_DEPTH_REACHED,
                path = targetPath,
                title = title,
                heading = heading,
            )
        }
        return NativeNoteEmbedEvaluation.Allowed(
            path = targetPath,
            title = title,
            heading = heading,
            childDepth = depth + 1,
            childVisitedPaths = visitedPaths + key,
        )
    }

    /**
     * Extracts a single ATX heading section (`![[Other Note#Heading]]`) from [markdown],
     * mirroring `extractHeadingSection` in `apps/web/src/notes/note-markdown.ts`.
     */
    fun extractHeadingSection(markdown: String, heading: String): String? {
        val targetTrimmed = heading.trim()
        if (targetTrimmed.isEmpty()) return null
        val targetLower = targetTrimmed.lowercase(Locale.US)
        val targetSlug = NativeWikilinkResolver.headingSlug(targetTrimmed)

        val normalized = markdown.replace("\r\n", "\n").replace('\r', '\n')
        val bodyStartIdx = NativeNoteMarkdownParser.parseFrontmatter(normalized).second
        val allLines = normalized.split('\n')
        val lines = if (bodyStartIdx in 0..allLines.size) {
            allLines.subList(bodyStartIdx, allLines.size)
        } else {
            emptyList()
        }

        var startIdx: Int? = null
        var startLevel = 0
        var activeFenceChar: Char? = null
        var activeFenceLen = 0

        for (idx in lines.indices) {
            val trimmed = lines[idx].trim()
            val fc = activeFenceChar
            if (fc != null) {
                var run = 0
                while (run < trimmed.length && trimmed[run] == fc) run++
                if (run >= activeFenceLen && trimmed.substring(run).isBlank()) {
                    activeFenceChar = null
                    activeFenceLen = 0
                }
                continue
            }
            if (trimmed.isNotEmpty() && (trimmed[0] == '`' || trimmed[0] == '~')) {
                val c = trimmed[0]
                var run = 0
                while (run < trimmed.length && trimmed[run] == c) run++
                if (run >= 3) {
                    val rest = trimmed.substring(run)
                    if (!(c == '`' && rest.contains('`'))) {
                        activeFenceChar = c
                        activeFenceLen = run
                        continue
                    }
                }
            }

            val parsed = parseAtxHeading(trimmed) ?: continue
            if (startIdx == null) {
                val stripped = NativeNoteOutlineExtractor.stripHeadingMarkdown(parsed.second)
                if (parsed.second.lowercase(Locale.US) == targetLower ||
                    stripped.lowercase(Locale.US) == targetLower ||
                    NativeWikilinkResolver.headingSlug(parsed.second) == targetSlug ||
                    NativeWikilinkResolver.headingSlug(stripped) == targetSlug
                ) {
                    startIdx = idx
                    startLevel = parsed.first
                }
            } else if (parsed.first <= startLevel) {
                return lines.subList(startIdx, idx).joinToString("\n")
            }
        }

        val foundStart = startIdx ?: return null
        return lines.subList(foundStart, lines.size).joinToString("\n")
    }

    private fun parseAtxHeading(trimmed: String): Pair<Int, String>? {
        var hashes = 0
        while (hashes < trimmed.length && trimmed[hashes] == '#') hashes++
        if (hashes !in 1..6) return null
        if (hashes >= trimmed.length) return null
        val after = trimmed[hashes]
        if (after != ' ' && after != '\t') return null
        val cleaned = NativeNoteOutlineExtractor.cleanAtxHeadingTail(trimmed.substring(hashes))
        return if (cleaned.isNotEmpty()) hashes to cleaned else null
    }
}

// ---- Rich Note Document Parser (Exact Line Ranges + Mermaid + KaTeX + Unique Heading IDs) ----

data class NativeRichNoteBlock(
    val id: Int,
    val segment: NativeRichBlockSegment,
    val lineRange: IntRange,
    val headingId: String? = null,
)

data class ParsedNativeRichNoteDocument(
    val frontmatter: NativeNoteFrontmatter,
    val blocks: List<NativeRichNoteBlock>,
) {
    /** Returns the index in [blocks] covering 1-based [line] (or the nearest preceding block). */
    fun blockIndexForLine(line: Int): Int? {
        if (line < 1 || blocks.isEmpty()) return null
        val exact = blocks.indexOfFirst { line in it.lineRange }
        if (exact >= 0) return exact
        var nearestBefore: Int? = null
        for ((idx, block) in blocks.withIndex()) {
            if (block.lineRange.first <= line) {
                nearestBefore = idx
            } else {
                break
            }
        }
        return nearestBefore ?: 0
    }

    fun blockIndexForHeadingId(headingId: String): Int? =
        blocks.indexOfFirst { it.headingId == headingId }.takeIf { it >= 0 }

    fun blockIndexForAnchorSlug(anchorSlug: String): Int? =
        blocks.indexOfFirst { block ->
            val seg = block.segment
            seg is NativeRichBlockSegment.Markdown &&
                seg.block is NativeNoteMarkdownBlock.Heading &&
                seg.block.anchorSlug == anchorSlug
        }.takeIf { it >= 0 }
}

/**
 * Parses a Markdown note into rich blocks (standard blocks + Mermaid diagrams + display math)
 * while strictly preserving exact 1-based line numbers for checklist toggling, backlink jumps,
 * Outline/TOC navigation, and in-note Find.
 */
object NativeNoteRichDocumentParser {
    private data class FenceOpen(val char: Char, val count: Int, val language: String?)

    fun parse(
        raw: String,
        parseFrontmatter: Boolean = true,
        parseObsidianInline: Boolean = true,
    ): ParsedNativeRichNoteDocument {
        if (raw.isEmpty()) {
            return ParsedNativeRichNoteDocument(NativeNoteFrontmatter(), emptyList())
        }

        val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
        val allLines = normalized.split('\n')
        val (frontmatter, startIdx) = if (parseFrontmatter) {
            NativeNoteMarkdownParser.parseFrontmatter(normalized)
        } else {
            NativeNoteFrontmatter() to 0
        }

        val rawSegments = ArrayList<Pair<NativeRichBlockSegment, IntRange>>()

        if (!NativeChatMermaidDetector.hasRichContentHints(normalized)) {
            val parsed = NativeNoteMarkdownParser.parse(
                raw = normalized,
                parseFrontmatter = parseFrontmatter,
                parseObsidianInline = parseObsidianInline,
            )
            parsed.blocks.forEachIndexed { idx, block ->
                val range = parsed.blockLineRanges.getOrElse(idx) { 1..1 }
                rawSegments.add(NativeRichBlockSegment.Markdown(block) to range)
            }
        } else {
            val markdownBuffer = ArrayList<String>()
            var bufferStartLine = startIdx + 1

            fun flushBuffer() {
                if (markdownBuffer.isEmpty()) return
                val chunk = markdownBuffer.joinToString("\n")
                val startLine = bufferStartLine
                markdownBuffer.clear()
                val parsed = NativeNoteMarkdownParser.parse(
                    raw = chunk,
                    parseFrontmatter = false,
                    parseObsidianInline = parseObsidianInline,
                    startingLineNumber = startLine,
                )
                parsed.blocks.forEachIndexed { bIdx, block ->
                    val range = parsed.blockLineRanges.getOrElse(bIdx) { startLine..startLine }
                    rawSegments.add(NativeRichBlockSegment.Markdown(block) to range)
                }
            }

            var idx = startIdx
            while (idx < allLines.size) {
                val rawLine = allLines[idx]
                val trimmed = rawLine.trim()
                val lineNum = idx + 1

                val fence = parseFenceOpen(trimmed)
                if (fence != null) {
                    val bodyLines = ArrayList<String>()
                    var scanIdx = idx + 1
                    var isClosed = false
                    while (scanIdx < allLines.size) {
                        val candidate = allLines[scanIdx]
                        if (isFenceClose(candidate.trim(), fence.char, fence.count)) {
                            isClosed = true
                            scanIdx += 1
                            break
                        }
                        bodyLines.add(candidate)
                        scanIdx += 1
                    }
                    if (NativeChatMermaidDetector.isMermaidLanguage(fence.language)) {
                        flushBuffer()
                        val endLine = maxOf(lineNum, scanIdx)
                        rawSegments.add(
                            NativeRichBlockSegment.MermaidDiagram(
                                source = bodyLines.joinToString("\n"),
                                isComplete = isClosed,
                            ) to (lineNum..endLine),
                        )
                    } else {
                        if (markdownBuffer.isEmpty()) bufferStartLine = lineNum
                        for (lIdx in idx until scanIdx) {
                            markdownBuffer.add(allLines[lIdx])
                        }
                    }
                    idx = scanIdx
                    continue
                }

                val blockMath = NativeChatMathParser.matchBlockMath(allLines, idx)
                if (blockMath != null) {
                    flushBuffer()
                    val endLine = maxOf(lineNum, blockMath.nextIndex)
                    rawSegments.add(
                        NativeRichBlockSegment.MathBlock(tex = blockMath.tex) to (lineNum..endLine),
                    )
                    idx = blockMath.nextIndex
                    continue
                }

                if (markdownBuffer.isEmpty()) bufferStartLine = lineNum
                markdownBuffer.add(rawLine)
                idx += 1
            }
            flushBuffer()
        }

        val slugCounts = HashMap<String, Int>()
        val finalBlocks = ArrayList<NativeRichNoteBlock>(rawSegments.size)
        rawSegments.forEachIndexed { idx, (segment, range) ->
            var headingId: String? = null
            if (segment is NativeRichBlockSegment.Markdown && segment.block is NativeNoteMarkdownBlock.Heading) {
                val text = segment.block.text
                val cleaned = NativeNoteOutlineExtractor.cleanAtxHeadingTail(text)
                val slug = NativeWikilinkResolver.headingSlug(cleaned.ifEmpty { text })
                val count = slugCounts[slug] ?: 0
                slugCounts[slug] = count + 1
                headingId = if (count == 0) slug else "$slug-$count"
            }
            finalBlocks.add(
                NativeRichNoteBlock(
                    id = idx,
                    segment = segment,
                    lineRange = range,
                    headingId = headingId,
                ),
            )
        }
        return ParsedNativeRichNoteDocument(frontmatter = frontmatter, blocks = finalBlocks)
    }

    private fun parseFenceOpen(trimmed: String): FenceOpen? {
        if (trimmed.length < 3) return null
        val first = trimmed[0]
        if (first != '`' && first != '~') return null
        var count = 0
        while (count < trimmed.length && trimmed[count] == first) count++
        if (count < 3) return null
        val rest = trimmed.substring(count).trim()
        if (first == '`' && rest.contains('`')) return null
        val lang = rest.split(' ', '\t').firstOrNull()?.takeIf { it.isNotEmpty() }
        return FenceOpen(first, count, lang)
    }

    private fun isFenceClose(trimmed: String, char: Char, minCount: Int): Boolean {
        if (trimmed.length < minCount) return false
        return trimmed.all { it == char }
    }
}

// ---- Outline / Table of Contents Extractor (PA-457) ----

data class NativeNoteOutlineHeading(
    val id: String,
    val level: Int,
    val text: String,
    val rawText: String,
    val slug: String,
    val slugIndex: Int,
    val lineNumber: Int,
    val charOffset: Int,
    val hasChildren: Boolean = false,
    val parentIndex: Int? = null,
    val blockIndex: Int? = null,
)

/**
 * Pure-JVM port of `apps/web/src/notes/outline.ts` extracting ATX (`#`..`######`) and
 * Setext (`===`/`---`) headings while skipping YAML frontmatter and fenced code blocks.
 */
object NativeNoteOutlineExtractor {
    private data class SourceLine(val number: Int, val charOffset: Int, val text: String)
    private data class RawHeading(val level: Int, val rawText: String, val lineNumber: Int, val charOffset: Int)

    private val IMG_RE = Regex("!\\[([^\\]]*)\\]\\([^)]*\\)")
    private val LINK_RE = Regex("\\[([^\\]]+)\\]\\([^)]*\\)")
    private val WIKI_RE = Regex("!?\\[\\[([^\\[\\]]+)\\]\\]")
    private val CODE_RE = Regex("`+([^`]+)`+")
    private val STRIKE_RE = Regex("~~([^~]+)~~")
    private val EMPH_RE = Regex("\\*{1,3}([^*]+)\\*{1,3}")
    private val HTML_RE = Regex("</?[a-zA-Z][^>]*>")
    private val MULTI_WS_RE = Regex("\\s+")

    fun extract(
        markdown: String,
        richDocument: ParsedNativeRichNoteDocument? = null,
    ): List<NativeNoteOutlineHeading> {
        if (markdown.isEmpty()) return emptyList()
        val lines = splitLinesWithOffsets(markdown)
        if (lines.isEmpty()) return emptyList()

        val fmEndIdx = findFrontmatterEndIndex(lines)
        val startIdx = if (fmEndIdx >= 0) fmEndIdx + 1 else 0

        var activeFenceChar: Char? = null
        var activeFenceLen = 0
        val paragraphLines = ArrayList<SourceLine>()
        val rawHeadings = ArrayList<RawHeading>()

        for (i in startIdx until lines.size) {
            val line = lines[i]
            val text = line.text
            val trimmed = text.trim()

            val fc = activeFenceChar
            if (fc != null) {
                var lead = 0
                while (lead < text.length && text[lead] == ' ') lead++
                if (lead <= 3) {
                    var closeCount = 0
                    while (lead + closeCount < text.length && text[lead + closeCount] == fc) closeCount++
                    if (closeCount >= activeFenceLen && text.substring(lead + closeCount).isBlank()) {
                        activeFenceChar = null
                        activeFenceLen = 0
                    }
                }
                continue
            }

            if (trimmed.isEmpty()) {
                paragraphLines.clear()
                continue
            }

            if (paragraphLines.isNotEmpty()) {
                val setextLevel = parseSetextUnderline(text)
                if (setextLevel != null) {
                    val firstLine = paragraphLines[0]
                    val combined = paragraphLines.joinToString(" ") { it.text.trim() }.trim()
                    if (combined.isNotEmpty()) {
                        rawHeadings.add(RawHeading(setextLevel, combined, firstLine.number, firstLine.charOffset))
                    }
                    paragraphLines.clear()
                    continue
                }
            }

            val fence = parseFenceOpenLine(text)
            if (fence != null) {
                activeFenceChar = fence.first
                activeFenceLen = fence.second
                paragraphLines.clear()
                continue
            }

            val atx = parseAtxHeadingLine(text)
            if (atx != null) {
                rawHeadings.add(RawHeading(atx.first, atx.second, line.number, line.charOffset))
                paragraphLines.clear()
                continue
            }

            if (text.startsWith("    ") ||
                text.startsWith("\t") ||
                isThematicBreak(trimmed) ||
                trimmed.startsWith(">") ||
                isListItemLine(trimmed)
            ) {
                paragraphLines.clear()
                continue
            }

            paragraphLines.add(line)
        }

        val slugCounts = HashMap<String, Int>()
        val parentIndices = arrayOfNulls<Int>(rawHeadings.size)
        val hasChildrenFlags = BooleanArray(rawHeadings.size)
        val stack = ArrayList<Pair<Int, Int>>()

        for (i in rawHeadings.indices) {
            val level = rawHeadings[i].level
            while (stack.isNotEmpty() && stack.last().second >= level) {
                stack.removeAt(stack.lastIndex)
            }
            if (stack.isNotEmpty()) {
                val parentIdx = stack.last().first
                parentIndices[i] = parentIdx
                hasChildrenFlags[parentIdx] = true
            }
            stack.add(i to level)
        }

        return rawHeadings.mapIndexed { idx, item ->
            val slug = NativeWikilinkResolver.headingSlug(item.rawText)
            val slugIdx = slugCounts[slug] ?: 0
            slugCounts[slug] = slugIdx + 1
            val id = if (slugIdx == 0) slug else "$slug-$slugIdx"
            val blockIdx = richDocument?.blockIndexForHeadingId(id)
                ?: richDocument?.blockIndexForLine(item.lineNumber)
            NativeNoteOutlineHeading(
                id = id,
                level = item.level,
                text = stripHeadingMarkdown(item.rawText),
                rawText = item.rawText,
                slug = slug,
                slugIndex = slugIdx,
                lineNumber = item.lineNumber,
                charOffset = item.charOffset,
                hasChildren = hasChildrenFlags[idx],
                parentIndex = parentIndices[idx],
                blockIndex = blockIdx,
            )
        }
    }

    fun isHeadingVisible(
        headings: List<NativeNoteOutlineHeading>,
        index: Int,
        collapsedIds: Set<String>,
    ): Boolean {
        if (index !in headings.indices) return false
        var cursor = headings[index].parentIndex
        while (cursor != null && cursor in headings.indices) {
            val parent = headings[cursor]
            if (parent.id in collapsedIds) return false
            cursor = parent.parentIndex
        }
        return true
    }

    fun collapseToLevel(
        headings: List<NativeNoteOutlineHeading>,
        maxLevel: Int,
    ): Set<String> = headings.filter { it.hasChildren && it.level >= maxLevel }.mapTo(HashSet()) { it.id }

    fun cleanAtxHeadingTail(rawTail: String): String {
        val trimmed = rawTail.trim()
        if (trimmed.isEmpty() || trimmed.all { it == '#' }) return ""
        var end = trimmed.length
        while (end > 0 && trimmed[end - 1] == '#') end--
        if (end < trimmed.length && end > 0 && (trimmed[end - 1] == ' ' || trimmed[end - 1] == '\t')) {
            return trimmed.substring(0, end).trim()
        }
        return trimmed
    }

    fun stripHeadingMarkdown(raw: String): String {
        var out = raw.trim()
        out = IMG_RE.replace(out, "$1")
        out = LINK_RE.replace(out, "$1")
        out = WIKI_RE.replace(out) { m ->
            val inner = m.groupValues[1]
            val parsed = NativeWikilinkResolver.parseInner(inner)
            parsed.alias ?: parsed.targetPath.ifEmpty { inner }
        }
        out = CODE_RE.replace(out, "$1")
        out = STRIKE_RE.replace(out, "$1")
        out = EMPH_RE.replace(out, "$1")
        out = HTML_RE.replace(out, "")
        out = MULTI_WS_RE.replace(out, " ").trim()
        return out.ifEmpty { raw.trim() }
    }

    private fun splitLinesWithOffsets(source: String): List<SourceLine> {
        val lines = ArrayList<SourceLine>()
        var lineStart = 0
        var lineNumber = 1
        for (i in source.indices) {
            if (source[i] == '\n') {
                val end = if (i > lineStart && source[i - 1] == '\r') i - 1 else i
                lines.add(SourceLine(lineNumber++, lineStart, source.substring(lineStart, end)))
                lineStart = i + 1
            }
        }
        if (lineStart <= source.length) {
            val end = if (source.length > lineStart && source[source.length - 1] == '\r') {
                source.length - 1
            } else {
                source.length
            }
            lines.add(SourceLine(lineNumber, lineStart, source.substring(lineStart, end)))
        }
        return lines
    }

    private fun findFrontmatterEndIndex(lines: List<SourceLine>): Int {
        if (lines.size < 2) return -1
        val first = lines[0].text.removePrefix("\uFEFF")
        if (first.trim() != "---") return -1
        for (i in 1 until lines.size) {
            val t = lines[i].text.trim()
            if (t == "---" || t == "...") return i
        }
        return -1
    }

    private fun parseAtxHeadingLine(line: String): Pair<Int, String>? {
        var lead = 0
        while (lead < line.length && line[lead] == ' ') lead++
        if (lead > 3) return null
        var hashes = 0
        while (lead + hashes < line.length && line[lead + hashes] == '#') hashes++
        if (hashes !in 1..6) return null
        val afterIdx = lead + hashes
        if (afterIdx < line.length && line[afterIdx] != ' ' && line[afterIdx] != '\t') return null
        val cleaned = cleanAtxHeadingTail(line.substring(afterIdx))
        return if (cleaned.isNotEmpty()) hashes to cleaned else null
    }

    private fun parseSetextUnderline(line: String): Int? {
        var lead = 0
        while (lead < line.length && line[lead] == ' ') lead++
        if (lead > 3) return null
        val trimmed = line.substring(lead).trim()
        if (trimmed.isEmpty()) return null
        val first = trimmed[0]
        if (first != '=' && first != '-') return null
        if (!trimmed.all { it == first }) return null
        return if (first == '=') 1 else 2
    }

    private fun parseFenceOpenLine(line: String): Pair<Char, Int>? {
        var lead = 0
        while (lead < line.length && line[lead] == ' ') lead++
        if (lead > 3 || lead >= line.length) return null
        val first = line[lead]
        if (first != '`' && first != '~') return null
        var len = 0
        while (lead + len < line.length && line[lead + len] == first) len++
        if (len < 3) return null
        val info = line.substring(lead + len)
        if (first == '`' && info.contains('`')) return null
        return first to len
    }

    private fun isThematicBreak(trimmed: String): Boolean {
        val compact = trimmed.filterNot { it.isWhitespace() }
        if (compact.length < 3) return false
        val first = compact[0]
        if (first != '-' && first != '*' && first != '_') return false
        return compact.all { it == first }
    }

    private fun isListItemLine(trimmed: String): Boolean {
        if (trimmed.startsWith("- ") || trimmed.startsWith("* ") || trimmed.startsWith("+ ") ||
            trimmed.startsWith("-\t") || trimmed.startsWith("*\t") || trimmed.startsWith("+\t")
        ) {
            return true
        }
        var digits = 0
        while (digits < trimmed.length && trimmed[digits].isDigit()) digits++
        if (digits !in 1..9 || digits >= trimmed.length) return false
        val delim = trimmed[digits]
        if (delim != '.' && delim != ')') return false
        val after = digits + 1
        return after < trimmed.length && (trimmed[after] == ' ' || trimmed[after] == '\t')
    }
}

// ---- In-Note Find Engine (Read Mode & Edit Mode, PA-457) ----

data class NativeNoteFindMatch(
    val index: Int,
    val start: Int,
    val end: Int,
    val lineNumber: Int,
) {
    val length: Int get() = end - start
}

data class NativeNoteReadFindMatch(
    val index: Int,
    val blockIndex: Int,
    val lineNumber: Int,
    val startInBlock: Int,
    val length: Int,
)

object NativeNoteFindEngine {
    const val MAX_MATCHES: Int = 2000

    /**
     * Finds all non-overlapping case-insensitive occurrences of [query] in [text].
     * Empty or whitespace-only queries always return an empty list.
     */
    fun findMatches(
        text: String,
        query: String,
        maxMatches: Int = MAX_MATCHES,
    ): List<NativeNoteFindMatch> {
        if (text.isEmpty() || query.trim().isEmpty() || maxMatches <= 0) return emptyList()
        val needle = query.lowercase(Locale.US)
        val haystack = text.lowercase(Locale.US)
        val needleLen = needle.length
        if (needleLen == 0) return emptyList()

        val matches = ArrayList<NativeNoteFindMatch>()
        var cursor = 0
        var currentLine = 1
        var countedUpTo = 0

        while (cursor <= haystack.length - needleLen && matches.size < maxMatches) {
            val found = haystack.indexOf(needle, startIndex = cursor)
            if (found < 0) break
            val from = found.coerceAtMost(text.length)
            val to = (found + needleLen).coerceAtMost(text.length)
            if (to > from) {
                while (countedUpTo < from) {
                    if (text[countedUpTo] == '\n') currentLine += 1
                    countedUpTo += 1
                }
                matches.add(
                    NativeNoteFindMatch(
                        index = matches.size,
                        start = from,
                        end = to,
                        lineNumber = currentLine,
                    ),
                )
            }
            cursor = found + needleLen
        }
        return matches
    }

    /**
     * Finds all non-overlapping case-insensitive matches across the rendered blocks of
     * [document] for Read-mode highlighting and smooth scroll-to-match.
     */
    fun findReadModeMatches(
        document: ParsedNativeRichNoteDocument,
        query: String,
        maxMatches: Int = MAX_MATCHES,
    ): List<NativeNoteReadFindMatch> {
        if (query.trim().isEmpty() || maxMatches <= 0) return emptyList()
        val needle = query.lowercase(Locale.US)
        val needleLen = needle.length
        if (needleLen == 0) return emptyList()

        val results = ArrayList<NativeNoteReadFindMatch>()
        for ((blockIdx, block) in document.blocks.withIndex()) {
            if (results.size >= maxMatches) break
            val text = searchableText(block.segment)
            if (text.isEmpty()) continue
            val haystack = text.lowercase(Locale.US)
            var cursor = 0
            while (cursor <= haystack.length - needleLen && results.size < maxMatches) {
                val found = haystack.indexOf(needle, startIndex = cursor)
                if (found < 0) break
                results.add(
                    NativeNoteReadFindMatch(
                        index = results.size,
                        blockIndex = blockIdx,
                        lineNumber = block.lineRange.first,
                        startInBlock = found,
                        length = needleLen,
                    ),
                )
                cursor = found + needleLen
            }
        }
        return results
    }

    /** Steps [current] forward (`delta = +1`) or backward (`delta = -1`) with wrap-around. */
    fun stepIndex(current: Int, matchCount: Int, delta: Int): Int {
        if (matchCount <= 0) return -1
        if (current < 0 || current >= matchCount) {
            return if (delta >= 0) 0 else matchCount - 1
        }
        return ((current + delta) % matchCount + matchCount) % matchCount
    }

    fun formatCounter(activeIndex: Int, totalCount: Int, query: String): String {
        if (query.trim().isEmpty()) return ""
        if (totalCount <= 0) return "0 / 0"
        val clamped = activeIndex.coerceIn(0, totalCount - 1)
        return "${clamped + 1} / $totalCount"
    }

    fun searchableText(segment: NativeRichBlockSegment): String = when (segment) {
        is NativeRichBlockSegment.MermaidDiagram -> segment.source
        is NativeRichBlockSegment.MathBlock -> segment.tex
        is NativeRichBlockSegment.Markdown -> when (val b = segment.block) {
            is NativeNoteMarkdownBlock.Heading -> b.text
            is NativeNoteMarkdownBlock.Paragraph -> inlinePlainText(b.segments)
            is NativeNoteMarkdownBlock.Blockquote -> inlinePlainText(b.segments)
            is NativeNoteMarkdownBlock.BulletItem -> inlinePlainText(b.segments)
            is NativeNoteMarkdownBlock.ChecklistItem -> inlinePlainText(b.segments)
            is NativeNoteMarkdownBlock.NumberedItem -> inlinePlainText(b.segments)
            is NativeNoteMarkdownBlock.CodeBlock -> b.code
            is NativeNoteMarkdownBlock.Table -> buildList {
                b.headers.forEach { add(inlinePlainText(it)) }
                b.rows.forEach { row -> row.forEach { add(inlinePlainText(it)) } }
            }.joinToString(" ")
            is NativeNoteMarkdownBlock.Callout -> (listOf(b.title) + b.bodyLines).joinToString("\n")
            NativeNoteMarkdownBlock.Divider -> ""
        }
    }

    private fun inlinePlainText(segments: List<NativeMarkdownInlineSegment>): String =
        segments.joinToString("") { seg ->
            when (seg) {
                is NativeMarkdownInlineSegment.Text -> seg.value
                is NativeMarkdownInlineSegment.Wikilink -> seg.displayText
                is NativeMarkdownInlineSegment.Tag -> "#${seg.value}"
            }
        }
}

// ---- Back / Forward Navigation History & Clickable Folder/Note Breadcrumbs (PA-457) ----

data class NativeNoteNavStep(
    val history: NativeNoteNavHistory,
    val path: String,
)

/**
 * Browser-style per-vault Back / Forward navigation history stack (mirroring
 * `apps/web/src/notes/note-nav-history.ts` and Swift `NativeNoteNavHistory`), strictly memory-only.
 */
data class NativeNoteNavHistory(
    val entries: List<String>,
    val currentIndex: Int,
) {
    val isEmpty: Boolean get() = entries.isEmpty()
    val canGoBack: Boolean get() = currentIndex > 0
    val canGoForward: Boolean get() = currentIndex >= 0 && currentIndex < entries.lastIndex

    val currentPath: String?
        get() = entries.getOrNull(currentIndex)

    val peekBackPath: String?
        get() = if (canGoBack) entries[currentIndex - 1] else null

    val peekForwardPath: String?
        get() = if (canGoForward) entries[currentIndex + 1] else null

    val backEntries: List<String>
        get() = if (currentIndex > 0) entries.subList(0, currentIndex).toList() else emptyList()

    val forwardEntries: List<String>
        get() = if (canGoForward) entries.subList(currentIndex + 1, entries.size).toList() else emptyList()

    fun pushing(targetPath: String, maxEntries: Int = DEFAULT_MAX_ENTRIES): NativeNoteNavHistory {
        if (targetPath.isEmpty()) return this
        if (currentPath == targetPath) return this
        val limit = maxOf(1, maxEntries)
        val base = if (currentIndex >= 0) entries.subList(0, currentIndex + 1) else emptyList()
        val combined = base + targetPath
        val capped = if (combined.size > limit) combined.drop(combined.size - limit) else combined
        return NativeNoteNavHistory(entries = capped, currentIndex = capped.lastIndex)
    }

    fun stepping(delta: Int): NativeNoteNavStep? = jumpingTo(currentIndex + delta)

    fun jumpingTo(targetIndex: Int): NativeNoteNavStep? {
        if (targetIndex !in entries.indices || targetIndex == currentIndex) return null
        val path = entries[targetIndex]
        return NativeNoteNavStep(
            history = NativeNoteNavHistory(entries = entries, currentIndex = targetIndex),
            path = path,
        )
    }

    fun remappingRenamed(fromPath: String, toPath: String): NativeNoteNavHistory {
        if (fromPath.isEmpty() || toPath.isEmpty() || fromPath == toPath || entries.isEmpty()) return this
        var changed = false
        val mapped = entries.mapNotNull { entry ->
            val next = NativeNotesTreePathHelper.remapPathOnRename(entry, fromPath, toPath)
            if (next != entry) changed = true
            next
        }
        if (!changed) return this
        return dedupeAdjacent(mapped, currentIndex)
    }

    fun removingDeleted(deletedPath: String): NativeNoteNavHistory {
        if (deletedPath.isEmpty() || entries.isEmpty()) return this
        val kept = ArrayList<String>(entries.size)
        var nextIndex = -1
        var removedAny = false
        entries.forEachIndexed { i, entry ->
            if (NativeNotesTreePathHelper.isPathEqualOrDescendant(entry, deletedPath)) {
                removedAny = true
            } else {
                if (kept.lastOrNull() != entry) kept.add(entry)
                if (i <= currentIndex) nextIndex = kept.lastIndex
            }
        }
        if (!removedAny) return this
        if (kept.isEmpty()) return EMPTY
        return NativeNoteNavHistory(entries = kept, currentIndex = maxOf(0, nextIndex))
    }

    companion object {
        const val DEFAULT_MAX_ENTRIES: Int = 100
        val EMPTY: NativeNoteNavHistory = NativeNoteNavHistory(emptyList(), -1)

        fun single(path: String): NativeNoteNavHistory =
            if (path.isEmpty()) EMPTY else NativeNoteNavHistory(listOf(path), 0)

        private fun dedupeAdjacent(entries: List<String>, activeIndex: Int): NativeNoteNavHistory {
            if (entries.isEmpty()) return EMPTY
            val deduped = ArrayList<String>(entries.size)
            var nextIndex = -1
            entries.forEachIndexed { i, entry ->
                if (deduped.lastOrNull() != entry) deduped.add(entry)
                if (i <= activeIndex) nextIndex = deduped.lastIndex
            }
            return NativeNoteNavHistory(entries = deduped, currentIndex = maxOf(0, nextIndex))
        }
    }
}

enum class NativeNotePathBreadcrumbKind {
    VAULT,
    FOLDER,
    NOTE,
}

data class NativeNotePathBreadcrumb(
    val id: String,
    val kind: NativeNotePathBreadcrumbKind,
    val label: String,
    val folderPath: String,
    val notePath: String? = null,
    val isCurrent: Boolean = false,
)

object NativeNotePathBreadcrumbBuilder {
    fun build(vaultName: String?, notePath: String): List<NativeNotePathBreadcrumb> {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) ?: return emptyList()
        val items = ArrayList<NativeNotePathBreadcrumb>()
        val cleanVault = vaultName?.trim().orEmpty()
        if (cleanVault.isNotEmpty()) {
            items.add(
                NativeNotePathBreadcrumb(
                    id = "vault",
                    kind = NativeNotePathBreadcrumbKind.VAULT,
                    label = cleanVault,
                    folderPath = "",
                    notePath = null,
                    isCurrent = false,
                ),
            )
        }
        val segments = cleanPath.split('/').filter { it.isNotEmpty() }
        var runningFolder = ""
        segments.forEachIndexed { idx, seg ->
            val isLast = idx == segments.lastIndex
            if (isLast) {
                items.add(
                    NativeNotePathBreadcrumb(
                        id = "note:$cleanPath",
                        kind = NativeNotePathBreadcrumbKind.NOTE,
                        label = NativeNotesPathPolicy.displayTitle(cleanPath),
                        folderPath = runningFolder,
                        notePath = cleanPath,
                        isCurrent = true,
                    ),
                )
            } else {
                runningFolder = if (runningFolder.isEmpty()) seg else "$runningFolder/$seg"
                items.add(
                    NativeNotePathBreadcrumb(
                        id = "folder:$runningFolder",
                        kind = NativeNotePathBreadcrumbKind.FOLDER,
                        label = seg,
                        folderPath = runningFolder,
                        notePath = null,
                        isCurrent = false,
                    ),
                )
            }
        }
        return items
    }
}
