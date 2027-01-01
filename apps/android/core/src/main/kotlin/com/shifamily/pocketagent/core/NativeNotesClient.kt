package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.TimeZone
import java.util.UUID

// ---- Native Notes Error & Path Safety Policy (PA-409, mirrors iOS PA-396) ----

sealed class NativeNotesError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : NativeNotesError("Unlock PocketAgent to browse or read notes.")
    data object NotConfigured : NativeNotesError("No PocketAgent server is configured.")
    data object Unauthorized : NativeNotesError("Sign in required to load notes.")
    data class ForbiddenPath(val path: String) :
        NativeNotesError("Refused access to protected path \"$path\".")

    data object CrossOriginRedirectRefused :
        NativeNotesError("Refused an unexpected cross-origin redirect from the server.")

    data class VersionConflict(
        val currentVersion: String?,
        val actorLabel: String?,
        val detail: String,
    ) : NativeNotesError(
        when {
            detail.isNotBlank() -> detail
            !actorLabel.isNullOrBlank() -> "This note was modified by $actorLabel."
            else -> "This note changed on the server."
        },
    )

    data class Offline(val detail: String = "") :
        NativeNotesError(detail.ifBlank { "Server is offline." })

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeNotesError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class DecodingError(val detail: String = "") :
        NativeNotesError(detail.ifBlank { "Unexpected server response format." })
}

/**
 * Strictly enforces the PocketAgent Notes `.obsidian/` no-write and hidden-system-directory
 * containment invariants on the native Android client (`PA-409`).
 */
object NativeNotesPathPolicy {
    private val FORBIDDEN_PATH_SEGMENTS: Set<String> = setOf(
        ".obsidian",
        ".git",
        ".worktrees",
        ".annotations",
        ".pocketagent-notes",
    )

    private val MARKDOWN_EXTENSIONS: Set<String> = setOf("md", "markdown")
    private val IMAGE_EXTENSIONS: Set<String> = setOf(
        "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif",
    )

    /**
     * Normalizes a vault-relative POSIX path and returns `null` for empty, absolute,
     * traversal (`..`), control-character, unpaired-surrogate, or protected system paths
     * (`.obsidian/`, `.git/`, `.worktrees/`, `.annotations/`, `.pocketagent-notes/`).
     */
    fun normalizeSafeVaultPath(raw: String): String? {
        if (AppSearchRequestValidator.hasUnpairedSurrogate(raw)) return null
        val outerTrimmed = raw.trim()
        if (outerTrimmed.isEmpty() || outerTrimmed.startsWith("/") || outerTrimmed.startsWith("\\")) {
            return null
        }
        val trimmed = outerTrimmed.replace('\\', '/').trim('/')
        if (trimmed.isEmpty() ||
            AppSearchRequestValidator.utf8ByteLength(trimmed) > 1024 ||
            trimmed.any { it == '\n' || it == '\r' || Character.isISOControl(it) }
        ) {
            return null
        }
        val segments = trimmed.split('/')
        if (segments.isEmpty()) return null
        for (seg in segments) {
            if (seg.isEmpty() || seg == "." || seg == "..") return null
            if (seg.lowercase() in FORBIDDEN_PATH_SEGMENTS) return null
        }
        return segments.joinToString("/")
    }

    fun isForbiddenSystemPath(raw: String): Boolean = normalizeSafeVaultPath(raw) == null

    fun fileExtension(path: String): String {
        val base = baseName(path)
        val dot = base.lastIndexOf('.')
        if (dot <= 0 || dot == base.lastIndex) return ""
        return base.substring(dot + 1).lowercase()
    }

    fun isMarkdownPath(path: String): Boolean = fileExtension(path) in MARKDOWN_EXTENSIONS

    fun isImagePath(path: String): Boolean = fileExtension(path) in IMAGE_EXTENSIONS

    /** Files that require the pre-warmed WebView full editor / canvas / ink experience. */
    fun prefersFullWebEditor(path: String): Boolean {
        val lower = path.lowercase()
        if (lower.endsWith(".excalidraw.md") || lower.endsWith(".excalidraw")) return true
        if (lower.endsWith(".ink") || lower.endsWith(".canvas") || lower.endsWith(".pdf")) return true
        return !isMarkdownPath(path)
    }

    fun stripMarkdownExtension(path: String): String {
        val lower = path.lowercase()
        return when {
            lower.endsWith(".markdown") -> path.dropLast(9)
            lower.endsWith(".md") -> path.dropLast(3)
            else -> path
        }
    }

    fun baseName(path: String): String {
        val slash = path.lastIndexOf('/')
        return if (slash < 0) path else path.substring(slash + 1)
    }

    fun parentDir(path: String): String {
        val slash = path.lastIndexOf('/')
        return if (slash < 0) "" else path.substring(0, slash)
    }

    fun displayTitle(path: String): String {
        val base = baseName(path)
        return if (isMarkdownPath(base)) stripMarkdownExtension(base) else base
    }
}

/** Surrogate-safe UTF-8 trimming and sanitization shared with `NativeStudyDeckStore`. */
object NativeNotesTextUtils {
    /**
     * Strips NUL characters and unpaired UTF-16 surrogates, then truncates to at most
     * [maxBytes] UTF-8 bytes without splitting a surrogate pair.
     */
    fun sanitizeAndTruncateUtf8(raw: String, maxBytes: Int): Pair<String, Boolean> {
        if (maxBytes <= 0) return "" to raw.isNotEmpty()
        val sb = StringBuilder(minOf(raw.length, maxBytes))
        var bytes = 0
        var truncated = false
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            if (ch == '\u0000') {
                truncated = true
                i += 1
                continue
            }
            if (Character.isHighSurrogate(ch)) {
                if (i + 1 < raw.length && Character.isLowSurrogate(raw[i + 1])) {
                    if (bytes + 4 > maxBytes) {
                        truncated = true
                        break
                    }
                    sb.append(ch).append(raw[i + 1])
                    bytes += 4
                    i += 2
                } else {
                    truncated = true
                    i += 1
                }
                continue
            }
            if (Character.isLowSurrogate(ch)) {
                truncated = true
                i += 1
                continue
            }
            val charBytes = when {
                ch.code <= 0x7F -> 1
                ch.code <= 0x7FF -> 2
                else -> 3
            }
            if (bytes + charBytes > maxBytes) {
                truncated = true
                break
            }
            sb.append(ch)
            bytes += charBytes
            i += 1
        }
        return sb.toString() to truncated
    }

    fun sanitizeSingleLine(raw: String, maxCodePoints: Int, fallback: String = "Untitled"): String {
        val cleaned = buildString {
            var i = 0
            while (i < raw.length) {
                val ch = raw[i]
                if (Character.isHighSurrogate(ch)) {
                    if (i + 1 < raw.length && Character.isLowSurrogate(raw[i + 1])) {
                        append(ch).append(raw[i + 1])
                        i += 2
                    } else {
                        i += 1
                    }
                } else if (Character.isLowSurrogate(ch)) {
                    i += 1
                } else if (ch == '\n' || ch == '\r' || Character.isISOControl(ch)) {
                    append(' ')
                    i += 1
                } else {
                    append(ch)
                    i += 1
                }
            }
        }.trim()
        if (cleaned.isEmpty()) return fallback
        if (cleaned.codePointCount(0, cleaned.length) <= maxCodePoints) return cleaned
        val endOffset = cleaned.offsetByCodePoints(0, maxCodePoints)
        return cleaned.substring(0, endOffset).trimEnd().ifEmpty { fallback }
    }

    fun sanitizeVersion(raw: String?): String? {
        val trimmed = raw?.trim() ?: return null
        if (trimmed.length !in OfflineNotesLimits.MIN_VERSION_LENGTH..OfflineNotesLimits.MAX_VERSION_LENGTH) {
            return null
        }
        val valid = trimmed.all {
            it in 'A'..'Z' || it in 'a'..'z' || it in '0'..'9' || it == '_' || it == '-'
        }
        return if (valid) trimmed else null
    }
}

// ---- Domain Models (Strictly In-Memory) ----

data class NativeNoteVault(
    val vaultId: String,
    val name: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val inboxDir: String = "inbox",
    val pinned: Boolean = false,
    val isGitRepo: Boolean = false,
    val gitBranch: String? = null,
    val syncStatus: NativeVaultSyncStatus? = null,
    val isOfflineFallback: Boolean = false,
) {
    val id: String = "${hostId ?: "local"}:$vaultId"

    val hashRoute: String
        get() = FastPathRouteBuilder.notesVaultHash(vaultId = vaultId, hostId = hostId)
}

data class NativeVaultTreeEntry(
    val path: String,
    val name: String = NativeNotesPathPolicy.baseName(path),
    val isDir: Boolean,
    val size: Int = 0,
    val mtimeMs: Double = 0.0,
    val kind: String = "markdown",
    val sha256: String? = null,
    val pinned: Boolean = false,
    val starred: Boolean = false,
) {
    val id: String get() = path
    val safeSize: Int get() = maxOf(0, size)
    val isMarkdown: Boolean get() = !isDir && NativeNotesPathPolicy.isMarkdownPath(path)
    val displayTitle: String get() = if (isDir) name else NativeNotesPathPolicy.displayTitle(path)
}

/** Hierarchical folder/file tree node built from flat `GET .../tree` entries. */
data class NativeVaultTreeNode(
    val path: String,
    val name: String,
    val isDir: Boolean,
    val entry: NativeVaultTreeEntry? = null,
    val children: List<NativeVaultTreeNode> = emptyList(),
) {
    val id: String = if (isDir) "dir:$path" else "file:$path"
}

object NativeVaultTreeBuilder {
    private class MutableNode(
        val path: String,
        var name: String,
        var isDir: Boolean,
        var entry: NativeVaultTreeEntry? = null,
    ) {
        val childrenBySegment: LinkedHashMap<String, MutableNode> = LinkedHashMap()

        fun freeze(): NativeVaultTreeNode = NativeVaultTreeNode(
            path = path,
            name = name,
            isDir = isDir,
            entry = entry,
            children = childrenBySegment.values.map { it.freeze() }.sortedWith(NODE_COMPARATOR),
        )
    }

    private val NODE_COMPARATOR = Comparator<NativeVaultTreeNode> { lhs, rhs ->
        if (lhs.isDir != rhs.isDir) return@Comparator if (lhs.isDir) -1 else 1
        val lhsPinned = lhs.entry?.pinned == true
        val rhsPinned = rhs.entry?.pinned == true
        if (lhsPinned != rhsPinned) return@Comparator if (lhsPinned) -1 else 1
        val cmp = lhs.name.compareTo(rhs.name, ignoreCase = true)
        if (cmp != 0) cmp else lhs.path.compareTo(rhs.path)
    }

    /**
     * Builds a sorted hierarchical tree from flat vault entries, strictly filtering
     * out `.obsidian/`, `.git/`, traversal segments, and hidden system folders.
     */
    fun buildTree(entries: List<NativeVaultTreeEntry>): List<NativeVaultTreeNode> {
        val root = MutableNode(path = "", name = "", isDir = true)
        for (entry in entries) {
            val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(entry.path) ?: continue
            val segments = cleanPath.split('/')
            if (segments.isEmpty()) continue

            var current = root
            var builtPath = ""
            for (index in segments.indices) {
                val segment = segments[index]
                builtPath = if (builtPath.isEmpty()) segment else "$builtPath/$segment"
                val isLast = index == segments.lastIndex
                val nodeIsDir = if (isLast) entry.isDir else true
                val resolvedName = if (isLast) entry.name.ifEmpty { segment } else segment
                val cleanEntry = if (isLast) {
                    NativeVaultTreeEntry(
                        path = cleanPath,
                        name = resolvedName,
                        isDir = entry.isDir,
                        size = maxOf(0, entry.size),
                        mtimeMs = entry.mtimeMs,
                        kind = entry.kind,
                        sha256 = entry.sha256,
                        pinned = entry.pinned,
                        starred = entry.starred,
                    )
                } else {
                    null
                }

                val existing = current.childrenBySegment[segment]
                if (existing != null) {
                    if (isLast) {
                        existing.isDir = entry.isDir
                        existing.name = resolvedName
                        existing.entry = cleanEntry
                    }
                    current = existing
                } else {
                    val child = MutableNode(
                        path = builtPath,
                        name = resolvedName,
                        isDir = nodeIsDir,
                        entry = cleanEntry,
                    )
                    current.childrenBySegment[segment] = child
                    current = child
                }
            }
        }
        return root.childrenBySegment.values.map { it.freeze() }.sortedWith(NODE_COMPARATOR)
    }

    /** Synthesizes vault tree entries from `OfflineNotesCache` when offline. */
    fun syntheticEntries(
        cachedNotes: List<OfflineCachedNote>,
        vaultId: String,
        hostId: String?,
    ): List<NativeVaultTreeEntry> {
        val dirPaths = LinkedHashSet<String>()
        val entries = ArrayList<NativeVaultTreeEntry>()
        for (note in cachedNotes) {
            if (note.vaultId != vaultId || note.hostId != hostId) continue
            val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(note.path) ?: continue
            val segments = cleanPath.split('/')
            if (segments.size > 1) {
                var prefix = ""
                for (i in 0 until segments.lastIndex) {
                    prefix = if (prefix.isEmpty()) segments[i] else "$prefix/${segments[i]}"
                    dirPaths.add(prefix)
                }
            }
            entries.add(
                NativeVaultTreeEntry(
                    path = cleanPath,
                    name = NativeNotesPathPolicy.baseName(cleanPath),
                    isDir = false,
                    size = note.approximateBytes,
                    mtimeMs = note.updatedAtMs.toDouble(),
                    kind = "markdown",
                    sha256 = note.version,
                ),
            )
        }
        for (dir in dirPaths.sorted()) {
            entries.add(
                NativeVaultTreeEntry(
                    path = dir,
                    name = NativeNotesPathPolicy.baseName(dir),
                    isDir = true,
                    kind = "other",
                ),
            )
        }
        return entries
    }

    /** Synthesizes `FleetVaultItem` entries from opt-in cached notes for offline Home access. */
    fun syntheticFleetVaults(cachedNotes: List<OfflineCachedNote>): List<FleetVaultItem> {
        val seen = LinkedHashMap<String, FleetVaultItem>()
        for (note in cachedNotes) {
            val key = "${note.hostId ?: "local"}:${note.vaultId}"
            if (key !in seen) {
                seen[key] = FleetVaultItem(
                    vaultId = note.vaultId,
                    name = note.vaultName?.takeIf { it.isNotBlank() } ?: note.vaultId,
                    hostId = note.hostId,
                    pinned = false,
                )
            }
        }
        return seen.values.sortedBy { it.name.lowercase() }
    }
}

data class NativeNoteFrontmatterProperty(
    val key: String,
    val value: String,
) {
    val id: String get() = key
}

data class NativeNoteFrontmatter(
    val title: String? = null,
    val tags: List<String> = emptyList(),
    val aliases: List<String> = emptyList(),
    val mastery: Int? = null,
    val lastReviewed: String? = null,
    val nextReview: String? = null,
    val track: String? = null,
    val trackTitle: String? = null,
    val properties: List<NativeNoteFrontmatterProperty> = emptyList(),
)

data class NativeNoteDocument(
    val vaultId: String,
    val vaultName: String? = null,
    val hostId: String? = null,
    val path: String,
    val name: String = NativeNotesPathPolicy.baseName(path),
    val title: String = NativeNotesPathPolicy.displayTitle(path),
    val content: String,
    val version: String,
    val size: Int = content.toByteArray(Charsets.UTF_8).size,
    val mtimeMs: Double = 0.0,
    val lastActor: String? = null,
    val lastUpdatedAt: Long? = null,
    val isOfflineFallback: Boolean = false,
    val truncated: Boolean = false,
    val mastery: Int? = null,
    val lastReviewed: String? = null,
    val nextReview: String? = null,
    val track: String? = null,
    val trackTitle: String? = null,
    val frontmatter: NativeNoteFrontmatter = NativeNoteFrontmatter(),
) {
    val id: String = "${hostId ?: "local"}:$vaultId:$path"

    val isStudyLesson: Boolean
        get() = mastery != null || track != null || nextReview != null || lastReviewed != null

    val fullWebHashRoute: String
        get() = FastPathRouteBuilder.notesDocumentHash(
            vaultId = vaultId,
            notePath = path,
            hostId = hostId,
        )

    companion object {
        fun fromRaw(
            vaultId: String,
            vaultName: String? = null,
            hostId: String? = null,
            path: String,
            name: String = NativeNotesPathPolicy.baseName(path),
            titleOverride: String? = null,
            content: String,
            version: String,
            size: Int = content.toByteArray(Charsets.UTF_8).size,
            mtimeMs: Double = 0.0,
            lastActor: String? = null,
            lastUpdatedAt: Long? = null,
            isOfflineFallback: Boolean = false,
            truncated: Boolean = false,
            mastery: Int? = null,
            lastReviewed: String? = null,
            nextReview: String? = null,
            track: String? = null,
            trackTitle: String? = null,
        ): NativeNoteDocument {
            val fm = NativeNoteMarkdownParser.parseFrontmatter(content).first
            val resolvedTitle = titleOverride?.trim()?.takeIf { it.isNotEmpty() }
                ?: fm.title?.trim()?.takeIf { it.isNotEmpty() }
                ?: NativeNotesPathPolicy.displayTitle(path)
            return NativeNoteDocument(
                vaultId = vaultId,
                vaultName = vaultName,
                hostId = hostId,
                path = path,
                name = name,
                title = resolvedTitle,
                content = content,
                version = version,
                size = maxOf(0, size),
                mtimeMs = mtimeMs,
                lastActor = lastActor,
                lastUpdatedAt = lastUpdatedAt,
                isOfflineFallback = isOfflineFallback,
                truncated = truncated,
                mastery = mastery ?: fm.mastery,
                lastReviewed = lastReviewed ?: fm.lastReviewed,
                nextReview = nextReview ?: fm.nextReview,
                track = track ?: fm.track,
                trackTitle = trackTitle ?: fm.trackTitle,
                frontmatter = fm,
            )
        }
    }
}

data class NativeNoteSearchResult(
    val vaultId: String,
    val vaultName: String? = null,
    val hostId: String? = null,
    val path: String,
    val title: String,
    val snippet: String = "",
    val location: String? = null,
    val score: Double = 0.5,
    val isOffline: Boolean = false,
) {
    val id: String = "${hostId ?: "local"}:$vaultId:$path:${location.orEmpty()}"
}

data class NativeVaultTreeSnapshot(
    val vault: NativeNoteVault,
    val entries: List<NativeVaultTreeEntry>,
    val aliasesByPath: Map<String, List<String>> = emptyMap(),
    val indexNotes: List<NativeVaultIndexNote> = emptyList(),
    val truncated: Boolean = false,
    val isOfflineFallback: Boolean = false,
)

sealed class NativeTaskToggleOutcome {
    data class Toggled(
        val line: Int,
        val checked: Boolean,
        val statusChar: String,
        val newVersion: String,
        val recurrenceCreated: Boolean,
    ) : NativeTaskToggleOutcome()

    data class VersionConflict(
        val currentVersion: String?,
        val actorLabel: String?,
        val message: String,
    ) : NativeTaskToggleOutcome()

    data object Unauthorized : NativeTaskToggleOutcome()
    data class Offline(val message: String) : NativeTaskToggleOutcome()
    data class Failed(val message: String) : NativeTaskToggleOutcome()
}

sealed class NativeQuickAppendOutcome {
    data class SavedOnline(
        val path: String,
        val version: String,
        val created: Boolean,
        val deduplicated: Boolean = false,
    ) : NativeQuickAppendOutcome()

    data class QueuedOffline(val message: String) : NativeQuickAppendOutcome()
    data object Unauthorized : NativeQuickAppendOutcome()
    data class RetryableFailure(val message: String) : NativeQuickAppendOutcome()
    data class Failed(val message: String) : NativeQuickAppendOutcome()
}

// ---- Wikilink Parsing & Obsidian Shortest-Unique-Path Resolver ----

data class ParsedNativeWikilink(
    val rawTarget: String,
    val targetPath: String,
    val heading: String?,
    val blockRef: String?,
    val alias: String?,
) {
    val displayText: String
        get() {
            if (!alias.isNullOrBlank()) return alias
            if (targetPath.isEmpty()) {
                return when {
                    !heading.isNullOrEmpty() -> heading
                    !blockRef.isNullOrEmpty() -> "^$blockRef"
                    else -> rawTarget
                }
            }
            val base = NativeNotesPathPolicy.displayTitle(targetPath)
            return when {
                !heading.isNullOrEmpty() -> "$base › $heading"
                !blockRef.isNullOrEmpty() -> "$base › ^$blockRef"
                else -> base
            }
        }
}

sealed class ResolvedNativeWikilink {
    data class Resolved(
        val path: String,
        val isMarkdown: Boolean,
        val isImage: Boolean,
        val heading: String?,
        val blockRef: String?,
        val displayText: String,
    ) : ResolvedNativeWikilink()

    data class Unresolved(
        val target: String,
        val heading: String?,
        val blockRef: String?,
        val displayText: String,
    ) : ResolvedNativeWikilink()
}

/**
 * Pure-JVM port of `apps/web/src/notes/wikilink-resolver.ts` matching Obsidian's
 * shortest-unique-path resolution, alias fallback, and `.obsidian/` exclusion.
 */
object NativeWikilinkResolver {
    fun headingSlug(text: String): String {
        val lower = text.trim().lowercase()
        val out = StringBuilder()
        var prevDash = false
        for (ch in lower) {
            if (ch.isLetterOrDigit() || ch == '_') {
                out.append(ch)
                prevDash = false
            } else if (ch.isWhitespace() || ch == '-') {
                if (out.isNotEmpty() && !prevDash) {
                    out.append('-')
                    prevDash = true
                }
            }
        }
        while (out.isNotEmpty() && out[out.lastIndex] == '-') {
            out.deleteCharAt(out.lastIndex)
        }
        return if (out.isEmpty()) "section" else out.toString()
    }

    fun parseInner(inner: String): ParsedNativeWikilink {
        val pipeIdx = inner.indexOf('|')
        val rawBeforePipe: String
        val alias: String?
        if (pipeIdx >= 0) {
            var before = inner.substring(0, pipeIdx)
            if (before.endsWith("\\")) {
                before = before.dropLast(1)
            }
            rawBeforePipe = before.trim()
            alias = inner.substring(pipeIdx + 1).trim().takeIf { it.isNotEmpty() }
        } else {
            rawBeforePipe = inner.trim()
            alias = null
        }

        val hashIdx = rawBeforePipe.indexOf('#')
        val targetPath: String
        val fragment: String
        if (hashIdx >= 0) {
            targetPath = rawBeforePipe.substring(0, hashIdx).trim()
            fragment = rawBeforePipe.substring(hashIdx + 1).trim()
        } else {
            targetPath = rawBeforePipe
            fragment = ""
        }

        var heading: String? = null
        var blockRef: String? = null
        if (fragment.isNotEmpty()) {
            if (fragment.startsWith("^")) {
                blockRef = fragment.drop(1).trim().takeIf { it.isNotEmpty() }
            } else {
                heading = fragment
            }
        }

        return ParsedNativeWikilink(
            rawTarget = rawBeforePipe,
            targetPath = targetPath,
            heading = heading,
            blockRef = blockRef,
            alias = alias,
        )
    }

    private data class Candidate(
        val entry: NativeVaultTreeEntry,
        val rank: Int,
        val exactCase: Boolean,
        val sameFolder: Boolean,
        val sharedAncestor: Int,
        val depth: Int,
    )

    fun resolve(
        inner: String,
        entries: List<NativeVaultTreeEntry>,
        sourcePath: String? = null,
        aliasesByPath: Map<String, List<String>> = emptyMap(),
    ): ResolvedNativeWikilink {
        val parsed = parseInner(inner)
        val display = parsed.displayText

        // Same-note heading/block link: `[[#Heading]]`.
        if (parsed.targetPath.isEmpty() &&
            (parsed.heading != null || parsed.blockRef != null) &&
            sourcePath != null
        ) {
            val safeSource = NativeNotesPathPolicy.normalizeSafeVaultPath(sourcePath)
            if (safeSource != null) {
                return ResolvedNativeWikilink.Resolved(
                    path = safeSource,
                    isMarkdown = NativeNotesPathPolicy.isMarkdownPath(safeSource),
                    isImage = NativeNotesPathPolicy.isImagePath(safeSource),
                    heading = parsed.heading,
                    blockRef = parsed.blockRef,
                    displayText = display,
                )
            }
        }

        val normalizedTarget = normalizeCandidateTarget(parsed.targetPath, sourcePath)
        if (normalizedTarget.isEmpty() || NativeNotesPathPolicy.isForbiddenSystemPath(normalizedTarget)) {
            return ResolvedNativeWikilink.Unresolved(
                target = parsed.targetPath,
                heading = parsed.heading,
                blockRef = parsed.blockRef,
                displayText = display,
            )
        }

        val targetLower = normalizedTarget.lowercase()
        val targetNoExt = NativeNotesPathPolicy.stripMarkdownExtension(normalizedTarget)
        val targetNoExtLower = targetNoExt.lowercase()
        val targetHasSlash = normalizedTarget.contains('/')
        val ext = NativeNotesPathPolicy.fileExtension(normalizedTarget)
        val targetHasExplicitNonMdExt = ext.isNotEmpty() &&
            !NativeNotesPathPolicy.isMarkdownPath(normalizedTarget) &&
            !targetLower.endsWith(".excalidraw")
        val sourceDir = sourcePath?.let { NativeNotesPathPolicy.parentDir(it) }.orEmpty()

        val safeFiles = entries.filter { !it.isDir && !NativeNotesPathPolicy.isForbiddenSystemPath(it.path) }
        val candidates = ArrayList<Candidate>()

        for (entry in safeFiles) {
            val entryPath = entry.path
            val entryLower = entryPath.lowercase()
            val entryMd = NativeNotesPathPolicy.isMarkdownPath(entryPath)
            val entryNoExt = if (entryMd) NativeNotesPathPolicy.stripMarkdownExtension(entryPath) else entryPath
            val entryNoExtLower = entryNoExt.lowercase()
            val entryDir = NativeNotesPathPolicy.parentDir(entryPath)
            val sameFolder = entryDir.equals(sourceDir, ignoreCase = true)
            val shared = commonPrefixDepth(entryDir, sourceDir)
            val depth = entryPath.count { it == '/' } + 1

            if (targetHasExplicitNonMdExt) {
                when {
                    entryLower == targetLower -> candidates.add(
                        Candidate(entry, 0, entryPath == normalizedTarget, sameFolder, shared, depth),
                    )
                    targetHasSlash && entryLower.endsWith("/$targetLower") -> candidates.add(
                        Candidate(entry, 1, entryPath.endsWith("/$normalizedTarget"), sameFolder, shared, depth),
                    )
                    !targetHasSlash && NativeNotesPathPolicy.baseName(entryLower) == targetLower -> candidates.add(
                        Candidate(
                            entry,
                            2,
                            NativeNotesPathPolicy.baseName(entryPath) == normalizedTarget,
                            sameFolder,
                            shared,
                            depth,
                        ),
                    )
                }
                continue
            }

            if (entryLower == targetLower || (entryMd && entryNoExtLower == targetNoExtLower)) {
                candidates.add(
                    Candidate(
                        entry = entry,
                        rank = 0,
                        exactCase = entryPath == normalizedTarget || (entryMd && entryNoExt == targetNoExt),
                        sameFolder = sameFolder,
                        sharedAncestor = shared,
                        depth = depth,
                    ),
                )
            } else if (targetHasSlash &&
                (entryLower.endsWith("/$targetLower") || (entryMd && entryNoExtLower.endsWith("/$targetNoExtLower")))
            ) {
                candidates.add(
                    Candidate(
                        entry = entry,
                        rank = 1,
                        exactCase = entryPath.endsWith("/$normalizedTarget") ||
                            (entryMd && entryNoExt.endsWith("/$targetNoExt")),
                        sameFolder = sameFolder,
                        sharedAncestor = shared,
                        depth = depth,
                    ),
                )
            } else if (!targetHasSlash) {
                val base = NativeNotesPathPolicy.baseName(entryPath)
                val baseLower = base.lowercase()
                val baseNoExt = if (entryMd) NativeNotesPathPolicy.stripMarkdownExtension(base) else base
                if (baseLower == targetLower || (entryMd && baseNoExt.lowercase() == targetNoExtLower)) {
                    candidates.add(
                        Candidate(
                            entry = entry,
                            rank = 2,
                            exactCase = base == normalizedTarget || (entryMd && baseNoExt == targetNoExt),
                            sameFolder = sameFolder,
                            sharedAncestor = shared,
                            depth = depth,
                        ),
                    )
                }
            }
        }

        // Frontmatter alias fallback (Obsidian rules) when no file path/basename matches.
        if (candidates.isEmpty() && !targetHasSlash && !targetHasExplicitNonMdExt && aliasesByPath.isNotEmpty()) {
            for (entry in safeFiles) {
                val aliases = aliasesByPath[entry.path] ?: continue
                for (alias in aliases) {
                    val aliasLower = alias.lowercase()
                    if (aliasLower == targetLower || aliasLower == targetNoExtLower) {
                        val entryDir = NativeNotesPathPolicy.parentDir(entry.path)
                        candidates.add(
                            Candidate(
                                entry = entry,
                                rank = 3,
                                exactCase = alias == normalizedTarget || alias == targetNoExt,
                                sameFolder = entryDir.equals(sourceDir, ignoreCase = true),
                                sharedAncestor = commonPrefixDepth(entryDir, sourceDir),
                                depth = entry.path.count { it == '/' } + 1,
                            ),
                        )
                        break
                    }
                }
            }
        }

        if (candidates.isEmpty()) {
            return ResolvedNativeWikilink.Unresolved(
                target = normalizedTarget,
                heading = parsed.heading,
                blockRef = parsed.blockRef,
                displayText = display,
            )
        }

        candidates.sortWith { a, b ->
            if (a.rank != b.rank) return@sortWith a.rank.compareTo(b.rank)
            val aMd = if (NativeNotesPathPolicy.isMarkdownPath(a.entry.path)) 0 else 1
            val bMd = if (NativeNotesPathPolicy.isMarkdownPath(b.entry.path)) 0 else 1
            if (aMd != bMd) return@sortWith aMd.compareTo(bMd)
            if (a.sameFolder != b.sameFolder) return@sortWith if (a.sameFolder) -1 else 1
            if (a.sharedAncestor != b.sharedAncestor) return@sortWith b.sharedAncestor.compareTo(a.sharedAncestor)
            if (a.depth != b.depth) return@sortWith a.depth.compareTo(b.depth)
            if (a.exactCase != b.exactCase) return@sortWith if (a.exactCase) -1 else 1
            a.entry.path.compareTo(b.entry.path, ignoreCase = true)
        }

        val winner = candidates.first().entry
        return ResolvedNativeWikilink.Resolved(
            path = winner.path,
            isMarkdown = NativeNotesPathPolicy.isMarkdownPath(winner.path),
            isImage = NativeNotesPathPolicy.isImagePath(winner.path),
            heading = parsed.heading,
            blockRef = parsed.blockRef,
            displayText = display,
        )
    }

    private fun normalizeCandidateTarget(raw: String, sourcePath: String?): String {
        val cleaned = raw.trim().replace('\\', '/')
        if (cleaned.startsWith("./") || cleaned.startsWith("../")) {
            val baseParts = sourcePath?.let { NativeNotesPathPolicy.parentDir(it) }
                ?.split('/')
                ?.filter { it.isNotEmpty() }
                .orEmpty()
            val resolved = ArrayList(baseParts)
            for (seg in cleaned.split('/')) {
                when (seg) {
                    "", "." -> continue
                    ".." -> {
                        if (resolved.isEmpty()) return ""
                        resolved.removeAt(resolved.lastIndex)
                    }
                    else -> resolved.add(seg)
                }
            }
            return resolved.joinToString("/")
        }
        return cleaned.trim('/')
    }

    private fun commonPrefixDepth(dirA: String, dirB: String): Int {
        if (dirA.isEmpty() || dirB.isEmpty()) return 0
        val a = dirA.split('/')
        val b = dirB.split('/')
        var count = 0
        while (count < a.size && count < b.size && a[count].equals(b[count], ignoreCase = true)) {
            count += 1
        }
        return count
    }
}

// ---- Rich Light-Mode Markdown Parser (Headings, Tables, Code Cards, Callouts, Wikilinks, Checklists) ----

enum class NativeMarkdownTableAlignment {
    LEADING,
    CENTER,
    TRAILING,
}

sealed class NativeMarkdownInlineSegment {
    data class Text(val value: String) : NativeMarkdownInlineSegment()
    data class Wikilink(
        val rawInner: String,
        val displayText: String,
        val targetPath: String,
        val heading: String?,
        val isEmbed: Boolean,
    ) : NativeMarkdownInlineSegment()

    data class Tag(val value: String) : NativeMarkdownInlineSegment()
}

sealed class NativeNoteMarkdownBlock {
    data class Heading(val level: Int, val text: String, val anchorSlug: String) : NativeNoteMarkdownBlock()
    data class Paragraph(val segments: List<NativeMarkdownInlineSegment>) : NativeNoteMarkdownBlock()
    data class CodeBlock(val language: String?, val code: String) : NativeNoteMarkdownBlock()
    data class Table(
        val headers: List<List<NativeMarkdownInlineSegment>>,
        val alignments: List<NativeMarkdownTableAlignment>,
        val rows: List<List<List<NativeMarkdownInlineSegment>>>,
    ) : NativeNoteMarkdownBlock()

    data class Callout(
        val kind: String,
        val title: String,
        val foldable: Boolean,
        val initiallyCollapsed: Boolean,
        val bodyLines: List<String>,
    ) : NativeNoteMarkdownBlock()

    data class Blockquote(val segments: List<NativeMarkdownInlineSegment>) : NativeNoteMarkdownBlock()
    data class ChecklistItem(
        val line: Int,
        val statusChar: String,
        val checked: Boolean,
        val segments: List<NativeMarkdownInlineSegment>,
        val indentLevel: Int,
    ) : NativeNoteMarkdownBlock()

    data class BulletItem(
        val segments: List<NativeMarkdownInlineSegment>,
        val indentLevel: Int,
    ) : NativeNoteMarkdownBlock()

    data class NumberedItem(
        val number: String,
        val segments: List<NativeMarkdownInlineSegment>,
        val indentLevel: Int,
    ) : NativeNoteMarkdownBlock()

    data object Divider : NativeNoteMarkdownBlock()
}

data class ParsedNativeMarkdownDocument(
    val frontmatter: NativeNoteFrontmatter,
    val blocks: List<NativeNoteMarkdownBlock>,
    /** 1-based inclusive line range for each block in [blocks] (empty if constructed directly). */
    val blockLineRanges: List<IntRange> = emptyList(),
) {
    /** Returns the block index in [blocks] covering 1-based [line] (or the nearest preceding block). */
    fun blockIndexForLine(line: Int): Int? {
        if (line < 1 || blocks.isEmpty()) return null
        if (blockLineRanges.size != blocks.size) return null
        val exact = blockLineRanges.indexOfFirst { line in it }
        if (exact >= 0) return exact
        var nearestBefore: Int? = null
        for ((idx, range) in blockLineRanges.withIndex()) {
            if (range.first <= line) {
                nearestBefore = idx
            } else {
                break
            }
        }
        return nearestBefore ?: 0
    }
}

object NativeNoteMarkdownParser {
    private data class FenceHeader(val char: Char, val length: Int, val language: String?)
    private data class CalloutHeader(
        val kind: String,
        val title: String,
        val foldable: Boolean,
        val initiallyCollapsed: Boolean,
    )

    private data class ParsedTask(
        val line: Int,
        val statusChar: String,
        val checked: Boolean,
        val text: String,
        val indentLevel: Int,
    )

    /** Extracts leading YAML frontmatter and returns `(frontmatter, bodyStartLineIndex)` (0-based). */
    fun parseFrontmatter(raw: String): Pair<NativeNoteFrontmatter, Int> {
        val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
        val lines = normalized.split('\n')
        if (lines.isEmpty()) return NativeNoteFrontmatter() to 0
        val cleanedFirst = lines[0].removePrefix("\uFEFF")
        if (cleanedFirst.trim() != "---") return NativeNoteFrontmatter() to 0

        var endIdx = -1
        for (idx in 1 until lines.size) {
            val t = lines[idx].trim()
            if (t == "---" || t == "...") {
                endIdx = idx
                break
            }
        }
        if (endIdx < 0) return NativeNoteFrontmatter() to 0

        var title: String? = null
        val tags = LinkedHashSet<String>()
        val aliases = ArrayList<String>()
        var mastery: Int? = null
        var lastReviewed: String? = null
        var nextReview: String? = null
        var track: String? = null
        var trackTitle: String? = null
        val properties = ArrayList<NativeNoteFrontmatterProperty>()

        var activeListKey: String? = null
        for (idx in 1 until endIdx) {
            val line = lines[idx]
            val trimmed = line.trim()
            if (trimmed.isEmpty() || trimmed.startsWith("#")) continue

            if (trimmed.startsWith("- ") && (line.startsWith(" ") || line.startsWith("\t") || activeListKey != null)) {
                val itemVal = stripYamlQuotes(trimmed.drop(2))
                if (itemVal.isNotEmpty()) {
                    when (activeListKey) {
                        "tags", "tag" -> normalizeTag(itemVal).takeIf { it.isNotEmpty() }?.let { tags.add(it) }
                        "aliases", "alias" -> aliases.add(itemVal)
                    }
                }
                continue
            }

            activeListKey = null
            val colonIdx = trimmed.indexOf(':')
            if (colonIdx < 0) continue
            val rawKey = trimmed.substring(0, colonIdx).trim()
            val rawValue = trimmed.substring(colonIdx + 1).trim()
            val keyLower = rawKey.lowercase()

            if (rawValue.isEmpty()) {
                if (keyLower in setOf("tags", "tag", "aliases", "alias")) {
                    activeListKey = keyLower
                }
                continue
            }

            if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
                val items = rawValue.substring(1, rawValue.lastIndex)
                    .split(',')
                    .map { stripYamlQuotes(it) }
                    .filter { it.isNotEmpty() }
                when (keyLower) {
                    "tags", "tag" -> items.map { normalizeTag(it) }.filter { it.isNotEmpty() }.forEach { tags.add(it) }
                    "aliases", "alias" -> aliases.addAll(items)
                    else -> if (items.isNotEmpty() && properties.size < 12) {
                        properties.add(NativeNoteFrontmatterProperty(rawKey, items.joinToString(", ")))
                    }
                }
                continue
            }

            val value = stripYamlQuotes(rawValue)
            when (keyLower) {
                "title" -> title = value.ifEmpty { null }
                "tags", "tag" -> value.split(' ')
                    .map { normalizeTag(it) }
                    .filter { it.isNotEmpty() }
                    .forEach { tags.add(it) }
                "aliases", "alias" -> if (value.isNotEmpty()) aliases.add(value)
                "mastery" -> value.toIntOrNull()?.takeIf { it in 0..4 }?.let { mastery = it }
                "last_reviewed", "lastreviewed" -> if (OfflineNoteRequestValidator.isValidIsoDate(value)) {
                    lastReviewed = value
                }
                "next_review", "nextreview" -> if (OfflineNoteRequestValidator.isValidIsoDate(value)) {
                    nextReview = value
                }
                "track" -> track = value.ifEmpty { null }
                "track_title", "tracktitle" -> trackTitle = value.ifEmpty { null }
                else -> if (value.isNotEmpty() && properties.size < 12) {
                    properties.add(NativeNoteFrontmatterProperty(rawKey, value))
                }
            }
        }

        val fm = NativeNoteFrontmatter(
            title = title,
            tags = tags.toList(),
            aliases = aliases,
            mastery = mastery,
            lastReviewed = lastReviewed,
            nextReview = nextReview,
            track = track,
            trackTitle = trackTitle,
            properties = properties,
        )
        return fm to (endIdx + 1)
    }

    /**
     * Parses Markdown into structured blocks while preserving exact 1-based line numbers
     * for `- [ ]` / `- [x]` checkboxes so `POST /tasks/toggle` targets the exact line.
     */
    fun parse(
        raw: String,
        parseFrontmatter: Boolean = true,
        parseObsidianInline: Boolean = true,
        startingLineNumber: Int = 1,
    ): ParsedNativeMarkdownDocument {
        val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
        val lines = normalized.split('\n')
        val (frontmatter, startIdx) = if (parseFrontmatter) {
            parseFrontmatter(raw)
        } else {
            NativeNoteFrontmatter() to 0
        }
        val lineOffset = maxOf(1, startingLineNumber) - 1

        fun inline(text: String): List<NativeMarkdownInlineSegment> =
            if (parseObsidianInline) parseInlineSegments(text) else listOf(NativeMarkdownInlineSegment.Text(text))

        val blocks = ArrayList<NativeNoteMarkdownBlock>()
        val blockLineRanges = ArrayList<IntRange>()
        val paragraphBuffer = ArrayList<String>()
        var paragraphStartLine = maxOf(1, startingLineNumber)
        var paragraphEndLine = maxOf(1, startingLineNumber)

        fun addBlock(block: NativeNoteMarkdownBlock, startLine: Int, endLine: Int) {
            val safeStart = maxOf(1, startLine)
            val safeEnd = maxOf(safeStart, endLine)
            blocks.add(block)
            blockLineRanges.add(safeStart..safeEnd)
        }

        fun flushParagraph() {
            if (paragraphBuffer.isEmpty()) return
            val joined = paragraphBuffer.joinToString("\n").trim()
            if (joined.isNotEmpty()) {
                addBlock(NativeNoteMarkdownBlock.Paragraph(inline(joined)), paragraphStartLine, paragraphEndLine)
            }
            paragraphBuffer.clear()
        }

        var idx = startIdx
        while (idx < lines.size) {
            val rawLine = lines[idx]
            val trimmed = rawLine.trim()
            val currentLine = lineOffset + idx + 1

            // 1. Fenced code block (``` or ~~~)
            val fence = openingCodeFence(trimmed)
            if (fence != null) {
                flushParagraph()
                val startLine = currentLine
                val codeLines = ArrayList<String>()
                idx += 1
                while (idx < lines.size) {
                    val candidate = lines[idx]
                    if (isClosingCodeFence(candidate.trim(), fence.char, fence.length)) {
                        idx += 1
                        break
                    }
                    codeLines.add(candidate)
                    idx += 1
                }
                addBlock(
                    NativeNoteMarkdownBlock.CodeBlock(fence.language, codeLines.joinToString("\n")),
                    startLine,
                    maxOf(startLine, lineOffset + idx),
                )
                continue
            }

            // 2. Blank line
            if (trimmed.isEmpty()) {
                flushParagraph()
                idx += 1
                continue
            }

            // 3. Horizontal rule
            if (isHorizontalRule(trimmed)) {
                flushParagraph()
                addBlock(NativeNoteMarkdownBlock.Divider, currentLine, currentLine)
                idx += 1
                continue
            }

            // 4. ATX Heading
            val heading = parseHeading(trimmed)
            if (heading != null) {
                flushParagraph()
                addBlock(
                    NativeNoteMarkdownBlock.Heading(
                        level = heading.first,
                        text = heading.second,
                        anchorSlug = NativeWikilinkResolver.headingSlug(heading.second),
                    ),
                    currentLine,
                    currentLine,
                )
                idx += 1
                continue
            }

            // 5. GFM Pipe Table
            if (idx + 1 < lines.size && rawLine.contains('|')) {
                val alignments = parseTableDelimiterRow(lines[idx + 1])
                if (alignments != null) {
                    val headerCells = splitTableRow(rawLine)
                    if (headerCells.isNotEmpty() && headerCells.size == alignments.size) {
                        flushParagraph()
                        val startLine = currentLine
                        val parsedHeaders = headerCells.map { inline(it) }
                        val parsedRows = ArrayList<List<List<NativeMarkdownInlineSegment>>>()
                        idx += 2
                        while (idx < lines.size) {
                            val rowLine = lines[idx]
                            val rowTrimmed = rowLine.trim()
                            if (rowTrimmed.isEmpty() || !rowTrimmed.contains('|')) break
                            val cells = splitTableRow(rowLine)
                            if (cells.isEmpty()) break
                            val normalizedCells = (0 until alignments.size).map { col ->
                                inline(if (col < cells.size) cells[col] else "")
                            }
                            parsedRows.add(normalizedCells)
                            idx += 1
                        }
                        addBlock(
                            NativeNoteMarkdownBlock.Table(parsedHeaders, alignments, parsedRows),
                            startLine,
                            maxOf(startLine, lineOffset + idx),
                        )
                        continue
                    }
                }
            }

            // 6. Obsidian Callout (`> [!note|tip|warning|...][+-]? Title`)
            val calloutHeader = parseCalloutHeader(trimmed)
            if (calloutHeader != null) {
                flushParagraph()
                val startLine = currentLine
                val bodyLines = ArrayList<String>()
                idx += 1
                while (idx < lines.size) {
                    val nextTrimmed = lines[idx].trim()
                    if (nextTrimmed.startsWith(">")) {
                        var stripped = nextTrimmed.drop(1)
                        if (stripped.startsWith(" ")) stripped = stripped.drop(1)
                        bodyLines.add(stripped)
                        idx += 1
                    } else {
                        break
                    }
                }
                addBlock(
                    NativeNoteMarkdownBlock.Callout(
                        kind = calloutHeader.kind,
                        title = calloutHeader.title,
                        foldable = calloutHeader.foldable,
                        initiallyCollapsed = calloutHeader.initiallyCollapsed,
                        bodyLines = bodyLines,
                    ),
                    startLine,
                    maxOf(startLine, lineOffset + idx),
                )
                continue
            }

            // 7. Blockquote
            if (trimmed.startsWith(">")) {
                flushParagraph()
                val startLine = currentLine
                val quoteLines = ArrayList<String>()
                while (idx < lines.size) {
                    val qt = lines[idx].trim()
                    if (!qt.startsWith(">")) break
                    if (parseCalloutHeader(qt) != null && quoteLines.isNotEmpty()) break
                    var stripped = qt.drop(1)
                    if (stripped.startsWith(" ")) stripped = stripped.drop(1)
                    quoteLines.add(stripped)
                    idx += 1
                }
                val joined = quoteLines.joinToString("\n").trim()
                if (joined.isNotEmpty()) {
                    addBlock(NativeNoteMarkdownBlock.Blockquote(inline(joined)), startLine, maxOf(startLine, lineOffset + idx))
                }
                continue
            }

            // 8. Checklist item — exact 1-based line number
            val task = parseChecklistLine(rawLine, lineNumber = currentLine)
            if (task != null) {
                flushParagraph()
                addBlock(
                    NativeNoteMarkdownBlock.ChecklistItem(
                        line = task.line,
                        statusChar = task.statusChar,
                        checked = task.checked,
                        segments = inline(task.text),
                        indentLevel = task.indentLevel,
                    ),
                    currentLine,
                    currentLine,
                )
                idx += 1
                continue
            }

            // 9. Bullet item
            val bullet = parseBulletLine(rawLine)
            if (bullet != null) {
                flushParagraph()
                addBlock(
                    NativeNoteMarkdownBlock.BulletItem(inline(bullet.first), bullet.second),
                    currentLine,
                    currentLine,
                )
                idx += 1
                continue
            }

            // 10. Numbered item
            val numbered = parseNumberedLine(rawLine)
            if (numbered != null) {
                flushParagraph()
                addBlock(
                    NativeNoteMarkdownBlock.NumberedItem(
                        number = numbered.first,
                        segments = inline(numbered.second),
                        indentLevel = numbered.third,
                    ),
                    currentLine,
                    currentLine,
                )
                idx += 1
                continue
            }

            // 11. Paragraph
            if (paragraphBuffer.isEmpty()) {
                paragraphStartLine = currentLine
            }
            paragraphEndLine = currentLine
            paragraphBuffer.add(rawLine)
            idx += 1
        }

        flushParagraph()
        return ParsedNativeMarkdownDocument(
            frontmatter = frontmatter,
            blocks = blocks,
            blockLineRanges = blockLineRanges,
        )
    }

    /**
     * Splits inline Markdown into plain text, `[[wikilinks]]` / `![[embeds]]`, and `#tags`,
     * preserving inline `` `code` `` spans verbatim.
     */
    fun parseInlineSegments(raw: String): List<NativeMarkdownInlineSegment> {
        val segments = ArrayList<NativeMarkdownInlineSegment>()
        val buffer = StringBuilder()

        fun flushBuffer() {
            if (buffer.isNotEmpty()) {
                segments.add(NativeMarkdownInlineSegment.Text(buffer.toString()))
                buffer.setLength(0)
            }
        }

        var i = 0
        val len = raw.length
        while (i < len) {
            if (raw[i] == '`') {
                var ticks = 1
                while (i + ticks < len && raw[i + ticks] == '`') ticks += 1
                var closeIdx = -1
                var j = i + ticks
                while (j + ticks <= len) {
                    var matched = true
                    for (k in 0 until ticks) {
                        if (raw[j + k] != '`') {
                            matched = false
                            break
                        }
                    }
                    if (matched) {
                        closeIdx = j
                        break
                    }
                    j += 1
                }
                if (closeIdx >= 0) {
                    buffer.append(raw, i, closeIdx + ticks)
                    i = closeIdx + ticks
                    continue
                }
            }

            val isEmbed = raw[i] == '!' && i + 2 < len && raw[i + 1] == '[' && raw[i + 2] == '['
            val isWikilink = raw[i] == '[' && i + 1 < len && raw[i + 1] == '['
            if (isEmbed || isWikilink) {
                val startContent = if (isEmbed) i + 3 else i + 2
                var closeIdx = -1
                var j = startContent
                while (j + 1 < len) {
                    if (raw[j] == '\n') break
                    if (raw[j] == ']' && raw[j + 1] == ']') {
                        closeIdx = j
                        break
                    }
                    j += 1
                }
                if (closeIdx > startContent) {
                    val inner = raw.substring(startContent, closeIdx)
                    val parsed = NativeWikilinkResolver.parseInner(inner)
                    flushBuffer()
                    segments.add(
                        NativeMarkdownInlineSegment.Wikilink(
                            rawInner = inner,
                            displayText = parsed.displayText,
                            targetPath = parsed.targetPath,
                            heading = parsed.heading,
                            isEmbed = isEmbed,
                        ),
                    )
                    i = closeIdx + 2
                    continue
                }
            }

            if (raw[i] == '#') {
                val prevOk = i == 0 || raw[i - 1].isWhitespace() || raw[i - 1] == '(' || raw[i - 1] == '['
                if (prevOk && i + 1 < len && isTagStartChar(raw[i + 1])) {
                    var end = i + 1
                    var hasNonDigit = false
                    while (end < len && isTagBodyChar(raw[end])) {
                        if (!raw[end].isDigit()) hasNonDigit = true
                        end += 1
                    }
                    if (hasNonDigit) {
                        val tag = raw.substring(i + 1, end).trim('/')
                        if (tag.isNotEmpty()) {
                            flushBuffer()
                            segments.add(NativeMarkdownInlineSegment.Tag(tag))
                            i = end
                            continue
                        }
                    }
                }
            }

            buffer.append(raw[i])
            i += 1
        }

        flushBuffer()
        return segments
    }

    /**
     * Updates a single checkbox's `[ ]` <-> `[x]` marker at 1-based [line] in [markdown]
     * while preserving exact CRLF/LF line endings and untouched lines.
     */
    fun spliceChecklistStatus(markdown: String, line: Int, statusChar: String): String {
        if (line < 1 || statusChar.length != 1) return markdown
        val lines = ArrayList<Pair<String, String>>()
        var cursor = 0
        while (cursor < markdown.length) {
            val nl = markdown.indexOf('\n', cursor)
            if (nl >= 0) {
                if (nl > cursor && markdown[nl - 1] == '\r') {
                    lines.add(markdown.substring(cursor, nl - 1) to "\r\n")
                } else {
                    lines.add(markdown.substring(cursor, nl) to "\n")
                }
                cursor = nl + 1
            } else {
                lines.add(markdown.substring(cursor) to "")
                break
            }
        }
        if (line > lines.size) return markdown
        val idx = line - 1
        val (rawLine, eol) = lines[idx]
        val openBracket = rawLine.indexOf('[')
        if (openBracket < 0 || openBracket + 2 >= rawLine.length || rawLine[openBracket + 2] != ']') {
            return markdown
        }
        val updated = rawLine.substring(0, openBracket + 1) + statusChar + rawLine.substring(openBracket + 2)
        lines[idx] = updated to eol
        val sb = StringBuilder(markdown.length)
        for ((text, ending) in lines) {
            sb.append(text).append(ending)
        }
        return sb.toString()
    }

    private fun stripYamlQuotes(raw: String): String {
        val t = raw.trim()
        return if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith('\'') && t.endsWith('\'')))) {
            t.substring(1, t.lastIndex)
        } else {
            t
        }
    }

    private fun normalizeTag(raw: String): String = raw.trim().trim('#').trim('/')

    private fun openingCodeFence(trimmed: String): FenceHeader? {
        if (trimmed.isEmpty()) return null
        val first = trimmed[0]
        if (first != '`' && first != '~') return null
        val count = trimmed.takeWhile { it == first }.length
        if (count < 3) return null
        val rest = trimmed.drop(count)
        if (first == '`' && rest.contains('`')) return null
        val lang = rest.trim().takeIf { it.isNotEmpty() }
        return FenceHeader(first, count, lang)
    }

    private fun isClosingCodeFence(trimmed: String, markerChar: Char, minLength: Int): Boolean {
        val count = trimmed.takeWhile { it == markerChar }.length
        if (count < minLength) return false
        return trimmed.drop(count).isBlank()
    }

    private fun isHorizontalRule(trimmed: String): Boolean {
        val stripped = trimmed.filterNot { it.isWhitespace() }
        if (stripped.length < 3) return false
        val first = stripped[0]
        if (first != '-' && first != '*' && first != '_') return false
        return stripped.all { it == first }
    }

    private fun parseHeading(trimmed: String): Pair<Int, String>? {
        val hashes = trimmed.takeWhile { it == '#' }.length
        if (hashes !in 1..6) return null
        val rest = trimmed.drop(hashes)
        if (rest.isEmpty() || (rest[0] != ' ' && rest[0] != '\t')) return null
        val text = rest.trim()
        return if (text.isEmpty()) null else hashes to text
    }

    private fun parseTableDelimiterRow(rawLine: String): List<NativeMarkdownTableAlignment>? {
        val trimmed = rawLine.trim()
        if (!trimmed.contains('|') || !trimmed.contains('-')) return null
        val cells = splitTableRow(trimmed)
        if (cells.isEmpty()) return null
        val alignments = ArrayList<NativeMarkdownTableAlignment>(cells.size)
        for (cell in cells) {
            val t = cell.trim()
            if (t.isEmpty()) return null
            val startsColon = t.startsWith(':')
            val endsColon = t.endsWith(':')
            val core = t.trim(':')
            if (core.isEmpty() || !core.all { it == '-' }) return null
            alignments.add(
                when {
                    startsColon && endsColon -> NativeMarkdownTableAlignment.CENTER
                    endsColon -> NativeMarkdownTableAlignment.TRAILING
                    else -> NativeMarkdownTableAlignment.LEADING
                },
            )
        }
        return alignments
    }

    private fun splitTableRow(rawLine: String): List<String> {
        var trimmed = rawLine.trim()
        if (trimmed.startsWith('|')) trimmed = trimmed.drop(1)
        if (trimmed.endsWith('|') && !trimmed.endsWith("\\|")) trimmed = trimmed.dropLast(1)
        val cells = ArrayList<String>()
        val current = StringBuilder()
        var inBackticks = false
        var i = 0
        while (i < trimmed.length) {
            val ch = trimmed[i]
            if (ch == '`') {
                inBackticks = !inBackticks
                current.append(ch)
                i += 1
                continue
            }
            if (!inBackticks && ch == '\\' && i + 1 < trimmed.length && trimmed[i + 1] == '|') {
                current.append("\\|")
                i += 2
                continue
            }
            if (!inBackticks && ch == '|') {
                cells.add(current.toString().trim())
                current.setLength(0)
                i += 1
                continue
            }
            current.append(ch)
            i += 1
        }
        cells.add(current.toString().trim())
        return cells
    }

    private fun parseCalloutHeader(trimmed: String): CalloutHeader? {
        if (!trimmed.startsWith(">")) return null
        var after = trimmed.drop(1).trimStart()
        if (!after.startsWith("[!")) return null
        after = after.drop(2)
        val closeIdx = after.indexOf(']')
        if (closeIdx <= 0) return null
        val kind = after.substring(0, closeIdx).trim().lowercase()
        if (kind.isEmpty() || !kind.all { it.isLetterOrDigit() || it == '-' || it == '_' }) return null
        var rest = after.substring(closeIdx + 1)
        var foldable = false
        var initiallyCollapsed = false
        if (rest.startsWith("-")) {
            foldable = true
            initiallyCollapsed = true
            rest = rest.drop(1)
        } else if (rest.startsWith("+")) {
            foldable = true
            initiallyCollapsed = false
            rest = rest.drop(1)
        }
        val customTitle = rest.trim()
        val title = customTitle.ifEmpty { kind.replaceFirstChar { it.uppercase() } }
        return CalloutHeader(kind, title, foldable, initiallyCollapsed)
    }

    private fun leadingIndentLevel(rawLine: String): Int {
        var spaces = 0
        for (ch in rawLine) {
            when (ch) {
                ' ' -> spaces += 1
                '\t' -> spaces += 2
                else -> break
            }
        }
        return minOf(4, spaces / 2)
    }

    private fun parseChecklistLine(rawLine: String, lineNumber: Int): ParsedTask? {
        val indent = leadingIndentLevel(rawLine)
        var i = 0
        val len = rawLine.length
        while (i < len && (rawLine[i] == ' ' || rawLine[i] == '\t')) i += 1
        if (i >= len) return null
        val ch = rawLine[i]
        when {
            ch == '-' || ch == '*' || ch == '+' -> i += 1
            ch.isDigit() -> {
                while (i < len && rawLine[i].isDigit()) i += 1
                if (i >= len || (rawLine[i] != '.' && rawLine[i] != ')')) return null
                i += 1
            }
            else -> return null
        }
        var sawSpace = false
        while (i < len && (rawLine[i] == ' ' || rawLine[i] == '\t')) {
            sawSpace = true
            i += 1
        }
        if (!sawSpace || i + 2 >= len || rawLine[i] != '[' || rawLine[i + 2] != ']') return null
        val statusChar = rawLine[i + 1]
        i += 3
        var sawPostSpace = false
        while (i < len && (rawLine[i] == ' ' || rawLine[i] == '\t')) {
            sawPostSpace = true
            i += 1
        }
        if (!sawPostSpace) return null
        val text = rawLine.substring(i).trim()
        if (text.isEmpty()) return null
        return ParsedTask(
            line = lineNumber,
            statusChar = statusChar.toString(),
            checked = statusChar == 'x' || statusChar == 'X',
            text = text,
            indentLevel = indent,
        )
    }

    private fun parseBulletLine(rawLine: String): Pair<String, Int>? {
        val indent = leadingIndentLevel(rawLine)
        val trimmed = rawLine.trim()
        if (trimmed.length < 2) return null
        val first = trimmed[0]
        if (first != '-' && first != '*' && first != '+') return null
        if (trimmed[1] != ' ' && trimmed[1] != '\t') return null
        val body = trimmed.drop(2).trim()
        return if (body.isEmpty()) null else body to indent
    }

    private fun parseNumberedLine(rawLine: String): Triple<String, String, Int>? {
        val indent = leadingIndentLevel(rawLine)
        val trimmed = rawLine.trim()
        var i = 0
        while (i < trimmed.length && trimmed[i].isDigit()) i += 1
        if (i == 0 || i + 1 >= trimmed.length) return null
        if (trimmed[i] != '.' && trimmed[i] != ')') return null
        val number = trimmed.substring(0, i)
        if (trimmed[i + 1] != ' ' && trimmed[i + 1] != '\t') return null
        val body = trimmed.substring(i + 2).trim()
        return if (body.isEmpty()) null else Triple(number, body, indent)
    }

    private fun isTagStartChar(ch: Char): Boolean = ch.isLetterOrDigit() || ch == '_' || ch == '-'
    private fun isTagBodyChar(ch: Char): Boolean = ch.isLetterOrDigit() || ch == '_' || ch == '-' || ch == '/'
}

// ---- Request Builders (Existing Server & Hub Endpoints Only) ----

object NativeNotesRequestBuilder {
    private val json = Json { encodeDefaults = false }

    @Serializable
    private data class SearchBody(
        val query: String,
        val vaults: List<String>? = null,
        val limit: Int = 25,
    )

    fun listVaultsRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? = AttentionInboxRequestBuilder.getRequest(
        baseUrlString = baseUrlString,
        path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults",
        cookieHeader = cookieHeader,
    )

    fun vaultTreeRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault/tree",
            cookieHeader = cookieHeader,
        )
    }

    fun vaultIndexNotesRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault/index/notes",
            cookieHeader = cookieHeader,
        )
    }

    fun readNoteRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault/note?path=$encPath",
            cookieHeader = cookieHeader,
        )
    }

    fun toggleTaskRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        line: Int,
        baseVersion: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        if (!NativeNotesPathPolicy.isMarkdownPath(cleanPath) || line < 1 || baseVersion.length < 8) return null
        return AttentionInboxRequestBuilder.toggleDigestTaskRequest(
            baseUrlString = baseUrlString,
            hostId = hostId,
            vaultId = vaultId,
            notePath = cleanPath,
            line = line,
            baseVersion = baseVersion,
            cookieHeader = cookieHeader,
        )
    }

    fun captureRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        target: String = "daily",
        text: String,
        captureId: String,
        attachmentIds: List<String> = emptyList(),
        timeZoneId: String = TimeZone.getDefault().id,
        timezoneOffsetMinutes: Int = TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        if (text.trim().isEmpty() && attachmentIds.isEmpty()) return null
        if (captureId.trim().length < 8) return null
        return CaptureRequestBuilder.noteCaptureRequest(
            baseUrlString = baseUrlString,
            hostId = hostId,
            vaultId = vaultId,
            target = target,
            captureId = captureId,
            text = text,
            title = null,
            attachmentIds = attachmentIds,
            timeZoneId = timeZoneId,
            timezoneOffsetMinutes = timezoneOffsetMinutes,
            cookieHeader = cookieHeader,
        )
    }

    fun searchNotesRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String?,
        query: String,
        limit: Int = 25,
        cookieHeader: String,
    ): HttpRequest? {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return null
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val fullUrl = "$normalized${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/search"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        val body = json.encodeToString(
            SearchBody(
                query = trimmed.take(200),
                vaults = vaultId?.takeIf { it.isNotBlank() }?.let { listOf(it) },
                limit = limit.coerceIn(1, 50),
            ),
        )
        return HttpRequest(
            url = fullUrl,
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = body.toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Service Interface & Concrete Authenticated Client ----

interface NativeNotesService {
    suspend fun fetchVaults(profile: ServerProfile, hostId: String?): List<NativeNoteVault>
    suspend fun fetchVaultTree(profile: ServerProfile, vaultId: String, hostId: String?): NativeVaultTreeSnapshot
    suspend fun readNote(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String?,
        path: String,
        hostId: String?,
    ): NativeNoteDocument

    suspend fun toggleTask(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        line: Int,
        baseVersion: String,
        hostId: String?,
    ): NativeTaskToggleOutcome

    suspend fun captureQuickBullet(
        profile: ServerProfile,
        vaultId: String,
        text: String,
        captureId: String,
        attachmentIds: List<String> = emptyList(),
        hostId: String?,
    ): NativeQuickAppendOutcome

    suspend fun searchNotes(
        profile: ServerProfile,
        vaultId: String,
        query: String,
        hostId: String?,
    ): List<NativeNoteSearchResult>

    // ---- PA-456: File/Folder CRUD, Pin/Star, Trash, Uploads & Vault SSE (Default impls preserve legacy test stubs) ----

    suspend fun createNote(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String?,
        path: String,
        content: String,
        hostId: String?,
    ): NativeNoteDocument = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun createFolder(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        hostId: String?,
    ): String = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun previewRename(
        profile: ServerProfile,
        vaultId: String,
        fromPath: String,
        toPath: String,
        hostId: String?,
    ): NativeRenamePreview = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun executeRename(
        profile: ServerProfile,
        vaultId: String,
        fromPath: String,
        toPath: String,
        updateLinks: Boolean,
        hostId: String?,
    ): NativeRenameResult = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun undoVaultChange(
        profile: ServerProfile,
        vaultId: String,
        changeId: String,
        confirmConflicts: Boolean,
        hostId: String?,
    ): NativeUndoChangeResult = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun deleteEntry(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        baseVersion: String?,
        hostId: String?,
    ): String = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun listTrash(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): List<NativeTrashEntry> = emptyList()

    suspend fun restoreTrash(
        profile: ServerProfile,
        vaultId: String,
        versionId: String,
        path: String?,
        overwrite: Boolean,
        hostId: String?,
    ): NativeTrashRestoreResult = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun purgeTrashItem(
        profile: ServerProfile,
        vaultId: String,
        versionId: String,
        hostId: String?,
    ): NativeTrashPurgeResult = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun emptyTrash(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeTrashPurgeResult = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun setNotePin(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        pinned: Boolean,
        hostId: String?,
    ): Boolean = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun setNoteStar(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        starred: Boolean,
        hostId: String?,
    ): Boolean = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun uploadAttachment(
        profile: ServerProfile,
        vaultId: String,
        fileName: String,
        mimeType: String?,
        notePath: String?,
        bytes: ByteArray,
        hostId: String?,
    ): NativeNoteAttachmentUploadResult = throw NativeNotesError.ServerError(501, "Not implemented.")

    suspend fun subscribeVaultEvents(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        onEvent: (NativeVaultEvent) -> Unit,
    ) {
        delay(60_000L)
    }

    // ---- PA-458: Backlinks, Local Links, Tags Tree, Index Notes, Daily Note & Git Sync ----

    suspend fun fetchBacklinks(
        profile: ServerProfile,
        vaultId: String,
        notePath: String,
        includeUnlinked: Boolean = true,
        hostId: String? = null,
    ): NativeNoteBacklinksSnapshot = NativeNoteBacklinksSnapshot(
        vaultId = vaultId,
        targetPath = notePath,
        targetTitle = NativeNotesPathPolicy.displayTitle(notePath),
        linkedCount = 0,
        linkedFileCount = 0,
        unlinkedCount = 0,
        unlinkedFileCount = 0,
        linked = emptyList(),
        unlinked = emptyList(),
    )

    suspend fun fetchLocalLinks(
        profile: ServerProfile,
        vaultId: String,
        notePath: String,
        hostId: String? = null,
    ): NativeNoteLocalLinksSnapshot = NativeNoteLocalLinksSnapshot(
        vaultId = vaultId,
        targetPath = notePath,
        targetTitle = NativeNotesPathPolicy.displayTitle(notePath),
        incoming = emptyList(),
        outgoing = emptyList(),
    )

    suspend fun fetchVaultTags(
        profile: ServerProfile,
        vaultId: String,
        filterTag: String? = null,
        hostId: String? = null,
    ): NativeVaultTagsSnapshot = NativeVaultTagsSnapshot(
        vaultId = vaultId,
        tags = emptyList(),
        filteredTag = filterTag,
        matchingPaths = emptyList(),
    )

    suspend fun fetchVaultIndexNotes(
        profile: ServerProfile,
        vaultId: String,
        hostId: String? = null,
    ): List<NativeVaultIndexNote> = emptyList()

    suspend fun openPeriodicNote(
        profile: ServerProfile,
        vaultId: String,
        kind: NativePeriodicNoteKind = NativePeriodicNoteKind.DAILY,
        date: String,
        createIfMissing: Boolean = true,
        timeZone: String? = TimeZone.getDefault().id,
        timezoneOffsetMinutes: Int? = TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000,
        hostId: String? = null,
    ): NativePeriodicNoteResult = throw NativeNotesError.ServerError(501, "Periodic notes not implemented.")

    suspend fun fetchVaultSyncStatus(
        profile: ServerProfile,
        vaultId: String,
        hostId: String? = null,
    ): NativeVaultSyncStatus = throw NativeNotesError.ServerError(501, "Git sync not implemented.")

    suspend fun triggerVaultSyncNow(
        profile: ServerProfile,
        vaultId: String,
        hostId: String? = null,
    ): NativeVaultSyncStatus = throw NativeNotesError.ServerError(501, "Git sync trigger not implemented.")

    suspend fun setVaultSyncPaused(
        profile: ServerProfile,
        vaultId: String,
        paused: Boolean,
        hostId: String? = null,
    ): NativeNoteVault = throw NativeNotesError.ServerError(501, "Git sync pause toggle not implemented.")

    suspend fun fetchVaultSyncConflicts(
        profile: ServerProfile,
        vaultId: String,
        hostId: String? = null,
    ): NativeVaultSyncConflictsSnapshot = NativeVaultSyncConflictsSnapshot(
        vaultId = vaultId,
        conflict = null,
        files = emptyList(),
    )
}

@Serializable
private data class NativeMkdirResponseDto(val ok: Boolean = false, val path: String = "")

@Serializable
private data class NativeRenameLinkSampleDto(
    val line: Int = 0,
    val before: String = "",
    val after: String = "",
)

@Serializable
private data class NativeRenameAffectedNoteDto(
    val path: String = "",
    val linkCount: Int = 0,
    val samples: List<NativeRenameLinkSampleDto>? = null,
)

@Serializable
private data class NativeRenamePreviewResponseDto(
    val fromPath: String = "",
    val toPath: String = "",
    val isDir: Boolean = false,
    val movedFileCount: Int = 0,
    val affectedNoteCount: Int = 0,
    val totalLinkUpdates: Int = 0,
    val linkStyle: String? = null,
    val affectedNotes: List<NativeRenameAffectedNoteDto>? = null,
)

@Serializable
private data class NativeRenameExecuteResponseDto(
    val ok: Boolean = false,
    val changeId: String = "",
    val fromPath: String = "",
    val toPath: String = "",
    val isDir: Boolean = false,
    val movedFileCount: Int = 0,
    val updatedNotePaths: List<String>? = null,
    val totalLinkUpdates: Int? = null,
    val linkStyle: String? = null,
    val commitSha: String? = null,
)

@Serializable
private data class NativeUndoConflictDto(
    val relPath: String = "",
    val currentActor: String? = null,
    val changedAt: Long? = null,
    val reason: String? = null,
)

@Serializable
private data class NativeUndoChangeResponseDto(
    val ok: Boolean = false,
    val changeId: String = "",
    val restoredPaths: List<String>? = null,
    val skippedConflicts: List<NativeUndoConflictDto>? = null,
    val commitSha: String? = null,
)

@Serializable
private data class NativeDeleteFileResponseDto(val ok: Boolean = false, val path: String = "")

@Serializable
private data class NativeTrashEntryDto(
    val relPath: String = "",
    val name: String? = null,
    val size: Int? = null,
    val deletedAt: Long? = null,
    val actor: String? = null,
    val chatId: String? = null,
    val chatTitle: String? = null,
    val versionId: String = "",
    val sha256: String? = null,
    val summary: String? = null,
)

@Serializable
private data class NativeTrashListResponseDto(val entries: List<NativeTrashEntryDto> = emptyList())

@Serializable
private data class NativeTrashRestoreVersionDto(val id: String? = null)

@Serializable
private data class NativeTrashRestoreResponseDto(
    val ok: Boolean = false,
    val relPath: String = "",
    val version: NativeTrashRestoreVersionDto? = null,
)

@Serializable
private data class NativeTrashPurgeResponseDto(
    val ok: Boolean = false,
    val deletedFiles: Int? = null,
    val deletedVersions: Int? = null,
    val freedBlobs: Int? = null,
)

@Serializable
private data class NativeSetPinResponseDto(val ok: Boolean = false, val path: String = "", val pinned: Boolean = false)

@Serializable
private data class NativeSetStarResponseDto(val ok: Boolean = false, val path: String = "", val starred: Boolean = false)

@Serializable
private data class NativeAttachmentUploadResponseDto(
    val path: String = "",
    val name: String = "",
    val size: Int? = null,
    val mtimeMs: Double? = null,
    val embedText: String? = null,
)

@Serializable
private data class NativeVaultInfoDto(
    val id: String,
    val name: String,
    val inboxDir: String? = null,
    val pinned: Boolean? = null,
    val isGitRepo: Boolean? = null,
    val gitBranch: String? = null,
    val syncStatus: NativeVaultSyncStatusDto? = null,
)

@Serializable
private data class NativeVaultListDto(val vaults: List<NativeVaultInfoDto> = emptyList())

@Serializable
private data class NativeDocFileEntryDto(
    val path: String,
    val name: String = "",
    val isDir: Boolean = false,
    val size: Int? = null,
    val mtimeMs: Double? = null,
    val kind: String? = null,
    val sha256: String? = null,
    val pinned: Boolean? = null,
    val starred: Boolean? = null,
)

@Serializable
private data class NativeVaultTreeDto(
    val vault: NativeVaultInfoDto,
    val entries: List<NativeDocFileEntryDto> = emptyList(),
    val truncated: Boolean? = null,
)

@Serializable
private data class NativeIndexNoteItemDto(
    val path: String,
    val title: String? = null,
    val aliases: List<String>? = null,
    val tags: List<String>? = null,
    val isMarkdown: Boolean? = null,
    val mtimeMs: Double? = null,
)

@Serializable
private data class NativeIndexNotesDto(val notes: List<NativeIndexNoteItemDto> = emptyList())

@Serializable
private data class NativeNoteDocumentDto(
    val path: String,
    val name: String = "",
    val content: String,
    val version: String,
    val size: Int? = null,
    val mtimeMs: Double? = null,
    val lastActor: String? = null,
    val lastUpdatedAt: Long? = null,
)

@Serializable
private data class NativeToggleTaskResponseDto(
    val ok: Boolean = false,
    val path: String = "",
    val version: String = "",
    val line: Int = 0,
    val statusChar: String = "",
    val recurrenceCreated: Boolean? = null,
)

@Serializable
private data class NativeCaptureResponseDto(
    val ok: Boolean = false,
    val path: String = "",
    val created: Boolean? = null,
    val version: String = "",
    val deduplicated: Boolean? = null,
)

@Serializable
private data class NativeSearchHitDto(
    val vaultId: String,
    val vault: String? = null,
    val path: String,
    val location: String? = null,
    val snippet: String? = null,
    val score: Double? = null,
)

@Serializable
private data class NativeSearchResponseDto(val results: List<NativeSearchHitDto> = emptyList())

@Serializable
private data class NativeApiErrorEnvelopeDto(
    val error: Inner? = null,
) {
    @Serializable
    data class ConflictDetail(
        val currentVersion: String? = null,
        val actorLabel: String? = null,
    )

    @Serializable
    data class Inner(
        val code: String? = null,
        val message: String? = null,
        val conflict: ConflictDetail? = null,
    )
}

class NativeNotesClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val sseTransport: HeadlessHttpTransport? = null,
) : NativeNotesService {
    private val json = Json { ignoreUnknownKeys = true }

    override suspend fun fetchVaults(profile: ServerProfile, hostId: String?): List<NativeNoteVault> {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesRequestBuilder.listVaultsRequest(profile.urlString, hostId, cookie)
            ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val decoded = decodeOrThrow<NativeVaultListDto>(resp.body, "Could not decode vault list.")
        return decoded.vaults.map { dto ->
            NativeNoteVault(
                vaultId = dto.id,
                name = dto.name,
                hostId = hostId,
                inboxDir = dto.inboxDir ?: "inbox",
                pinned = dto.pinned ?: false,
                isGitRepo = dto.isGitRepo ?: false,
                gitBranch = dto.gitBranch,
                syncStatus = dto.syncStatus?.toDomain(),
            )
        }
    }

    override suspend fun fetchVaultTree(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultTreeSnapshot {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesRequestBuilder.vaultTreeRequest(profile.urlString, hostId, vaultId, cookie)
            ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val decoded = decodeOrThrow<NativeVaultTreeDto>(resp.body, "Could not decode vault tree.")

        val entries = decoded.entries.mapNotNull { dto ->
            val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(dto.path) ?: return@mapNotNull null
            NativeVaultTreeEntry(
                path = cleanPath,
                name = dto.name.ifEmpty { NativeNotesPathPolicy.baseName(cleanPath) },
                isDir = dto.isDir,
                size = maxOf(0, dto.size ?: 0),
                mtimeMs = dto.mtimeMs ?: 0.0,
                kind = dto.kind ?: "other",
                sha256 = dto.sha256,
                pinned = dto.pinned ?: false,
                starred = dto.starred ?: false,
            )
        }

        // Best-effort alias & Quick Switcher index fetch (`GET .../index/notes`).
        val aliasesByPath = LinkedHashMap<String, List<String>>()
        val indexNotes = ArrayList<NativeVaultIndexNote>()
        val idxReq = NativeNotesRequestBuilder.vaultIndexNotesRequest(profile.urlString, hostId, vaultId, cookie)
        if (idxReq != null) {
            try {
                val idxResp = perform(idxReq, guard)
                if (idxResp.statusCode in 200..299) {
                    val idxDecoded = json.decodeFromString<NativeIndexNotesDto>(idxResp.body.toString(Charsets.UTF_8))
                    for (item in idxDecoded.notes) {
                        val safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(item.path) ?: continue
                        val aliases = item.aliases?.map { it.trim() }?.filter { it.isNotEmpty() }.orEmpty()
                        if (aliases.isNotEmpty()) {
                            aliasesByPath[safePath] = aliases
                        }
                        val cleanTitle = item.title?.trim()?.takeIf { it.isNotEmpty() }
                            ?: NativeNotesPathPolicy.displayTitle(safePath)
                        val cleanTags = item.tags.orEmpty().mapNotNull(NativeTagTreeBuilder::normalizeTag)
                        indexNotes.add(
                            NativeVaultIndexNote(
                                path = safePath,
                                title = cleanTitle,
                                aliases = aliases,
                                tags = cleanTags,
                                isMarkdown = item.isMarkdown ?: NativeNotesPathPolicy.isMarkdownPath(safePath),
                                mtimeMs = item.mtimeMs ?: 0.0,
                            ),
                        )
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
            }
        }

        val vault = NativeNoteVault(
            vaultId = decoded.vault.id,
            name = decoded.vault.name,
            hostId = hostId,
            inboxDir = decoded.vault.inboxDir ?: "inbox",
            pinned = decoded.vault.pinned ?: false,
            isGitRepo = decoded.vault.isGitRepo ?: false,
            gitBranch = decoded.vault.gitBranch,
            syncStatus = decoded.vault.syncStatus?.toDomain(),
        )
        return NativeVaultTreeSnapshot(
            vault = vault,
            entries = entries,
            aliasesByPath = aliasesByPath,
            indexNotes = indexNotes,
            truncated = decoded.truncated ?: false,
            isOfflineFallback = false,
        )
    }

    override suspend fun readNote(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String?,
        path: String,
        hostId: String?,
    ): NativeNoteDocument {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
            ?: throw NativeNotesError.ForbiddenPath(path)
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesRequestBuilder.readNoteRequest(profile.urlString, hostId, vaultId, cleanPath, cookie)
            ?: throw NativeNotesError.ForbiddenPath(path)
        val resp = perform(req, guard)
        checkStatus(resp)
        val decoded = decodeOrThrow<NativeNoteDocumentDto>(resp.body, "Could not decode note document.")
        return NativeNoteDocument.fromRaw(
            vaultId = vaultId,
            vaultName = vaultName,
            hostId = hostId,
            path = decoded.path,
            name = decoded.name.ifEmpty { NativeNotesPathPolicy.baseName(decoded.path) },
            content = decoded.content,
            version = decoded.version,
            size = decoded.size ?: decoded.content.toByteArray(Charsets.UTF_8).size,
            mtimeMs = decoded.mtimeMs ?: 0.0,
            lastActor = decoded.lastActor,
            lastUpdatedAt = decoded.lastUpdatedAt,
            isOfflineFallback = false,
            truncated = false,
        )
    }

    override suspend fun toggleTask(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        line: Int,
        baseVersion: String,
        hostId: String?,
    ): NativeTaskToggleOutcome {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
        if (cleanPath == null || !NativeNotesPathPolicy.isMarkdownPath(cleanPath)) {
            return NativeTaskToggleOutcome.Failed("Cannot edit tasks in protected or non-Markdown files.")
        }
        return try {
            val (guard, cookie) = authContext(profile)
            val req = NativeNotesRequestBuilder.toggleTaskRequest(
                baseUrlString = profile.urlString,
                hostId = hostId,
                vaultId = vaultId,
                path = cleanPath,
                line = line,
                baseVersion = baseVersion,
                cookieHeader = cookie,
            ) ?: return NativeTaskToggleOutcome.Failed("Could not construct task toggle request.")
            val resp = perform(req, guard)
            if (resp.statusCode == 401 || resp.statusCode == 403) {
                return NativeTaskToggleOutcome.Unauthorized
            }
            if (resp.statusCode == 409) {
                val err = parseErrorEnvelope(resp.body)
                return NativeTaskToggleOutcome.VersionConflict(
                    currentVersion = err?.error?.conflict?.currentVersion,
                    actorLabel = err?.error?.conflict?.actorLabel,
                    message = err?.error?.message ?: "Note changed on the server.",
                )
            }
            if (resp.statusCode !in 200..299) {
                val err = parseErrorEnvelope(resp.body)
                return NativeTaskToggleOutcome.Failed(
                    err?.error?.message ?: "Could not toggle task (HTTP ${resp.statusCode}).",
                )
            }
            val dto = try {
                json.decodeFromString<NativeToggleTaskResponseDto>(resp.body.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                return NativeTaskToggleOutcome.Failed("Unexpected server response for task toggle.")
            }
            if (!dto.ok) {
                return NativeTaskToggleOutcome.Failed("Could not toggle task.")
            }
            NativeTaskToggleOutcome.Toggled(
                line = dto.line,
                checked = dto.statusChar == "x" || dto.statusChar == "X",
                statusChar = dto.statusChar,
                newVersion = dto.version,
                recurrenceCreated = dto.recurrenceCreated ?: false,
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            when (err) {
                NativeNotesError.Unauthorized -> NativeTaskToggleOutcome.Unauthorized
                is NativeNotesError.Offline -> NativeTaskToggleOutcome.Offline(err.userMessage)
                else -> NativeTaskToggleOutcome.Failed(err.userMessage)
            }
        } catch (err: Exception) {
            NativeTaskToggleOutcome.Offline(err.message ?: "Network error.")
        }
    }

    override suspend fun captureQuickBullet(
        profile: ServerProfile,
        vaultId: String,
        text: String,
        captureId: String,
        attachmentIds: List<String>,
        hostId: String?,
    ): NativeQuickAppendOutcome {
        return try {
            val (guard, cookie) = authContext(profile)
            val req = NativeNotesRequestBuilder.captureRequest(
                baseUrlString = profile.urlString,
                hostId = hostId,
                vaultId = vaultId,
                target = "daily",
                text = text,
                captureId = captureId,
                attachmentIds = attachmentIds,
                cookieHeader = cookie,
            ) ?: return NativeQuickAppendOutcome.Failed("Quick note is empty or invalid.")
            val resp = perform(req, guard)
            if (resp.statusCode == 401 || resp.statusCode == 403) {
                return NativeQuickAppendOutcome.Unauthorized
            }
            if (resp.statusCode !in 200..299) {
                val err = parseErrorEnvelope(resp.body)
                val msg = err?.error?.message ?: "Could not append quick note (HTTP ${resp.statusCode})."
                return if (resp.statusCode == 408 || resp.statusCode == 429 || resp.statusCode in 500..599) {
                    NativeQuickAppendOutcome.RetryableFailure(msg)
                } else {
                    NativeQuickAppendOutcome.Failed(msg)
                }
            }
            val dto = try {
                json.decodeFromString<NativeCaptureResponseDto>(resp.body.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                return NativeQuickAppendOutcome.Failed("Unexpected server response for quick capture.")
            }
            if (!dto.ok) {
                return NativeQuickAppendOutcome.Failed("Could not append quick note.")
            }
            NativeQuickAppendOutcome.SavedOnline(
                path = dto.path,
                version = dto.version,
                created = dto.created ?: false,
                deduplicated = dto.deduplicated ?: false,
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            when (err) {
                NativeNotesError.Unauthorized -> NativeQuickAppendOutcome.Unauthorized
                is NativeNotesError.Offline -> NativeQuickAppendOutcome.RetryableFailure(err.userMessage)
                else -> NativeQuickAppendOutcome.Failed(err.userMessage)
            }
        } catch (err: Exception) {
            NativeQuickAppendOutcome.RetryableFailure(err.message ?: "Network error.")
        }
    }

    override suspend fun searchNotes(
        profile: ServerProfile,
        vaultId: String,
        query: String,
        hostId: String?,
    ): List<NativeNoteSearchResult> {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesRequestBuilder.searchNotesRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            query = query,
            cookieHeader = cookie,
        ) ?: return emptyList()
        val resp = perform(req, guard)
        checkStatus(resp)
        val decoded = try {
            json.decodeFromString<NativeSearchResponseDto>(resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            return emptyList()
        }
        return decoded.results.mapNotNull { hit ->
            val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(hit.path) ?: return@mapNotNull null
            NativeNoteSearchResult(
                vaultId = hit.vaultId,
                vaultName = hit.vault,
                hostId = hostId,
                path = cleanPath,
                title = NativeNotesPathPolicy.displayTitle(cleanPath),
                snippet = hit.snippet.orEmpty(),
                location = hit.location,
                score = hit.score ?: 0.5,
                isOffline = false,
            )
        }
    }

    override suspend fun createNote(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String?,
        path: String,
        content: String,
        hostId: String?,
    ): NativeNoteDocument {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
            ?: throw NativeNotesError.ForbiddenPath(path)
        if (!NativeNotesPathPolicy.isMarkdownPath(cleanPath)) {
            throw NativeNotesError.ForbiddenPath(path)
        }
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.createNoteRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            path = cleanPath,
            content = content,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(path)
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeNoteDocumentDto>(resp.body, "Could not decode created note.")
        return NativeNoteDocument.fromRaw(
            vaultId = vaultId,
            vaultName = vaultName,
            hostId = hostId,
            path = dto.path,
            name = dto.name.ifEmpty { NativeNotesPathPolicy.baseName(dto.path) },
            content = dto.content,
            version = dto.version,
            size = dto.size ?: dto.content.toByteArray(Charsets.UTF_8).size,
            mtimeMs = dto.mtimeMs ?: System.currentTimeMillis().toDouble(),
            lastActor = dto.lastActor,
            lastUpdatedAt = dto.lastUpdatedAt,
            isOfflineFallback = false,
            truncated = false,
        )
    }

    override suspend fun createFolder(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        hostId: String?,
    ): String {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
            ?: throw NativeNotesError.ForbiddenPath(path)
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.createFolderRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            path = cleanPath,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(path)
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeMkdirResponseDto>(resp.body, "Could not decode create-folder response.")
        if (!dto.ok) throw NativeNotesError.DecodingError("Folder creation did not report ok.")
        return dto.path.ifEmpty { cleanPath }
    }

    override suspend fun previewRename(
        profile: ServerProfile,
        vaultId: String,
        fromPath: String,
        toPath: String,
        hostId: String?,
    ): NativeRenamePreview {
        val cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath)
            ?: throw NativeNotesError.ForbiddenPath(fromPath)
        val cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath)
            ?: throw NativeNotesError.ForbiddenPath(toPath)
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.previewRenameRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            fromPath = cleanFrom,
            toPath = cleanTo,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(toPath)
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeRenamePreviewResponseDto>(resp.body, "Could not decode rename preview.")
        return NativeRenamePreview(
            fromPath = dto.fromPath,
            toPath = dto.toPath,
            isDir = dto.isDir,
            movedFileCount = maxOf(0, dto.movedFileCount),
            affectedNoteCount = maxOf(0, dto.affectedNoteCount),
            totalLinkUpdates = maxOf(0, dto.totalLinkUpdates),
            linkStyle = dto.linkStyle ?: "wikilink",
            affectedNotes = dto.affectedNotes.orEmpty().map { note ->
                NativeRenameAffectedNote(
                    path = note.path,
                    linkCount = maxOf(0, note.linkCount),
                    samples = note.samples.orEmpty().map {
                        NativeRenameLinkSample(it.line, it.before, it.after)
                    },
                )
            },
        )
    }

    override suspend fun executeRename(
        profile: ServerProfile,
        vaultId: String,
        fromPath: String,
        toPath: String,
        updateLinks: Boolean,
        hostId: String?,
    ): NativeRenameResult {
        val cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath)
            ?: throw NativeNotesError.ForbiddenPath(fromPath)
        val cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath)
            ?: throw NativeNotesError.ForbiddenPath(toPath)
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.executeRenameRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            fromPath = cleanFrom,
            toPath = cleanTo,
            updateLinks = updateLinks,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(toPath)
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeRenameExecuteResponseDto>(resp.body, "Could not decode rename result.")
        if (!dto.ok) throw NativeNotesError.DecodingError("Rename did not report ok.")
        return NativeRenameResult(
            changeId = dto.changeId,
            fromPath = dto.fromPath,
            toPath = dto.toPath,
            isDir = dto.isDir,
            movedFileCount = maxOf(0, dto.movedFileCount),
            updatedNotePaths = dto.updatedNotePaths.orEmpty(),
            totalLinkUpdates = maxOf(0, dto.totalLinkUpdates ?: 0),
            linkStyle = dto.linkStyle ?: "wikilink",
            commitSha = dto.commitSha,
        )
    }

    override suspend fun undoVaultChange(
        profile: ServerProfile,
        vaultId: String,
        changeId: String,
        confirmConflicts: Boolean,
        hostId: String?,
    ): NativeUndoChangeResult {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.undoVaultChangeRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            changeId = changeId,
            confirmConflicts = confirmConflicts,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeUndoChangeResponseDto>(resp.body, "Could not decode undo result.")
        return NativeUndoChangeResult(
            ok = dto.ok,
            changeId = dto.changeId.ifEmpty { changeId },
            restoredPaths = dto.restoredPaths.orEmpty(),
            skippedConflicts = dto.skippedConflicts.orEmpty().map {
                NativeUndoConflict(
                    relPath = it.relPath,
                    currentActor = it.currentActor ?: "another client",
                    changedAt = it.changedAt ?: 0L,
                    reason = it.reason ?: "Modified after rename.",
                )
            },
            commitSha = dto.commitSha,
        )
    }

    override suspend fun deleteEntry(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        baseVersion: String?,
        hostId: String?,
    ): String {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
            ?: throw NativeNotesError.ForbiddenPath(path)
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.deleteFileRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            path = cleanPath,
            baseVersion = baseVersion,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(path)
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeDeleteFileResponseDto>(resp.body, "Could not decode delete response.")
        if (!dto.ok) throw NativeNotesError.DecodingError("Delete did not report ok.")
        return dto.path.ifEmpty { cleanPath }
    }

    override suspend fun listTrash(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): List<NativeTrashEntry> {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.listTrashRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeTrashListResponseDto>(resp.body, "Could not decode trash list.")
        return dto.entries.mapNotNull { item ->
            val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(item.relPath) ?: return@mapNotNull null
            NativeTrashEntry(
                versionId = item.versionId,
                relPath = cleanPath,
                name = item.name?.takeIf { it.isNotBlank() } ?: NativeNotesPathPolicy.baseName(cleanPath),
                size = maxOf(0, item.size ?: 0),
                deletedAt = item.deletedAt ?: 0L,
                actor = item.actor ?: "user",
                chatId = item.chatId,
                chatTitle = item.chatTitle,
                sha256 = item.sha256.orEmpty(),
                summary = item.summary.orEmpty(),
            )
        }
    }

    override suspend fun restoreTrash(
        profile: ServerProfile,
        vaultId: String,
        versionId: String,
        path: String?,
        overwrite: Boolean,
        hostId: String?,
    ): NativeTrashRestoreResult {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.restoreTrashRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            versionId = versionId,
            path = path,
            overwrite = overwrite,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeTrashRestoreResponseDto>(resp.body, "Could not decode trash restore response.")
        if (!dto.ok) throw NativeNotesError.DecodingError("Trash restore did not report ok.")
        return NativeTrashRestoreResult(
            ok = dto.ok,
            relPath = dto.relPath,
            versionId = dto.version?.id,
        )
    }

    override suspend fun purgeTrashItem(
        profile: ServerProfile,
        vaultId: String,
        versionId: String,
        hostId: String?,
    ): NativeTrashPurgeResult {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.purgeTrashItemRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            versionId = versionId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeTrashPurgeResponseDto>(resp.body, "Could not decode trash purge response.")
        if (!dto.ok) throw NativeNotesError.DecodingError("Trash purge did not report ok.")
        return NativeTrashPurgeResult(
            ok = dto.ok,
            deletedFiles = dto.deletedFiles ?: 0,
            deletedVersions = dto.deletedVersions ?: 0,
            freedBlobs = dto.freedBlobs ?: 0,
        )
    }

    override suspend fun emptyTrash(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeTrashPurgeResult {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.emptyTrashRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeTrashPurgeResponseDto>(resp.body, "Could not decode empty-trash response.")
        if (!dto.ok) throw NativeNotesError.DecodingError("Empty trash did not report ok.")
        return NativeTrashPurgeResult(
            ok = dto.ok,
            deletedFiles = dto.deletedFiles ?: 0,
            deletedVersions = dto.deletedVersions ?: 0,
            freedBlobs = dto.freedBlobs ?: 0,
        )
    }

    override suspend fun setNotePin(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        pinned: Boolean,
        hostId: String?,
    ): Boolean {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
            ?: throw NativeNotesError.ForbiddenPath(path)
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.setNotePinRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            path = cleanPath,
            pinned = pinned,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(path)
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeSetPinResponseDto>(resp.body, "Could not decode pin response.")
        if (!dto.ok) throw NativeNotesError.DecodingError("Pin request did not report ok.")
        return dto.pinned
    }

    override suspend fun setNoteStar(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        starred: Boolean,
        hostId: String?,
    ): Boolean {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
            ?: throw NativeNotesError.ForbiddenPath(path)
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.setNoteStarRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            path = cleanPath,
            starred = starred,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(path)
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeSetStarResponseDto>(resp.body, "Could not decode star response.")
        if (!dto.ok) throw NativeNotesError.DecodingError("Star request did not report ok.")
        return dto.starred
    }

    override suspend fun uploadAttachment(
        profile: ServerProfile,
        vaultId: String,
        fileName: String,
        mimeType: String?,
        notePath: String?,
        bytes: ByteArray,
        hostId: String?,
    ): NativeNoteAttachmentUploadResult {
        if (bytes.isEmpty()) {
            throw NativeNotesError.ServerError(400, "Selected file is empty.")
        }
        if (bytes.size > NativeNotesAttachmentLimits.MAX_ATTACHMENT_UPLOAD_BYTES) {
            throw NativeNotesError.ServerError(413, "Attachment exceeds the 20 MB upload limit.")
        }
        if (!notePath.isNullOrBlank() && NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) == null) {
            throw NativeNotesError.ForbiddenPath(notePath)
        }
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.uploadAttachmentRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            fileName = fileName,
            mimeType = mimeType,
            notePath = notePath,
            bytes = bytes,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ServerError(400, "Invalid attachment upload request.")
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeAttachmentUploadResponseDto>(resp.body, "Could not decode attachment upload response.")
        return NativeNoteAttachmentUploadResult(
            path = dto.path,
            name = dto.name,
            size = dto.size ?: bytes.size,
            mtimeMs = dto.mtimeMs ?: System.currentTimeMillis().toDouble(),
            embedText = dto.embedText ?: "![[${dto.name}]]",
        )
    }

    override suspend fun subscribeVaultEvents(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        onEvent: (NativeVaultEvent) -> Unit,
    ) {
        val streamClient = sseTransport ?: throw NativeNotesError.Offline("Streaming SSE transport unavailable.")
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesLifecycleRequestBuilder.vaultEventsRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val parser = NativeVaultSSEParser()
        val parserLock = Any()
        val statusCode = try {
            streamClient.streamSse(
                request = req,
                originGuard = guard,
                maxBytes = 16 * 1024 * 1024,
                onLine = { line ->
                    val ev = synchronized(parserLock) { parser.feedLine(line) }
                    if (ev != null) onEvent(ev)
                    true
                },
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: HeadlessClientError) {
            when (err) {
                HeadlessClientError.SignedOut -> throw NativeNotesError.Unauthorized
                HeadlessClientError.CrossOriginRedirectRefused -> throw NativeNotesError.CrossOriginRedirectRefused
                is HeadlessClientError.ServerError -> throw NativeNotesError.ServerError(err.statusCode, err.detail)
                else -> throw NativeNotesError.Offline(err.userMessage)
            }
        } catch (_: SameOriginRedirectException) {
            throw NativeNotesError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            throw NativeNotesError.Offline(err.message ?: "SSE connection interrupted.")
        }
        val trailing = synchronized(parserLock) { parser.flush() }
        if (trailing != null) onEvent(trailing)
        if (statusCode == 401 || statusCode == 403) throw NativeNotesError.Unauthorized
        if (statusCode == 404) throw NativeNotesError.ServerError(404, "Vault not found.")
        if (statusCode !in 200..299) {
            throw NativeNotesError.ServerError(statusCode, "SSE stream closed (HTTP $statusCode).")
        }
    }

    // ---- PA-458: Backlinks, Local Links, Tags Tree, Index Notes, Daily Note & Git Sync ----

    override suspend fun fetchBacklinks(
        profile: ServerProfile,
        vaultId: String,
        notePath: String,
        includeUnlinked: Boolean,
        hostId: String?,
    ): NativeNoteBacklinksSnapshot {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath)
            ?: throw NativeNotesError.ForbiddenPath(notePath)
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesPKMRequestBuilder.backlinksRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            notePath = cleanPath,
            includeUnlinked = includeUnlinked,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(notePath)
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeBacklinksResponseDto>(resp.body, "Could not decode backlinks response.")
        val linked = dto.linked.orEmpty().mapNotNull { group ->
            val safeSource = NativeNotesPathPolicy.normalizeSafeVaultPath(group.sourcePath) ?: return@mapNotNull null
            val matches = group.matches.orEmpty().mapIndexed { idx, m ->
                val start = maxOf(0, m.matchStart ?: 0)
                NativeNoteBacklinkMatch(
                    line = maxOf(1, m.line ?: 1),
                    context = m.context.orEmpty(),
                    matchStart = start,
                    matchEnd = maxOf(start, m.matchEnd ?: start),
                    rawText = m.rawText.orEmpty(),
                    syntax = NativeNoteBacklinkSyntax.fromWire(m.syntax),
                    isEmbed = m.isEmbed ?: false,
                    heading = m.heading,
                    blockRef = m.blockRef,
                    displayText = m.displayText,
                    occurrenceIndex = idx,
                )
            }
            NativeNoteBacklinkFileGroup(
                sourcePath = safeSource,
                sourceTitle = group.sourceTitle?.takeIf { it.isNotBlank() }
                    ?: NativeNotesPathPolicy.displayTitle(safeSource),
                sourceVersion = group.sourceVersion.orEmpty(),
                matches = matches,
            )
        }
        val unlinked = dto.unlinked.orEmpty().mapNotNull { group ->
            val safeSource = NativeNotesPathPolicy.normalizeSafeVaultPath(group.sourcePath) ?: return@mapNotNull null
            val matches = group.matches.orEmpty().mapIndexed { idx, m ->
                val start = maxOf(0, m.matchStart ?: 0)
                NativeNoteUnlinkedMentionMatch(
                    line = maxOf(1, m.line ?: 1),
                    context = m.context.orEmpty(),
                    matchStart = start,
                    matchEnd = maxOf(start, m.matchEnd ?: start),
                    matchedText = m.matchedText.orEmpty(),
                    matchedTerm = m.matchedTerm.orEmpty(),
                    occurrenceIndex = idx,
                )
            }
            NativeNoteUnlinkedMentionFileGroup(
                sourcePath = safeSource,
                sourceTitle = group.sourceTitle?.takeIf { it.isNotBlank() }
                    ?: NativeNotesPathPolicy.displayTitle(safeSource),
                sourceVersion = group.sourceVersion.orEmpty(),
                matches = matches,
            )
        }
        return NativeNoteBacklinksSnapshot(
            vaultId = dto.vaultId ?: vaultId,
            targetPath = dto.targetPath ?: cleanPath,
            targetTitle = dto.targetTitle ?: NativeNotesPathPolicy.displayTitle(cleanPath),
            aliases = dto.aliases.orEmpty(),
            linkedCount = maxOf(0, dto.linkedCount ?: linked.sumOf { it.matches.size }),
            linkedFileCount = maxOf(0, dto.linkedFileCount ?: linked.size),
            unlinkedCount = maxOf(0, dto.unlinkedCount ?: unlinked.sumOf { it.matches.size }),
            unlinkedFileCount = maxOf(0, dto.unlinkedFileCount ?: unlinked.size),
            linked = linked,
            unlinked = unlinked,
        )
    }

    override suspend fun fetchLocalLinks(
        profile: ServerProfile,
        vaultId: String,
        notePath: String,
        hostId: String?,
    ): NativeNoteLocalLinksSnapshot {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath)
            ?: throw NativeNotesError.ForbiddenPath(notePath)
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesPKMRequestBuilder.localLinksRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            notePath = cleanPath,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(notePath)
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeLocalLinksResponseDto>(resp.body, "Could not decode local links response.")
        val incoming = dto.incoming.orEmpty().mapNotNull { n ->
            val safe = NativeNotesPathPolicy.normalizeSafeVaultPath(n.path) ?: return@mapNotNull null
            NativeNoteLocalLinkNode(
                path = safe,
                title = n.title?.takeIf { it.isNotBlank() } ?: NativeNotesPathPolicy.displayTitle(safe),
                count = maxOf(1, n.count ?: 1),
            )
        }
        val outgoing = dto.outgoing.orEmpty().mapNotNull { n ->
            val safe = NativeNotesPathPolicy.normalizeSafeVaultPath(n.path) ?: return@mapNotNull null
            NativeNoteLocalLinkNode(
                path = safe,
                title = n.title?.takeIf { it.isNotBlank() } ?: NativeNotesPathPolicy.displayTitle(safe),
                count = maxOf(1, n.count ?: 1),
            )
        }
        return NativeNoteLocalLinksSnapshot(
            vaultId = dto.vaultId ?: vaultId,
            targetPath = dto.targetPath ?: cleanPath,
            targetTitle = dto.targetTitle ?: NativeNotesPathPolicy.displayTitle(cleanPath),
            incoming = incoming,
            outgoing = outgoing,
        )
    }

    override suspend fun fetchVaultTags(
        profile: ServerProfile,
        vaultId: String,
        filterTag: String?,
        hostId: String?,
    ): NativeVaultTagsSnapshot {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesPKMRequestBuilder.tagsRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            filterTag = filterTag,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeVaultTagsResponseDto>(resp.body, "Could not decode vault tags response.")
        val tags = dto.tags.orEmpty().mapNotNull { item ->
            val clean = NativeTagTreeBuilder.normalizeTag(item.tag) ?: return@mapNotNull null
            NativeVaultTagItem(
                tag = clean,
                count = maxOf(0, item.count ?: 0),
                directCount = maxOf(0, item.directCount ?: 0),
                occurrenceCount = maxOf(0, item.occurrenceCount ?: 0),
            )
        }
        val matchingPaths = dto.matchingPaths.orEmpty().mapNotNull(NativeNotesPathPolicy::normalizeSafeVaultPath)
        return NativeVaultTagsSnapshot(
            vaultId = dto.vaultId ?: vaultId,
            tags = tags,
            filteredTag = dto.filteredTag?.let(NativeTagTreeBuilder::normalizeTag),
            matchingPaths = matchingPaths,
        )
    }

    override suspend fun fetchVaultIndexNotes(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): List<NativeVaultIndexNote> {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesPKMRequestBuilder.indexNotesRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeIndexNotesDto>(resp.body, "Could not decode vault index notes.")
        return dto.notes.mapNotNull { item ->
            val safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(item.path) ?: return@mapNotNull null
            val cleanTitle = item.title?.trim()?.takeIf { it.isNotEmpty() }
                ?: NativeNotesPathPolicy.displayTitle(safePath)
            val cleanAliases = item.aliases.orEmpty().map { it.trim() }.filter { it.isNotEmpty() }
            val cleanTags = item.tags.orEmpty().mapNotNull(NativeTagTreeBuilder::normalizeTag)
            NativeVaultIndexNote(
                path = safePath,
                title = cleanTitle,
                aliases = cleanAliases,
                tags = cleanTags,
                isMarkdown = item.isMarkdown ?: NativeNotesPathPolicy.isMarkdownPath(safePath),
                mtimeMs = item.mtimeMs ?: 0.0,
            )
        }
    }

    override suspend fun openPeriodicNote(
        profile: ServerProfile,
        vaultId: String,
        kind: NativePeriodicNoteKind,
        date: String,
        createIfMissing: Boolean,
        timeZone: String?,
        timezoneOffsetMinutes: Int?,
        hostId: String?,
    ): NativePeriodicNoteResult {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesPKMRequestBuilder.openPeriodicNoteRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            kind = kind,
            date = date,
            createIfMissing = createIfMissing,
            timeZone = timeZone,
            timezoneOffsetMinutes = timezoneOffsetMinutes,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativePeriodicNoteResponseDto>(resp.body, "Could not decode periodic note response.")
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(dto.path)
            ?: throw NativeNotesError.ForbiddenPath(dto.path)
        return NativePeriodicNoteResult(
            kind = NativePeriodicNoteKind.fromWire(dto.kind ?: kind.wire),
            date = dto.date ?: date,
            path = cleanPath,
            exists = dto.exists ?: true,
            created = dto.created ?: false,
            createdFromTemplate = dto.createdFromTemplate ?: false,
            version = dto.version,
        )
    }

    override suspend fun fetchVaultSyncStatus(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultSyncStatus {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesPKMRequestBuilder.syncStatusRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeVaultSyncStatusDto>(resp.body, "Could not decode git sync status.")
        return dto.toDomain()
    }

    override suspend fun triggerVaultSyncNow(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultSyncStatus {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesPKMRequestBuilder.triggerSyncRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeTriggerSyncResponseDto>(resp.body, "Could not decode git sync trigger response.")
        return dto.syncStatus.toDomain()
    }

    override suspend fun setVaultSyncPaused(
        profile: ServerProfile,
        vaultId: String,
        paused: Boolean,
        hostId: String?,
    ): NativeNoteVault {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesPKMRequestBuilder.updateSyncPausedRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            syncPaused = paused,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeVaultInfoDto>(resp.body, "Could not decode updated vault info.")
        return NativeNoteVault(
            vaultId = dto.id,
            name = dto.name,
            hostId = hostId,
            inboxDir = dto.inboxDir ?: "inbox",
            pinned = dto.pinned ?: false,
            isGitRepo = dto.isGitRepo ?: false,
            gitBranch = dto.gitBranch,
            syncStatus = dto.syncStatus?.toDomain(),
            isOfflineFallback = false,
        )
    }

    override suspend fun fetchVaultSyncConflicts(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultSyncConflictsSnapshot {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesPKMRequestBuilder.syncConflictsRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val dto = decodeOrThrow<NativeVaultSyncConflictsResponseDto>(resp.body, "Could not decode git sync conflicts.")
        val files = dto.files.orEmpty().mapNotNull { f ->
            val safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(f.path) ?: return@mapNotNull null
            NativeVaultSyncConflictFileDetail(
                path = safePath,
                localStatus = NativeVaultSyncConflictFileStatus.fromWire(f.localStatus),
                remoteStatus = NativeVaultSyncConflictFileStatus.fromWire(f.remoteStatus),
                isBinary = f.isBinary ?: false,
                truncated = f.truncated ?: false,
            )
        }
        return NativeVaultSyncConflictsSnapshot(
            vaultId = dto.vaultId ?: vaultId,
            conflict = dto.conflict?.toDomain(),
            files = files,
        )
    }

    private fun authContext(profile: ServerProfile): Pair<OriginGuard, String> {
        val origin = profile.origin ?: throw NativeNotesError.NotConfigured
        val guard = OriginGuard.fromUrlString(profile.urlString) ?: throw NativeNotesError.NotConfigured
        val cookie = cookieHeaderProvider(origin)?.takeIf { it.isNotBlank() }
            ?: throw NativeNotesError.Unauthorized
        return guard to cookie
    }

    private suspend fun perform(request: HttpRequest, guard: OriginGuard): HttpResponse {
        if (!guard.isSameOriginNavigation(request.url)) {
            throw NativeNotesError.CrossOriginRedirectRefused
        }
        return try {
            transport.execute(request)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            throw NativeNotesError.CrossOriginRedirectRefused
        } catch (e: SocketTimeoutException) {
            throw NativeNotesError.Offline(e.message ?: "Request timed out.")
        } catch (e: UnknownHostException) {
            throw NativeNotesError.Offline(e.message ?: "Server host could not be resolved.")
        } catch (e: IOException) {
            throw NativeNotesError.Offline(e.message ?: "Network connection unavailable.")
        } catch (e: Exception) {
            throw NativeNotesError.Offline(e.message ?: "Network error.")
        }
    }

    private fun checkStatus(resp: HttpResponse) {
        if (resp.statusCode == 401 || resp.statusCode == 403) {
            throw NativeNotesError.Unauthorized
        }
        if (resp.statusCode !in 200..299) {
            val err = parseErrorEnvelope(resp.body)
            val msg = err?.error?.message ?: "Server returned HTTP ${resp.statusCode}."
            if (resp.statusCode == 409) {
                throw NativeNotesError.VersionConflict(
                    currentVersion = err?.error?.conflict?.currentVersion,
                    actorLabel = err?.error?.conflict?.actorLabel,
                    detail = msg,
                )
            }
            throw NativeNotesError.ServerError(resp.statusCode, msg)
        }
    }

    private fun parseErrorEnvelope(body: ByteArray): NativeApiErrorEnvelopeDto? = try {
        json.decodeFromString<NativeApiErrorEnvelopeDto>(body.toString(Charsets.UTF_8))
    } catch (_: Exception) {
        null
    }

    private inline fun <reified T> decodeOrThrow(body: ByteArray, message: String): T = try {
        json.decodeFromString<T>(body.toString(Charsets.UTF_8))
    } catch (_: Exception) {
        throw NativeNotesError.DecodingError(message)
    }
}

// ---- Strictly Memory-Only Native Notes Browser & Reader Store ----

data class NativeNotesUiState(
    val activeVault: NativeNoteVault? = null,
    val entries: List<NativeVaultTreeEntry> = emptyList(),
    val treeNodes: List<NativeVaultTreeNode> = emptyList(),
    val aliasesByPath: Map<String, List<String>> = emptyMap(),
    val activeDocument: NativeNoteDocument? = null,
    val navHistory: NativeNoteNavHistory = NativeNoteNavHistory.EMPTY,
    val navigationBackstack: List<String> = emptyList(),
    val navigationForwardStack: List<String> = emptyList(),
    val activeHeadingAnchor: String? = null,
    /** Strictly memory-only cache of pre-fetched Markdown bodies for nested `![[Other Note]]` embeds (`PA-457`). */
    val embeddedNoteContents: Map<String, String> = emptyMap(),
    val failedEmbeddedNotePaths: Set<String> = emptySet(),
    val searchQuery: String = "",
    val onlineSearchResults: List<NativeNoteSearchResult> = emptyList(),
    val isSearchingOnline: Boolean = false,
    val quickAppendDraft: String = "",
    val isAppendingQuickNote: Boolean = false,
    val inFlightCheckboxLines: Set<Int> = emptySet(),
    val isLoadingTree: Boolean = false,
    val isLoadingNote: Boolean = false,
    val isOfflineMode: Boolean = false,
    val isTreeTruncated: Boolean = false,
    val conflictBannerMessage: String? = null,
    val statusBannerMessage: String? = null,
    val errorMessage: String? = null,
    val isLocked: Boolean = false,
    val isAuthenticated: Boolean = true,
    /**
     * Monotonic counter incremented when an external launcher (e.g. Global Search, `PA-411`)
     * requests opening a note so repeated taps on the exact same `initialNotePath` cleanly
     * reopen the note in `NativeNotesBrowserScreen`. Reset to `0` on lock/logout/clear.
     */
    val openNoteRequestNonce: Long = 0L,
    // PA-456: File/Folder CRUD, Pin/Star Filter, Trash, Uploads & Vault SSE (all strictly memory-only)
    val treeFilter: NativeVaultTreeFilter = NativeVaultTreeFilter.ALL,
    val isMutatingVault: Boolean = false,
    val undoToast: NativeVaultUndoToast? = null,
    val trashEntries: List<NativeTrashEntry> = emptyList(),
    val isLoadingTrash: Boolean = false,
    val trashErrorMessage: String? = null,
    val isUploadingAttachment: Boolean = false,
    val sseState: NativeVaultSSEState = NativeVaultSSEState.Disconnected,
    val remoteUpdateNotice: NativeRemoteNoteUpdateNotice? = null,
    val isLoadingRemoteCompare: Boolean = false,
    // PA-458: Backlinks, Tags Tree, Quick Switcher, Daily Note & Git Sync (all strictly memory-only)
    val sidebarMode: NativeNotesSidebarMode = NativeNotesSidebarMode.FILES,
    val backlinksSnapshot: NativeNoteBacklinksSnapshot? = null,
    val localLinksSnapshot: NativeNoteLocalLinksSnapshot? = null,
    val isLoadingBacklinks: Boolean = false,
    val backlinksErrorMessage: String? = null,
    val activeScrollTargetLine: Int? = null,
    val scrollTargetNonce: Long = 0L,
    val vaultTags: List<NativeVaultTagItem> = emptyList(),
    val tagFilterQuery: String = "",
    val tagSortMode: NativeTagSortMode = NativeTagSortMode.COUNT,
    val selectedTagFilter: String? = null,
    val selectedTagMatchingPaths: List<String> = emptyList(),
    val isLoadingTags: Boolean = false,
    val isLoadingTagMatches: Boolean = false,
    val tagsErrorMessage: String? = null,
    val vaultIndexNotes: List<NativeVaultIndexNote> = emptyList(),
    val isLoadingIndexNotes: Boolean = false,
    val recentNotePaths: List<String> = emptyList(),
    val isOpeningDailyNote: Boolean = false,
    val syncStatus: NativeVaultSyncStatus? = null,
    val syncConflicts: NativeVaultSyncConflictsSnapshot? = null,
    val isLoadingSyncStatus: Boolean = false,
    val isSyncingVault: Boolean = false,
    val isUpdatingSyncPause: Boolean = false,
    val isLoadingSyncConflicts: Boolean = false,
    val syncActionError: String? = null,
) {
    val starredCount: Int
        get() = if (isLocked) 0 else entries.count { !it.isDir && it.starred }

    val pinnedCount: Int
        get() = if (isLocked) 0 else entries.count { !it.isDir && it.pinned }

    val filteredTreeNodes: List<NativeVaultTreeNode>
        get() = if (isLocked) emptyList() else NativeVaultTreeBuilder.filteredNodes(entries, treeNodes, treeFilter)

    val builtTagTree: List<NativeTagTreeNode>
        get() = if (isLocked) emptyList() else NativeTagTreeBuilder.buildTree(vaultTags, tagSortMode)

    val filteredTagTree: List<NativeTagTreeNode>
        get() = if (isLocked) emptyList() else NativeTagTreeBuilder.filterTree(builtTagTree, tagFilterQuery)

    val effectiveQuickSwitcherNotes: List<NativeVaultIndexNote>
        get() = when {
            isLocked -> emptyList()
            vaultIndexNotes.isNotEmpty() -> vaultIndexNotes
            else -> NativeNotesFuzzyMatcher.syntheticIndexNotes(entries, aliasesByPath)
        }
    /** Instant local filtering over vault tree entries + aliases (zero network wait). */
    val localFilteredResults: List<NativeNoteSearchResult>
        get() {
            if (isLocked) return emptyList()
            val q = searchQuery.trim().lowercase()
            val vault = activeVault ?: return emptyList()
            if (q.isEmpty()) return emptyList()
            return entries.asSequence()
                .filter { !it.isDir }
                .mapNotNull { entry ->
                    val title = entry.displayTitle
                    val titleLower = title.lowercase()
                    val pathLower = entry.path.lowercase()
                    val aliasMatch = aliasesByPath[entry.path]?.any { it.lowercase().contains(q) } == true
                    if (!titleLower.contains(q) && !pathLower.contains(q) && !aliasMatch) {
                        return@mapNotNull null
                    }
                    val score = when {
                        titleLower == q -> 1.0
                        titleLower.startsWith(q) -> 0.9
                        else -> 0.7
                    }
                    NativeNoteSearchResult(
                        vaultId = vault.vaultId,
                        vaultName = vault.name,
                        hostId = vault.hostId,
                        path = entry.path,
                        title = title,
                        snippet = NativeNotesPathPolicy.parentDir(entry.path),
                        score = score,
                        isOffline = isOfflineMode,
                    )
                }
                .sortedWith(
                    compareByDescending<NativeNoteSearchResult> { it.score }
                        .thenBy { it.title.lowercase() },
                )
                .toList()
        }

    /** Merged instant local + online full-text search results deduplicated by note path. */
    val mergedSearchResults: List<NativeNoteSearchResult>
        get() {
            if (isLocked) return emptyList()
            val seen = HashSet<String>()
            val merged = ArrayList<NativeNoteSearchResult>()
            for (item in localFilteredResults) {
                if (seen.add(item.path)) merged.add(item)
            }
            for (item in onlineSearchResults) {
                if (seen.add(item.path)) merged.add(item)
            }
            return merged
        }

    val canNavigateBack: Boolean
        get() = navHistory.canGoBack

    val canNavigateForward: Boolean
        get() = navHistory.canGoForward
}

/**
 * Thread-safe, strictly memory-only `StateFlow` store powering `NativeNotesBrowserScreen`
 * and `NativeNoteReaderScreen` (`PA-409`, mirroring iOS PA-396).
 *
 * Security & privacy invariants:
 * - **Strictly memory-only by default**: writes to [offlineCache] ONLY when PA-379's opt-in
 *   **Cache Recent Notes Offline** toggle (`offlineCache?.isEnabled == true`) is explicitly ON,
 *   unlocked, and authenticated.
 * - **Immediate wipe**: clears every in-memory buffer and increments `stateGeneration` on
 *   App Lock, logout, server switch, or server delete so stale in-flight async responses
 *   can never repopulate state.
 * - **`.obsidian/` no-write/no-read**: strictly blocks `.obsidian/`, `.git/`, etc.
 */
class NativeNotesBrowserStore(
    private val service: NativeNotesService,
    private val offlineCache: OfflineNotesCache? = null,
    initialLocked: Boolean = false,
    private val scope: CoroutineScope? = null,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeNotesUiState(isLocked = initialLocked))
    val state: StateFlow<NativeNotesUiState> = _state.asStateFlow()
    val currentState: NativeNotesUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    @Volatile
    var isActiveNoteDirtyProvider: ((vaultId: String, hostId: String?, path: String) -> Boolean)? = null

    @Volatile
    var onCleanActiveNoteReloaded: ((NativeNoteDocument) -> Unit)? = null

    @Volatile
    var onRemotePathRenamed: ((vaultId: String, hostId: String?, fromPath: String, toPath: String) -> Unit)? = null

    @Volatile
    var onRemotePathDeleted: ((vaultId: String, hostId: String?, deletedPath: String) -> Unit)? = null

    @Volatile
    var onRemoteAnnotationsChanged: ((vaultId: String, hostId: String?, path: String) -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var noteLoadToken: Long = 0L
    private var searchJob: Job? = null
    private var sseGeneration: Long = 0L
    // Strictly in-memory set of "(serverId|hostId|vaultId)" scopes that have connected to
    // Vault SSE during this session. Kept across stopVaultEvents() (background/offline) so
    // re-subscribing reconciles edits missed during the gap, and wiped on security boundaries.
    private val sseConnectedVaultKeys = HashSet<String>()
    private var sseJob: Job? = null
    private var sseTreeRefreshJob: Job? = null
    private var pendingDailyNoteVaultKey: String? = null

    fun clearAll() = synchronized(lock) {
        stopVaultEventsLocked()
        sseConnectedVaultKeys.clear()
        stateGeneration += 1
        noteLoadToken += 1
        searchJob?.cancel()
        searchJob = null
        pendingDailyNoteVaultKey = null
        val cur = _state.value
        _state.value = NativeNotesUiState(
            isLocked = cur.isLocked,
            isAuthenticated = cur.isAuthenticated,
        )
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            stopVaultEventsLocked()
            sseConnectedVaultKeys.clear()
            stateGeneration += 1
            noteLoadToken += 1
            searchJob?.cancel()
            searchJob = null
            pendingDailyNoteVaultKey = null
            _state.value = NativeNotesUiState(
                isLocked = true,
                isAuthenticated = _state.value.isAuthenticated,
            )
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            stopVaultEventsLocked()
            sseConnectedVaultKeys.clear()
            stateGeneration += 1
            noteLoadToken += 1
            searchJob?.cancel()
            searchJob = null
            pendingDailyNoteVaultKey = null
            _state.value = NativeNotesUiState(
                isLocked = _state.value.isLocked,
                isAuthenticated = false,
            )
        } else {
            _state.value = _state.value.copy(isAuthenticated = true)
        }
    }

    fun handleServerSwitched() = clearAll()
    fun handleServerDeleted() = clearAll()

    /** Signals `NativeNotesBrowserScreen` to re-run `openVault` / `openNote` even for the same path. */
    fun bumpOpenNoteRequestNonce() = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(openNoteRequestNonce = cur.openNoteRequestNonce + 1L)
    }

    fun dismissBanners() = synchronized(lock) {
        _state.value = _state.value.copy(
            conflictBannerMessage = null,
            statusBannerMessage = null,
            errorMessage = null,
        )
    }

    fun closeActiveDocument() = synchronized(lock) {
        noteLoadToken += 1
        _state.value = _state.value.copy(
            activeDocument = null,
            navHistory = NativeNoteNavHistory.EMPTY,
            navigationBackstack = emptyList(),
            navigationForwardStack = emptyList(),
            activeHeadingAnchor = null,
            isLoadingNote = false,
            conflictBannerMessage = null,
        )
    }

    fun updateSearchQuery(query: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(searchQuery = query)
    }

    fun updateQuickAppendDraft(draft: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(quickAppendDraft = draft)
    }

    /**
     * Synchronizes an in-memory quick-editor save (`PA-414`, mirroring iOS PA-402) back into
     * the currently open [NativeNotesUiState.activeDocument] strictly when
     * `(vaultId, hostId, path)` all match, and updates the opt-in offline cache if enabled.
     */
    fun applyQuickEditorSave(
        vaultId: String,
        hostId: String?,
        path: String,
        content: String,
        version: String,
        size: Int,
        mtimeMs: Double,
        profile: ServerProfile,
    ) {
        val updatedDoc = synchronized(lock) {
            val cur = _state.value
            val current = cur.activeDocument ?: return
            if (cur.isLocked ||
                current.vaultId != vaultId ||
                current.hostId != hostId ||
                current.path != path
            ) {
                return
            }
            val parsedFm = NativeNoteMarkdownParser.parseFrontmatter(content).first
            val next = current.copy(
                content = content,
                version = version,
                size = maxOf(0, size),
                mtimeMs = mtimeMs,
                frontmatter = parsedFm,
                title = parsedFm.title?.trim()?.takeIf { it.isNotEmpty() }
                    ?: NativeNotesPathPolicy.displayTitle(path),
                mastery = parsedFm.mastery ?: current.mastery,
                lastReviewed = parsedFm.lastReviewed ?: current.lastReviewed,
                nextReview = parsedFm.nextReview ?: current.nextReview,
                track = parsedFm.track ?: current.track,
                trackTitle = parsedFm.trackTitle ?: current.trackTitle,
                isOfflineFallback = false,
            )
            _state.value = cur.copy(
                activeDocument = next,
                conflictBannerMessage = null,
                errorMessage = null,
                statusBannerMessage = "Saved ${next.name}.",
            )
            next
        }
        persistToOptInCacheIfEnabled(updatedDoc, profile)
    }

    /** Updates the active document's mastery metadata and version in place after `PATCH .../learning/mastery` (`PA-459`). */
    fun applyMasteryUpdate(
        vaultId: String,
        hostId: String?,
        path: String,
        version: String,
        mastery: Int,
        lastReviewed: String?,
        nextReview: String?,
        profile: ServerProfile,
    ) {
        val updatedDoc = synchronized(lock) {
            val cur = _state.value
            val current = cur.activeDocument ?: return
            if (cur.isLocked ||
                current.vaultId != vaultId ||
                current.hostId != hostId ||
                current.path != path
            ) {
                return
            }
            val next = current.copy(
                version = version.ifBlank { current.version },
                mastery = mastery,
                lastReviewed = lastReviewed ?: current.lastReviewed,
                nextReview = nextReview ?: current.nextReview,
                isOfflineFallback = false,
            )
            _state.value = cur.copy(
                activeDocument = next,
                statusBannerMessage = "Updated mastery to ${NativeMasteryLevelMeta.meta(mastery).badge}.",
            )
            next
        }
        persistToOptInCacheIfEnabled(updatedDoc, profile)
    }

    suspend fun openVault(
        profile: ServerProfile?,
        vaultId: String,
        vaultName: String,
        hostId: String?,
        initialNotePath: String? = null,
        isOnline: Boolean = true,
    ) {
        val resolvedProfile = profile ?: run {
            clearAll()
            return
        }
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = cur.isLocked)) {
                clearAllLocked()
                return
            }
            val sameVault = cur.activeVault?.vaultId == vaultId && cur.activeVault.hostId == hostId
            if (!sameVault) {
                stopVaultEventsLocked()
            }
            _state.value = cur.copy(
                activeVault = NativeNoteVault(
                    vaultId = vaultId,
                    name = vaultName,
                    hostId = hostId,
                    isOfflineFallback = !isOnline,
                ),
                entries = if (sameVault) cur.entries else emptyList(),
                treeNodes = if (sameVault) cur.treeNodes else emptyList(),
                aliasesByPath = if (sameVault) cur.aliasesByPath else emptyMap(),
                activeDocument = if (sameVault) cur.activeDocument else null,
                navHistory = NativeNoteNavHistory.EMPTY,
                navigationBackstack = emptyList(),
                navigationForwardStack = emptyList(),
                embeddedNoteContents = if (sameVault) cur.embeddedNoteContents else emptyMap(),
                failedEmbeddedNotePaths = if (sameVault) cur.failedEmbeddedNotePaths else emptySet(),
                searchQuery = if (sameVault) cur.searchQuery else "",
                onlineSearchResults = if (sameVault) cur.onlineSearchResults else emptyList(),
                treeFilter = if (sameVault) cur.treeFilter else NativeVaultTreeFilter.ALL,
                undoToast = if (sameVault) cur.undoToast else null,
                trashEntries = if (sameVault) cur.trashEntries else emptyList(),
                trashErrorMessage = if (sameVault) cur.trashErrorMessage else null,
                remoteUpdateNotice = if (sameVault) cur.remoteUpdateNotice else null,
                sidebarMode = if (sameVault) cur.sidebarMode else NativeNotesSidebarMode.FILES,
                backlinksSnapshot = if (sameVault) cur.backlinksSnapshot else null,
                localLinksSnapshot = if (sameVault) cur.localLinksSnapshot else null,
                backlinksErrorMessage = if (sameVault) cur.backlinksErrorMessage else null,
                activeScrollTargetLine = if (sameVault) cur.activeScrollTargetLine else null,
                vaultTags = if (sameVault) cur.vaultTags else emptyList(),
                tagFilterQuery = if (sameVault) cur.tagFilterQuery else "",
                selectedTagFilter = if (sameVault) cur.selectedTagFilter else null,
                selectedTagMatchingPaths = if (sameVault) cur.selectedTagMatchingPaths else emptyList(),
                tagsErrorMessage = if (sameVault) cur.tagsErrorMessage else null,
                vaultIndexNotes = if (sameVault) cur.vaultIndexNotes else emptyList(),
                recentNotePaths = if (sameVault) cur.recentNotePaths else emptyList(),
                syncStatus = if (sameVault) cur.syncStatus else null,
                syncConflicts = if (sameVault) cur.syncConflicts else null,
                syncActionError = if (sameVault) cur.syncActionError else null,
                isLoadingTree = true,
                errorMessage = null,
                conflictBannerMessage = null,
                statusBannerMessage = null,
            )
            stateGeneration
        }

        if (!isOnline) {
            applyOfflineTreeFallback(resolvedProfile, vaultId, vaultName, hostId, "Offline — showing cached notes.")
            if (!initialNotePath.isNullOrBlank()) {
                openNote(resolvedProfile, initialNotePath, pushHistory = false, isOnline = false)
            }
            return
        }

        try {
            val snapshot = service.fetchVaultTree(resolvedProfile, vaultId, hostId)
            val tree = NativeVaultTreeBuilder.buildTree(snapshot.entries)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                _state.value = cur.copy(
                    activeVault = snapshot.vault,
                    entries = snapshot.entries,
                    treeNodes = tree,
                    aliasesByPath = snapshot.aliasesByPath,
                    vaultIndexNotes = if (snapshot.indexNotes.isNotEmpty()) {
                        snapshot.indexNotes
                    } else {
                        NativeNotesFuzzyMatcher.syntheticIndexNotes(snapshot.entries, snapshot.aliasesByPath)
                    },
                    syncStatus = snapshot.vault.syncStatus ?: if (!snapshot.vault.isGitRepo) null else cur.syncStatus,
                    syncConflicts = if (!snapshot.vault.isGitRepo) null else cur.syncConflicts,
                    isOfflineMode = false,
                    isTreeTruncated = snapshot.truncated,
                    isLoadingTree = false,
                )
            }
            if (!initialNotePath.isNullOrBlank()) {
                openNote(resolvedProfile, initialNotePath, pushHistory = false, isOnline = true)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen) return
                    clearAllLocked(authenticated = false, errorMessage = err.userMessage)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                val proceed = synchronized(lock) {
                    !_state.value.isLocked && stateGeneration == startGen
                }
                if (!proceed) return
                applyOfflineTreeFallback(
                    resolvedProfile,
                    vaultId,
                    vaultName,
                    hostId,
                    "Server unreachable — showing cached notes.",
                )
                if (!initialNotePath.isNullOrBlank()) {
                    openNote(resolvedProfile, initialNotePath, pushHistory = false, isOnline = false)
                }
            }
        } catch (_: Exception) {
            val proceed = synchronized(lock) {
                !_state.value.isLocked && stateGeneration == startGen
            }
            if (!proceed) return
            applyOfflineTreeFallback(
                resolvedProfile,
                vaultId,
                vaultName,
                hostId,
                "Server unreachable — showing cached notes.",
            )
            if (!initialNotePath.isNullOrBlank()) {
                openNote(resolvedProfile, initialNotePath, pushHistory = false, isOnline = false)
            }
        }
    }

    suspend fun openNote(
        profile: ServerProfile?,
        path: String,
        headingAnchor: String? = null,
        pushHistory: Boolean = true,
        isOnline: Boolean = true,
    ) {
        val resolvedProfile = profile ?: return
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: run {
            synchronized(lock) {
                if (!_state.value.isLocked) {
                    _state.value = _state.value.copy(
                        errorMessage = NativeNotesError.ForbiddenPath(path).userMessage,
                    )
                }
            }
            return
        }

        val (startGen, myToken, vault) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = cur.isLocked)) return
            val activeVault = cur.activeVault ?: return
            val nextHistory = if (pushHistory) {
                if (cur.navHistory.isEmpty && cur.activeDocument != null && cur.activeDocument.path != cleanPath) {
                    NativeNoteNavHistory.single(cur.activeDocument.path).pushing(cleanPath)
                } else {
                    cur.navHistory.pushing(cleanPath)
                }
            } else if (cur.navHistory.isEmpty) {
                NativeNoteNavHistory.single(cleanPath)
            } else {
                cur.navHistory
            }
            noteLoadToken += 1
            val token = noteLoadToken
            _state.value = cur.copy(
                navHistory = nextHistory,
                navigationBackstack = nextHistory.backEntries,
                navigationForwardStack = nextHistory.forwardEntries,
                isLoadingNote = true,
                errorMessage = null,
                conflictBannerMessage = null,
                activeHeadingAnchor = headingAnchor?.let { NativeWikilinkResolver.headingSlug(it) },
                activeScrollTargetLine = null,
                backlinksSnapshot = null,
                localLinksSnapshot = null,
                backlinksErrorMessage = null,
            )
            Triple(stateGeneration, token, activeVault)
        }

        val serverId = resolvedProfile.id.trim().lowercase()
        val cachedFallback = findCachedNote(serverId, vault.hostId, vault.vaultId, cleanPath)
        if (cachedFallback != null) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen || noteLoadToken != myToken) return
                _state.value = cur.copy(
                    activeDocument = makeDocument(cachedFallback),
                    recentNotePaths = updatedRecentPaths(cur.recentNotePaths, cleanPath),
                    isOfflineMode = !isOnline || cur.isOfflineMode,
                    isLoadingNote = isOnline,
                )
            }
            if (!isOnline) return
        }

        if (!isOnline) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen || noteLoadToken != myToken) return
                _state.value = cur.copy(
                    isLoadingNote = false,
                    isOfflineMode = true,
                    errorMessage = if (offlineCache?.isEnabled == true) {
                        "This note is not cached for offline reading yet."
                    } else {
                        "Offline — enable \"Cache Recent Notes Offline\" in Settings to read notes offline."
                    },
                )
            }
            return
        }

        try {
            val doc = service.readNote(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                vaultName = vault.name,
                path = cleanPath,
                hostId = vault.hostId,
            )
            val shouldPersist = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen || noteLoadToken != myToken) return
                _state.value = cur.copy(
                    activeDocument = doc,
                    recentNotePaths = updatedRecentPaths(cur.recentNotePaths, doc.path),
                    isOfflineMode = false,
                    isLoadingNote = false,
                )
                cur.isAuthenticated
            }
            if (shouldPersist) {
                persistToOptInCacheIfEnabled(doc, resolvedProfile)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen || noteLoadToken != myToken) return
                    clearAllLocked(authenticated = false, errorMessage = err.userMessage)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != startGen || noteLoadToken != myToken) return
                    _state.value = if (cachedFallback != null) {
                        cur.copy(
                            activeDocument = makeDocument(cachedFallback),
                            isOfflineMode = true,
                            isLoadingNote = false,
                            statusBannerMessage = "Offline — showing cached copy.",
                        )
                    } else {
                        cur.copy(
                            isLoadingNote = false,
                            errorMessage = err.userMessage,
                        )
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen || noteLoadToken != myToken) return
                _state.value = if (cachedFallback != null) {
                    cur.copy(
                        activeDocument = makeDocument(cachedFallback),
                        isOfflineMode = true,
                        isLoadingNote = false,
                        statusBannerMessage = "Offline — showing cached copy.",
                    )
                } else {
                    cur.copy(
                        isLoadingNote = false,
                        errorMessage = err.message ?: "Could not load note.",
                    )
                }
            }
        }
    }

    suspend fun navigateBack(profile: ServerProfile?, isOnline: Boolean = true) {
        val prevPath = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return
            val step = cur.navHistory.stepping(-1) ?: return
            _state.value = cur.copy(
                navHistory = step.history,
                navigationBackstack = step.history.backEntries,
                navigationForwardStack = step.history.forwardEntries,
            )
            step.path
        }
        openNote(profile, prevPath, pushHistory = false, isOnline = isOnline)
    }

    suspend fun navigateForward(profile: ServerProfile?, isOnline: Boolean = true) {
        val nextPath = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return
            val step = cur.navHistory.stepping(1) ?: return
            _state.value = cur.copy(
                navHistory = step.history,
                navigationBackstack = step.history.backEntries,
                navigationForwardStack = step.history.forwardEntries,
            )
            step.path
        }
        openNote(profile, nextPath, pushHistory = false, isOnline = isOnline)
    }

    suspend fun jumpToHistoryIndex(index: Int, profile: ServerProfile?, isOnline: Boolean = true) {
        val targetPath = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return
            val step = cur.navHistory.jumpingTo(index) ?: return
            _state.value = cur.copy(
                navHistory = step.history,
                navigationBackstack = step.history.backEntries,
                navigationForwardStack = step.history.forwardEntries,
            )
            step.path
        }
        openNote(profile, targetPath, pushHistory = false, isOnline = isOnline)
    }

    /**
     * Recursively pre-fetches nested Markdown embeds (`![[Other Note]]` / `![[Other Note#Heading]]`)
     * up to [NativeNoteEmbedLimits.MAX_DEPTH] (<= 3) with cycle detection and strictly RAM-only storage.
     */
    suspend fun loadEmbeddedNotes(
        document: NativeNoteDocument,
        profile: ServerProfile?,
        isOnline: Boolean = true,
    ) {
        val resolvedProfile = profile ?: return
        val (startGen, vault, entriesSnapshot, aliasesSnapshot) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = cur.isLocked)) return
            val activeVault = cur.activeVault ?: return
            if (document.vaultId != activeVault.vaultId || document.hostId != activeVault.hostId) return
            Quadruple(stateGeneration, activeVault, cur.entries, cur.aliasesByPath)
        }

        val serverId = resolvedProfile.id.trim().lowercase()
        val visited = HashSet<String>().apply { add(document.path.lowercase()) }
        val queue = ArrayDeque<Triple<String, String, Int>>()
        queue.addLast(Triple(document.content, document.path, 0))
        var fetchedCount = 0

        while (queue.isNotEmpty() && fetchedCount < NativeNoteEmbedLimits.MAX_EMBEDDED_NOTES_PER_ROOT) {
            val (currentMarkdown, currentSourcePath, depth) = queue.removeFirst()
            if (depth >= NativeNoteEmbedLimits.MAX_DEPTH) continue

            val targets = NativeNoteEmbedResolver.extractEmbeddedNoteTargets(
                markdown = currentMarkdown,
                entries = entriesSnapshot,
                sourcePath = currentSourcePath,
                aliasesByPath = aliasesSnapshot,
            )

            for (target in targets) {
                if (fetchedCount >= NativeNoteEmbedLimits.MAX_EMBEDDED_NOTES_PER_ROOT) break
                val isStale = synchronized(lock) { _state.value.isLocked || stateGeneration != startGen }
                if (isStale) return

                val keyLower = target.path.lowercase()
                if (!visited.add(keyLower)) continue

                val cachedInStore = synchronized(lock) {
                    val cur = _state.value
                    cur.embeddedNoteContents[target.path] to (target.path in cur.failedEmbeddedNotePaths)
                }
                if (cachedInStore.first != null) {
                    queue.addLast(Triple(cachedInStore.first!!, target.path, depth + 1))
                    continue
                }
                if (cachedInStore.second) continue

                fetchedCount += 1

                if (!isOnline || document.isOfflineFallback) {
                    val offlineHit = findCachedNote(serverId, vault.hostId, vault.vaultId, target.path)
                    if (offlineHit != null) {
                        storeEmbeddedNoteContentLocked(target.path, offlineHit.markdown, startGen)
                        queue.addLast(Triple(offlineHit.markdown, target.path, depth + 1))
                    } else {
                        markEmbeddedNoteFailedLocked(target.path, startGen)
                    }
                    continue
                }

                try {
                    val embeddedDoc = service.readNote(
                        profile = resolvedProfile,
                        vaultId = vault.vaultId,
                        vaultName = vault.name,
                        path = target.path,
                        hostId = vault.hostId,
                    )
                    val stored = storeEmbeddedNoteContentLocked(target.path, embeddedDoc.content, startGen)
                    if (!stored) return
                    queue.addLast(Triple(embeddedDoc.content, target.path, depth + 1))
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: NativeNotesError) {
                    if (err == NativeNotesError.Unauthorized) {
                        val notify = synchronized(lock) {
                            if (_state.value.isLocked || stateGeneration != startGen) return
                            clearAllLocked(authenticated = false, errorMessage = err.userMessage)
                            true
                        }
                        if (notify) onUnauthorized?.invoke()
                        return
                    }
                    val offlineHit = findCachedNote(serverId, vault.hostId, vault.vaultId, target.path)
                    if (offlineHit != null) {
                        storeEmbeddedNoteContentLocked(target.path, offlineHit.markdown, startGen)
                        queue.addLast(Triple(offlineHit.markdown, target.path, depth + 1))
                    } else {
                        markEmbeddedNoteFailedLocked(target.path, startGen)
                    }
                } catch (_: Exception) {
                    val offlineHit = findCachedNote(serverId, vault.hostId, vault.vaultId, target.path)
                    if (offlineHit != null) {
                        storeEmbeddedNoteContentLocked(target.path, offlineHit.markdown, startGen)
                        queue.addLast(Triple(offlineHit.markdown, target.path, depth + 1))
                    } else {
                        markEmbeddedNoteFailedLocked(target.path, startGen)
                    }
                }
            }
        }
    }

    private fun storeEmbeddedNoteContentLocked(path: String, content: String, expectedGen: Long): Boolean =
        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != expectedGen) return@synchronized false
            val nextMap = LinkedHashMap(cur.embeddedNoteContents)
            if (nextMap.size >= NativeNoteEmbedLimits.MAX_CACHED_EMBEDDED_NOTES && path !in nextMap) {
                nextMap.keys.firstOrNull()?.let { nextMap.remove(it) }
            }
            nextMap[path] = content
            _state.value = cur.copy(
                embeddedNoteContents = nextMap,
                failedEmbeddedNotePaths = cur.failedEmbeddedNotePaths - path,
            )
            true
        }

    private fun markEmbeddedNoteFailedLocked(path: String, expectedGen: Long) {
        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != expectedGen) return
            _state.value = cur.copy(failedEmbeddedNotePaths = cur.failedEmbeddedNotePaths + path)
        }
    }

    /**
     * Resolves a tapped `[[wikilink]]` inside the currently open note, navigating natively
     * for Markdown notes or returning the resolved target for WebView handoff on non-Markdown.
     */
    suspend fun handleWikilinkTap(
        rawInner: String,
        profile: ServerProfile?,
        isOnline: Boolean = true,
    ): ResolvedNativeWikilink {
        val snapshot = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || cur.activeVault == null) {
                return ResolvedNativeWikilink.Unresolved(rawInner, null, null, rawInner)
            }
            cur
        }
        val resolved = NativeWikilinkResolver.resolve(
            inner = rawInner,
            entries = snapshot.entries,
            sourcePath = snapshot.activeDocument?.path,
            aliasesByPath = snapshot.aliasesByPath,
        )
        when (resolved) {
            is ResolvedNativeWikilink.Resolved -> {
                if (resolved.isMarkdown && !NativeNotesPathPolicy.prefersFullWebEditor(resolved.path)) {
                    if (resolved.path == snapshot.activeDocument?.path) {
                        synchronized(lock) {
                            if (!_state.value.isLocked) {
                                _state.value = _state.value.copy(
                                    activeHeadingAnchor = resolved.heading?.let { NativeWikilinkResolver.headingSlug(it) },
                                )
                            }
                        }
                    } else {
                        openNote(
                            profile = profile,
                            path = resolved.path,
                            headingAnchor = resolved.heading,
                            pushHistory = true,
                            isOnline = isOnline,
                        )
                    }
                }
            }
            is ResolvedNativeWikilink.Unresolved -> {
                synchronized(lock) {
                    if (!_state.value.isLocked) {
                        _state.value = _state.value.copy(
                            statusBannerMessage = "Note \"${resolved.target}\" does not exist yet — open Full Editor to create it.",
                        )
                    }
                }
            }
        }
        return resolved
    }

    suspend fun toggleCheckbox(
        line: Int,
        profile: ServerProfile?,
    ): NativeTaskToggleOutcome {
        val resolvedProfile = profile ?: return NativeTaskToggleOutcome.Failed("No server configured.")
        val (startGen, doc) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked)) {
                return NativeTaskToggleOutcome.Failed(NativeNotesError.AppLocked.userMessage)
            }
            val activeDoc = cur.activeDocument
                ?: return NativeTaskToggleOutcome.Failed("No note is currently open.")
            if (NativeNotesPathPolicy.isForbiddenSystemPath(activeDoc.path) ||
                !NativeNotesPathPolicy.isMarkdownPath(activeDoc.path)
            ) {
                return NativeTaskToggleOutcome.Failed("Tasks cannot be modified in this file.")
            }
            if (activeDoc.isOfflineFallback) {
                _state.value = cur.copy(statusBannerMessage = "Reconnect to save task checkbox changes.")
                return NativeTaskToggleOutcome.Offline("Offline — connect to save task checkbox changes.")
            }
            if (line in cur.inFlightCheckboxLines) {
                return NativeTaskToggleOutcome.Failed("Task update already in progress.")
            }
            _state.value = cur.copy(inFlightCheckboxLines = cur.inFlightCheckboxLines + line)
            stateGeneration to activeDoc
        }

        try {
            val outcome = service.toggleTask(
                profile = resolvedProfile,
                vaultId = doc.vaultId,
                path = doc.path,
                line = line,
                baseVersion = doc.version,
                hostId = doc.hostId,
            )
            when (outcome) {
                is NativeTaskToggleOutcome.Toggled -> {
                    var shouldReload = false
                    var updatedDocToPersist: NativeNoteDocument? = null
                    synchronized(lock) {
                        val cur = _state.value
                        if (cur.isLocked || stateGeneration != startGen) return outcome
                        if (outcome.recurrenceCreated) {
                            _state.value = cur.copy(conflictBannerMessage = null)
                            shouldReload = true
                        } else if (cur.activeDocument?.path == doc.path) {
                            val spliced = NativeNoteMarkdownParser.spliceChecklistStatus(
                                cur.activeDocument.content,
                                outcome.line,
                                outcome.statusChar,
                            )
                            val updated = cur.activeDocument.copy(
                                content = spliced,
                                version = outcome.newVersion,
                            )
                            _state.value = cur.copy(
                                activeDocument = updated,
                                conflictBannerMessage = null,
                            )
                            if (cur.isAuthenticated) {
                                updatedDocToPersist = updated
                            }
                        }
                    }
                    if (shouldReload) {
                        openNote(resolvedProfile, doc.path, pushHistory = false, isOnline = true)
                    } else if (updatedDocToPersist != null) {
                        persistToOptInCacheIfEnabled(updatedDocToPersist, resolvedProfile)
                    }
                }

                is NativeTaskToggleOutcome.VersionConflict -> {
                    val actor = outcome.actorLabel?.takeIf { it.isNotBlank() } ?: "another client"
                    val message = "Note was updated by $actor (409 conflict) — reloaded latest version."
                    val stillValid = synchronized(lock) { !_state.value.isLocked && stateGeneration == startGen }
                    if (stillValid) {
                        openNote(resolvedProfile, doc.path, pushHistory = false, isOnline = true)
                        synchronized(lock) {
                            if (!_state.value.isLocked && stateGeneration == startGen) {
                                _state.value = _state.value.copy(conflictBannerMessage = message)
                            }
                        }
                    }
                }

                NativeTaskToggleOutcome.Unauthorized -> {
                    val notify = synchronized(lock) {
                        if (_state.value.isLocked || stateGeneration != startGen) return outcome
                        clearAllLocked(authenticated = false)
                        true
                    }
                    if (notify) onUnauthorized?.invoke()
                }

                is NativeTaskToggleOutcome.Offline -> {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == startGen) {
                            _state.value = cur.copy(
                                isOfflineMode = true,
                                statusBannerMessage = "Offline — reconnect to save checkbox changes (${outcome.message}).",
                            )
                        }
                    }
                }

                is NativeTaskToggleOutcome.Failed -> {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == startGen) {
                            _state.value = cur.copy(errorMessage = outcome.message)
                        }
                    }
                }
            }
            return outcome
        } finally {
            synchronized(lock) {
                val cur = _state.value
                if (line in cur.inFlightCheckboxLines) {
                    _state.value = cur.copy(inFlightCheckboxLines = cur.inFlightCheckboxLines - line)
                }
            }
        }
    }

    /**
     * Idempotently appends a quick bullet (or voice-memo attachment) via `POST .../capture`
     * when online, or queues into [OfflineCaptureQueueStore] when offline, with attachments,
     * or on retryable failures (HTTP 408/429/5xx/network IO) reusing the exact same `captureId`.
     * Permanent 4xx failures keep the draft intact and are NOT queued.
     */
    suspend fun appendQuickNote(
        text: String,
        attachments: List<CaptureAttachmentPayload> = emptyList(),
        profile: ServerProfile?,
        captureQueue: OfflineCaptureQueueStore,
        isOnline: Boolean = true,
        onEnqueuedToDisk: (() -> Unit)? = null,
    ): NativeQuickAppendOutcome {
        val resolvedProfile = profile ?: return NativeQuickAppendOutcome.Failed("No server configured.")
        val trimmed = text.trim()
        if (trimmed.isEmpty() && attachments.isEmpty()) {
            return NativeQuickAppendOutcome.Failed("Enter a bullet or record a voice note first.")
        }

        val (startGen, vault, isStoreOffline, openDoc) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = cur.isLocked)) {
                return NativeQuickAppendOutcome.Failed(NativeNotesError.AppLocked.userMessage)
            }
            val activeVault = cur.activeVault
                ?: return NativeQuickAppendOutcome.Failed("Select a Notes vault first.")
            _state.value = cur.copy(isAppendingQuickNote = true, errorMessage = null)
            Quadruple(stateGeneration, activeVault, cur.isOfflineMode, cur.activeDocument)
        }

        val formattedBullet = when {
            trimmed.isEmpty() -> ""
            trimmed.startsWith("- ") || trimmed.startsWith("* ") || trimmed.startsWith("- [") -> trimmed
            openDoc != null -> "- ${formatWikilinkForDocument(openDoc)}: $trimmed"
            else -> "- $trimmed"
        }

        try {
            if (!isOnline || isStoreOffline || attachments.isNotEmpty()) {
                val draft = CaptureDraft(
                    profileId = resolvedProfile.id,
                    hostId = vault.hostId,
                    vaultId = vault.vaultId,
                    destination = CaptureDestination.DAILY_NOTE,
                    text = formattedBullet,
                    attachments = attachments,
                    originSerialized = resolvedProfile.origin?.serialized,
                    serverLabel = resolvedProfile.name,
                )
                return when (val result = captureQueue.enqueue(draft)) {
                    is EnqueueCaptureResult.Enqueued,
                    is EnqueueCaptureResult.Deduplicated,
                    -> {
                        val msg = if (!isOnline || isStoreOffline) {
                            "Queued offline — will append to Daily Note on reconnect."
                        } else {
                            "Queued voice note for Daily Note upload."
                        }
                        synchronized(lock) {
                            if (!_state.value.isLocked && stateGeneration == startGen) {
                                _state.value = _state.value.copy(
                                    quickAppendDraft = "",
                                    statusBannerMessage = msg,
                                )
                            }
                        }
                        onEnqueuedToDisk?.invoke()
                        NativeQuickAppendOutcome.QueuedOffline(msg)
                    }

                    is EnqueueCaptureResult.Rejected -> {
                        val msg = result.reason.userMessage
                        synchronized(lock) {
                            if (!_state.value.isLocked && stateGeneration == startGen) {
                                _state.value = _state.value.copy(errorMessage = msg)
                            }
                        }
                        NativeQuickAppendOutcome.Failed(msg)
                    }
                }
            }

            val captureUuid = UUID.randomUUID().toString()
            val captureId = "android-${captureUuid.lowercase()}"
            val outcome = service.captureQuickBullet(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                text = formattedBullet,
                captureId = captureId,
                attachmentIds = emptyList(),
                hostId = vault.hostId,
            )

            when (outcome) {
                is NativeQuickAppendOutcome.SavedOnline -> {
                    val reloadPath = synchronized(lock) {
                        val cur = _state.value
                        if (cur.isLocked || stateGeneration != startGen) return outcome
                        val msg = "Appended to ${NativeNotesPathPolicy.baseName(outcome.path)}."
                        _state.value = cur.copy(
                            quickAppendDraft = "",
                            statusBannerMessage = msg,
                        )
                        if (cur.activeDocument?.path == outcome.path) outcome.path else null
                    }
                    if (reloadPath != null) {
                        openNote(resolvedProfile, reloadPath, pushHistory = false, isOnline = true)
                    }
                    return outcome
                }

                NativeQuickAppendOutcome.Unauthorized -> {
                    val notify = synchronized(lock) {
                        if (_state.value.isLocked || stateGeneration != startGen) return outcome
                        clearAllLocked(authenticated = false)
                        true
                    }
                    if (notify) onUnauthorized?.invoke()
                    return outcome
                }

                is NativeQuickAppendOutcome.RetryableFailure -> {
                    val draft = CaptureDraft(
                        id = captureUuid,
                        captureId = captureId,
                        profileId = resolvedProfile.id,
                        hostId = vault.hostId,
                        vaultId = vault.vaultId,
                        destination = CaptureDestination.DAILY_NOTE,
                        text = formattedBullet,
                        originSerialized = resolvedProfile.origin?.serialized,
                        serverLabel = resolvedProfile.name,
                    )
                    return when (val result = captureQueue.enqueue(draft)) {
                        is EnqueueCaptureResult.Enqueued,
                        is EnqueueCaptureResult.Deduplicated,
                        -> {
                            val msg = "Server temporarily unreachable — queued bullet to retry safely."
                            synchronized(lock) {
                                if (!_state.value.isLocked && stateGeneration == startGen) {
                                    _state.value = _state.value.copy(
                                        quickAppendDraft = "",
                                        statusBannerMessage = msg,
                                    )
                                }
                            }
                            onEnqueuedToDisk?.invoke()
                            NativeQuickAppendOutcome.QueuedOffline(msg)
                        }

                        is EnqueueCaptureResult.Rejected -> {
                            val msg = result.reason.userMessage
                            synchronized(lock) {
                                if (!_state.value.isLocked && stateGeneration == startGen) {
                                    _state.value = _state.value.copy(errorMessage = msg)
                                }
                            }
                            NativeQuickAppendOutcome.Failed(msg)
                        }
                    }
                }

                is NativeQuickAppendOutcome.Failed -> {
                    synchronized(lock) {
                        if (!_state.value.isLocked && stateGeneration == startGen) {
                            _state.value = _state.value.copy(errorMessage = outcome.message)
                        }
                    }
                    return outcome
                }

                is NativeQuickAppendOutcome.QueuedOffline -> {
                    synchronized(lock) {
                        if (!_state.value.isLocked && stateGeneration == startGen) {
                            _state.value = _state.value.copy(quickAppendDraft = "")
                        }
                    }
                    return outcome
                }
            }
        } finally {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isAppendingQuickNote) {
                    _state.value = cur.copy(isAppendingQuickNote = false)
                }
            }
        }
    }

    fun scheduleOnlineSearch(
        profile: ServerProfile?,
        isOnline: Boolean = true,
        coroutineScope: CoroutineScope? = scope,
    ) {
        val (startGen, vault, query) = synchronized(lock) {
            searchJob?.cancel()
            searchJob = null
            val cur = _state.value
            val q = cur.searchQuery.trim()
            if (cur.isLocked || !isOnline || cur.isOfflineMode || profile == null || cur.activeVault == null || q.length < 2 || coroutineScope == null) {
                _state.value = cur.copy(onlineSearchResults = emptyList(), isSearchingOnline = false)
                return
            }
            _state.value = cur.copy(isSearchingOnline = true)
            Triple(stateGeneration, cur.activeVault, q)
        }
        val targetProfile = profile ?: return
        val job = coroutineScope?.launch {
            delay(220L)
            try {
                val hits = service.searchNotes(
                    profile = targetProfile,
                    vaultId = vault.vaultId,
                    query = query,
                    hostId = vault.hostId,
                )
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen && cur.searchQuery.trim() == query) {
                        _state.value = cur.copy(onlineSearchResults = hits, isSearchingOnline = false)
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(isSearchingOnline = false)
                    }
                }
            }
        }
        synchronized(lock) {
            if (stateGeneration == startGen && !_state.value.isLocked) {
                searchJob = job
            } else {
                job?.cancel()
            }
        }
    }

    // ---- PA-456: File/Folder CRUD, Pin/Star, Trash, Attachment Upload & Vault SSE Live Reload ----

    fun setTreeFilter(filter: NativeVaultTreeFilter) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(treeFilter = filter)
    }

    fun dismissUndoToast() = synchronized(lock) {
        _state.value = _state.value.copy(undoToast = null)
    }

    fun dismissRemoteUpdateNotice() = synchronized(lock) {
        _state.value = _state.value.copy(remoteUpdateNotice = null)
    }

    suspend fun createNote(
        profile: ServerProfile?,
        rawPath: String,
        parentFolder: String? = null,
        content: String = "",
        treePreferences: NativeNotesTreePreferences? = null,
        openAfterCreate: Boolean = true,
    ): NativeNoteDocument? {
        val cleanPath = NativeNotesPathPolicy.normalizeNewNotePath(rawPath, parentFolder) ?: run {
            synchronized(lock) {
                if (!_state.value.isLocked) {
                    _state.value = _state.value.copy(errorMessage = NativeNotesError.ForbiddenPath(rawPath).userMessage)
                }
            }
            return null
        }
        val (resolvedProfile, vault, startGen) = beginMutation(profile) ?: return null
        return try {
            val doc = service.createNote(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                vaultName = vault.name,
                path = cleanPath,
                content = content,
                hostId = vault.hostId,
            )
            refreshTreeSilently(resolvedProfile)
            val stillValid = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                _state.value = cur.copy(
                    activeDocument = if (openAfterCreate) doc else cur.activeDocument,
                    remoteUpdateNotice = if (openAfterCreate) null else cur.remoteUpdateNotice,
                    isOfflineMode = false,
                    statusBannerMessage = "Created ${doc.name}.",
                )
                true
            }
            if (stillValid && openAfterCreate) {
                persistToOptInCacheIfEnabled(doc, resolvedProfile)
                treePreferences?.setLastOpenedNotePath(
                    notePath = doc.path,
                    serverId = resolvedProfile.id,
                    hostId = vault.hostId,
                    vaultId = vault.vaultId,
                    isLocked = _state.value.isLocked,
                )
            }
            doc
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleMutationError(err, startGen)
            null
        } catch (err: Exception) {
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            null
        } finally {
            endMutation()
        }
    }

    suspend fun createFolder(
        profile: ServerProfile?,
        rawPath: String,
        parentFolder: String? = null,
        treePreferences: NativeNotesTreePreferences? = null,
    ): String? {
        val cleanPath = NativeNotesPathPolicy.normalizeNewFolderPath(rawPath, parentFolder) ?: run {
            synchronized(lock) {
                if (!_state.value.isLocked) {
                    _state.value = _state.value.copy(errorMessage = NativeNotesError.ForbiddenPath(rawPath).userMessage)
                }
            }
            return null
        }
        val (resolvedProfile, vault, startGen) = beginMutation(profile) ?: return null
        return try {
            val createdPath = service.createFolder(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                path = cleanPath,
                hostId = vault.hostId,
            )
            if (treePreferences != null && !_state.value.isLocked) {
                val existing = treePreferences.load(
                    serverId = resolvedProfile.id,
                    hostId = vault.hostId,
                    vaultId = vault.vaultId,
                    isLocked = _state.value.isLocked,
                ).expandedFolderPaths
                treePreferences.setExpandedFolderPaths(
                    paths = existing + NativeNotesTreePathHelper.ancestorFolders(createdPath) + createdPath,
                    serverId = resolvedProfile.id,
                    hostId = vault.hostId,
                    vaultId = vault.vaultId,
                    isLocked = _state.value.isLocked,
                )
            }
            refreshTreeSilently(resolvedProfile)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                _state.value = cur.copy(statusBannerMessage = "Created folder $createdPath.")
            }
            createdPath
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleMutationError(err, startGen)
            null
        } catch (err: Exception) {
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            null
        } finally {
            endMutation()
        }
    }

    suspend fun previewRename(
        profile: ServerProfile?,
        fromPath: String,
        toPath: String,
    ): NativeRenamePreview? {
        val cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath)
        val cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath)
        if (cleanFrom == null || cleanTo == null || cleanFrom == cleanTo) {
            synchronized(lock) {
                if (!_state.value.isLocked) {
                    _state.value = _state.value.copy(errorMessage = NativeNotesError.ForbiddenPath(toPath).userMessage)
                }
            }
            return null
        }
        val (resolvedProfile, vault, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                profile == null ||
                cur.activeVault == null
            ) {
                return null
            }
            _state.value = cur.copy(errorMessage = null)
            Triple(profile, cur.activeVault, stateGeneration)
        }
        return try {
            val preview = service.previewRename(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                fromPath = cleanFrom,
                toPath = cleanTo,
                hostId = vault.hostId,
            )
            synchronized(lock) {
                if (_state.value.isLocked || stateGeneration != startGen) return null
            }
            preview
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleMutationError(err, startGen)
            null
        } catch (err: Exception) {
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            null
        }
    }

    suspend fun executeRename(
        profile: ServerProfile?,
        fromPath: String,
        toPath: String,
        updateLinks: Boolean = true,
        treePreferences: NativeNotesTreePreferences? = null,
    ): NativeRenameResult? {
        val cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath)
        val cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath)
        if (cleanFrom == null || cleanTo == null || cleanFrom == cleanTo) {
            synchronized(lock) {
                if (!_state.value.isLocked) {
                    _state.value = _state.value.copy(errorMessage = NativeNotesError.ForbiddenPath(toPath).userMessage)
                }
            }
            return null
        }
        val (resolvedProfile, vault, startGen) = beginMutation(profile) ?: return null
        return try {
            val result = service.executeRename(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                fromPath = cleanFrom,
                toPath = cleanTo,
                updateLinks = updateLinks,
                hostId = vault.hostId,
            )
            treePreferences?.remapPathsForRename(
                fromPath = result.fromPath,
                toPath = result.toPath,
                serverId = resolvedProfile.id,
                hostId = vault.hostId,
                vaultId = vault.vaultId,
                isLocked = _state.value.isLocked,
            )
            var activePathToReload: String? = null
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                remapInMemoryPathsLocked(result.fromPath, result.toPath)
                val updatedActive = _state.value.activeDocument
                if (updatedActive != null &&
                    NativeNotesTreePathHelper.isPathEqualOrDescendant(updatedActive.path, result.toPath)
                ) {
                    activePathToReload = updatedActive.path
                }
            }
            onRemotePathRenamed?.invoke(vault.vaultId, vault.hostId, result.fromPath, result.toPath)
            refreshTreeSilently(resolvedProfile)
            activePathToReload?.let { reloadActiveNotePreservingScroll(resolvedProfile, it) }

            val linkSuffix = if (result.totalLinkUpdates > 0) {
                " (${result.totalLinkUpdates} link${if (result.totalLinkUpdates == 1) "" else "s"} updated)"
            } else {
                ""
            }
            val summary = "Moved to ${result.toPath}$linkSuffix"
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                _state.value = cur.copy(
                    undoToast = NativeVaultUndoToast(
                        changeId = result.changeId,
                        vaultId = vault.vaultId,
                        hostId = vault.hostId,
                        fromPath = result.fromPath,
                        toPath = result.toPath,
                        isDir = result.isDir,
                        movedFileCount = result.movedFileCount,
                        totalLinkUpdates = result.totalLinkUpdates,
                        summary = summary,
                    ),
                    statusBannerMessage = summary,
                )
            }
            result
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleMutationError(err, startGen)
            null
        } catch (err: Exception) {
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            null
        } finally {
            endMutation()
        }
    }

    suspend fun undoLastChange(
        profile: ServerProfile?,
        confirmConflicts: Boolean = false,
        treePreferences: NativeNotesTreePreferences? = null,
    ): NativeUndoChangeResult? {
        val toast = synchronized(lock) {
            val cur = _state.value
            val t = cur.undoToast ?: return null
            if (cur.activeVault?.vaultId != t.vaultId || cur.activeVault.hostId != t.hostId) return null
            t
        }
        val (resolvedProfile, vault, startGen) = beginMutation(profile) ?: return null
        return try {
            val result = service.undoVaultChange(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                changeId = toast.changeId,
                confirmConflicts = confirmConflicts,
                hostId = vault.hostId,
            )
            if (result.ok) {
                treePreferences?.remapPathsForRename(
                    fromPath = toast.toPath,
                    toPath = toast.fromPath,
                    serverId = resolvedProfile.id,
                    hostId = vault.hostId,
                    vaultId = vault.vaultId,
                    isLocked = _state.value.isLocked,
                )
                var activePathToReload: String? = null
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != startGen) return null
                    remapInMemoryPathsLocked(toast.toPath, toast.fromPath)
                    _state.value = _state.value.copy(
                        undoToast = null,
                        statusBannerMessage = "Undid rename — restored ${toast.fromPath}.",
                    )
                    activePathToReload = _state.value.activeDocument?.path
                }
                onRemotePathRenamed?.invoke(vault.vaultId, vault.hostId, toast.toPath, toast.fromPath)
                refreshTreeSilently(resolvedProfile)
                activePathToReload?.let { reloadActiveNotePreservingScroll(resolvedProfile, it) }
            } else if (result.skippedConflicts.isNotEmpty()) {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(
                            errorMessage = "Undo skipped ${result.skippedConflicts.size} file(s) modified after rename.",
                        )
                    }
                }
            }
            result
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleMutationError(err, startGen)
            null
        } catch (err: Exception) {
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            null
        } finally {
            endMutation()
        }
    }

    suspend fun deleteEntry(
        profile: ServerProfile?,
        path: String,
        baseVersion: String? = null,
        treePreferences: NativeNotesTreePreferences? = null,
    ): Boolean {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: run {
            synchronized(lock) {
                if (!_state.value.isLocked) {
                    _state.value = _state.value.copy(errorMessage = NativeNotesError.ForbiddenPath(path).userMessage)
                }
            }
            return false
        }
        val (resolvedProfile, vault, startGen) = beginMutation(profile) ?: return false
        return try {
            val deletedPath = service.deleteEntry(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                path = cleanPath,
                baseVersion = baseVersion,
                hostId = vault.hostId,
            )
            treePreferences?.removePathsUnderDeleted(
                deletedPath = deletedPath,
                serverId = resolvedProfile.id,
                hostId = vault.hostId,
                vaultId = vault.vaultId,
                isLocked = _state.value.isLocked,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return false
                pruneInMemoryStateUnderDeletedLocked(deletedPath)
                _state.value = _state.value.copy(
                    statusBannerMessage = "Moved ${NativeNotesPathPolicy.baseName(deletedPath)} to Trash.",
                )
            }
            onRemotePathDeleted?.invoke(vault.vaultId, vault.hostId, deletedPath)
            refreshTreeSilently(resolvedProfile)
            true
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleMutationError(err, startGen)
            false
        } catch (err: Exception) {
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            false
        } finally {
            endMutation()
        }
    }

    suspend fun loadTrash(profile: ServerProfile?) {
        val (resolvedProfile, vault, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                profile == null ||
                cur.activeVault == null
            ) {
                _state.value = cur.copy(trashEntries = emptyList(), isLoadingTrash = false)
                return
            }
            _state.value = cur.copy(isLoadingTrash = true, trashErrorMessage = null)
            Triple(profile, cur.activeVault, stateGeneration)
        }
        try {
            val items = service.listTrash(resolvedProfile, vault.vaultId, vault.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                _state.value = cur.copy(trashEntries = items, isLoadingTrash = false)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(isLoadingTrash = false, trashErrorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(
                        isLoadingTrash = false,
                        trashErrorMessage = err.message ?: "Could not load Trash.",
                    )
                }
            }
        }
    }

    suspend fun restoreTrashEntry(
        profile: ServerProfile?,
        entry: NativeTrashEntry,
        overwrite: Boolean = false,
    ): Result<NativeTrashRestoreResult> {
        val (resolvedProfile, vault, startGen) = beginMutation(profile)
            ?: return Result.failure(NativeNotesError.AppLocked)
        return try {
            val res = service.restoreTrash(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                versionId = entry.versionId,
                path = entry.relPath,
                overwrite = overwrite,
                hostId = vault.hostId,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) {
                    return Result.failure(NativeNotesError.AppLocked)
                }
                _state.value = cur.copy(
                    trashEntries = cur.trashEntries.filterNot { it.versionId == entry.versionId },
                    trashErrorMessage = null,
                    statusBannerMessage = "Restored ${res.relPath} from Trash.",
                )
            }
            refreshTreeSilently(resolvedProfile)
            Result.success(res)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(trashErrorMessage = err.userMessage)
                    }
                }
            }
            Result.failure(err)
        } catch (err: Exception) {
            val wrapped = NativeNotesError.Offline(err.message.orEmpty())
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(trashErrorMessage = wrapped.userMessage)
                }
            }
            Result.failure(wrapped)
        } finally {
            endMutation()
        }
    }

    suspend fun purgeTrashEntry(profile: ServerProfile?, versionId: String): Boolean {
        val (resolvedProfile, vault, startGen) = beginMutation(profile) ?: return false
        return try {
            service.purgeTrashItem(resolvedProfile, vault.vaultId, versionId, vault.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return false
                _state.value = cur.copy(
                    trashEntries = cur.trashEntries.filterNot { it.versionId == versionId },
                    trashErrorMessage = null,
                    statusBannerMessage = "Permanently purged item from Trash.",
                )
            }
            true
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(trashErrorMessage = err.userMessage)
                    }
                }
            }
            false
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(trashErrorMessage = err.message ?: "Could not purge Trash item.")
                }
            }
            false
        } finally {
            endMutation()
        }
    }

    suspend fun emptyTrash(profile: ServerProfile?): Boolean {
        val (resolvedProfile, vault, startGen) = beginMutation(profile) ?: return false
        return try {
            service.emptyTrash(resolvedProfile, vault.vaultId, vault.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return false
                _state.value = cur.copy(
                    trashEntries = emptyList(),
                    trashErrorMessage = null,
                    statusBannerMessage = "Emptied Trash.",
                )
            }
            true
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(trashErrorMessage = err.userMessage)
                    }
                }
            }
            false
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(trashErrorMessage = err.message ?: "Could not empty Trash.")
                }
            }
            false
        } finally {
            endMutation()
        }
    }

    suspend fun togglePin(profile: ServerProfile?, path: String): Boolean {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return false
        val (resolvedProfile, vault, startGen, nextPinned) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                profile == null ||
                cur.activeVault == null
            ) {
                return false
            }
            val existing = cur.entries.firstOrNull { !it.isDir && it.path == cleanPath } ?: return false
            Quadruple(profile, cur.activeVault, stateGeneration, !existing.pinned)
        }
        return try {
            val confirmed = service.setNotePin(resolvedProfile, vault.vaultId, cleanPath, nextPinned, vault.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return false
                updateEntryFlagLocked(cleanPath, pinned = confirmed, starred = null)
                val title = NativeNotesPathPolicy.displayTitle(cleanPath)
                _state.value = _state.value.copy(
                    statusBannerMessage = if (confirmed) "Pinned $title." else "Unpinned $title.",
                )
            }
            true
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleMutationError(err, startGen)
            false
        } catch (err: Exception) {
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            false
        }
    }

    suspend fun toggleStar(profile: ServerProfile?, path: String): Boolean {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return false
        val (resolvedProfile, vault, startGen, nextStarred) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                profile == null ||
                cur.activeVault == null
            ) {
                return false
            }
            val existing = cur.entries.firstOrNull { !it.isDir && it.path == cleanPath } ?: return false
            Quadruple(profile, cur.activeVault, stateGeneration, !existing.starred)
        }
        return try {
            val confirmed = service.setNoteStar(resolvedProfile, vault.vaultId, cleanPath, nextStarred, vault.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return false
                updateEntryFlagLocked(cleanPath, pinned = null, starred = confirmed)
                val title = NativeNotesPathPolicy.displayTitle(cleanPath)
                _state.value = _state.value.copy(
                    statusBannerMessage = if (confirmed) "Starred $title." else "Removed star from $title.",
                )
            }
            true
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleMutationError(err, startGen)
            false
        } catch (err: Exception) {
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            false
        }
    }

    suspend fun uploadAttachment(
        profile: ServerProfile?,
        fileName: String,
        mimeType: String?,
        bytes: ByteArray,
        notePath: String? = null,
    ): NativeNoteAttachmentUploadResult? {
        if (bytes.isEmpty()) {
            synchronized(lock) {
                if (!_state.value.isLocked) _state.value = _state.value.copy(errorMessage = "Selected attachment is empty.")
            }
            return null
        }
        if (bytes.size > NativeNotesAttachmentLimits.MAX_ATTACHMENT_UPLOAD_BYTES) {
            synchronized(lock) {
                if (!_state.value.isLocked) {
                    _state.value = _state.value.copy(errorMessage = "Attachment exceeds the 20 MB upload limit.")
                }
            }
            return null
        }
        val (resolvedProfile, vault, startGen, activePath) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                profile == null ||
                cur.activeVault == null
            ) {
                return null
            }
            _state.value = cur.copy(isUploadingAttachment = true, errorMessage = null)
            Quadruple(profile, cur.activeVault, stateGeneration, notePath ?: cur.activeDocument?.path)
        }
        return try {
            val res = service.uploadAttachment(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                fileName = fileName,
                mimeType = mimeType,
                notePath = activePath,
                bytes = bytes,
                hostId = vault.hostId,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                _state.value = cur.copy(
                    isUploadingAttachment = false,
                    statusBannerMessage = "Uploaded ${res.name}.",
                )
            }
            scheduleSilentTreeRefresh(resolvedProfile, delayMs = 120L)
            res
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            synchronized(lock) { _state.value = _state.value.copy(isUploadingAttachment = false) }
            handleMutationError(err, startGen)
            null
        } catch (err: Exception) {
            synchronized(lock) { _state.value = _state.value.copy(isUploadingAttachment = false) }
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            null
        }
    }

    /**
     * Subscribes to `GET [/h/<hostId>]/api/notes/vaults/:id/events` with exponential-backoff
     * reconnect (`1s, 2s, 5s, 10s`). Refuses while locked, unauthenticated, or offline.
     */
    fun startVaultEvents(
        profile: ServerProfile?,
        isOnline: Boolean = true,
        coroutineScope: CoroutineScope? = scope,
    ) {
        val (resolvedProfile, vault, startGen, mySseGen) = synchronized(lock) {
            stopVaultEventsLocked()
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                !isOnline ||
                profile == null ||
                cur.activeVault == null ||
                coroutineScope == null
            ) {
                return
            }
            sseGeneration += 1L
            _state.value = cur.copy(sseState = NativeVaultSSEState.Connecting)
            Quadruple(profile, cur.activeVault, stateGeneration, sseGeneration)
        }

        val targetScope = coroutineScope ?: return
        val job = targetScope.launch {
            val delaysMs = longArrayOf(1_000L, 2_000L, 5_000L, 10_000L)
            var attempt = 0

            while (true) {
                val stillActive = synchronized(lock) {
                    val cur = _state.value
                    !cur.isLocked &&
                        cur.isAuthenticated &&
                        stateGeneration == startGen &&
                        sseGeneration == mySseGen &&
                        cur.activeVault?.vaultId == vault.vaultId &&
                        cur.activeVault.hostId == vault.hostId
                }
                if (!stillActive) break

                synchronized(lock) {
                    if (stateGeneration == startGen && sseGeneration == mySseGen) {
                        _state.value = _state.value.copy(
                            sseState = if (attempt == 0) {
                                NativeVaultSSEState.Connecting
                            } else {
                                NativeVaultSSEState.Reconnecting(attempt)
                            },
                        )
                    }
                }

                try {
                    service.subscribeVaultEvents(
                        profile = resolvedProfile,
                        vaultId = vault.vaultId,
                        hostId = vault.hostId,
                        onEvent = { event ->
                            val valid = synchronized(lock) {
                                !_state.value.isLocked && stateGeneration == startGen && sseGeneration == mySseGen
                            }
                            if (!valid) return@subscribeVaultEvents
                            if (event is NativeVaultEvent.Connected) {
                                if (event.vaultId.isNotEmpty() && event.vaultId != vault.vaultId) {
                                    return@subscribeVaultEvents
                                }
                                val hadConnectedBefore = synchronized(lock) {
                                    if (_state.value.isLocked ||
                                        stateGeneration != startGen ||
                                        sseGeneration != mySseGen
                                    ) {
                                        return@subscribeVaultEvents
                                    }
                                    _state.value = _state.value.copy(sseState = NativeVaultSSEState.Connected)
                                    val vaultKey = sseVaultKey(resolvedProfile.id, vault.hostId, vault.vaultId)
                                    !sseConnectedVaultKeys.add(vaultKey)
                                }
                                if (hadConnectedBefore) {
                                    handleVaultSSEReconnected(resolvedProfile, coroutineScope = targetScope)
                                }
                            }
                            handleVaultEvent(event, resolvedProfile, coroutineScope = targetScope)
                        },
                    )
                    if (_state.value.sseState == NativeVaultSSEState.Connected) {
                        attempt = 0
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: NativeNotesError) {
                    if (err == NativeNotesError.Unauthorized) {
                        handleUnauthorizedFromMutation(err, startGen)
                        break
                    }
                    if (err is NativeNotesError.ServerError && err.statusCode == 404) {
                        break
                    }
                } catch (_: Exception) {
                }

                val shouldRetry = synchronized(lock) {
                    val cur = _state.value
                    !cur.isLocked && cur.isAuthenticated && stateGeneration == startGen && sseGeneration == mySseGen
                }
                if (!shouldRetry) break

                val delayMs = delaysMs[minOf(attempt, delaysMs.lastIndex)]
                attempt += 1
                synchronized(lock) {
                    if (stateGeneration == startGen && sseGeneration == mySseGen) {
                        _state.value = _state.value.copy(sseState = NativeVaultSSEState.Reconnecting(attempt))
                    }
                }
                delay(delayMs)
            }

            synchronized(lock) {
                if (sseGeneration == mySseGen) {
                    _state.value = _state.value.copy(sseState = NativeVaultSSEState.Disconnected)
                }
            }
        }
        synchronized(lock) {
            if (stateGeneration == startGen && sseGeneration == mySseGen && !_state.value.isLocked) {
                sseJob = job
            } else {
                job.cancel()
            }
        }
    }

    /** Immediately disconnects SSE and cancels any pending debounced tree refresh. */
    fun stopVaultEvents() = synchronized(lock) {
        stopVaultEventsLocked()
    }

    fun handleNetworkRecovery(
        profile: ServerProfile?,
        isOnline: Boolean,
        coroutineScope: CoroutineScope? = scope,
    ) {
        if (!isOnline) {
            stopVaultEvents()
            return
        }
        val canStart = synchronized(lock) {
            val cur = _state.value
            !cur.isLocked && cur.isAuthenticated && cur.activeVault != null
        }
        if (canStart && profile != null) {
            startVaultEvents(profile = profile, isOnline = true, coroutineScope = coroutineScope)
        }
    }

    /** Processes a single decoded [NativeVaultEvent] (public for deterministic unit tests). */
    fun handleVaultEvent(
        event: NativeVaultEvent,
        profile: ServerProfile,
        coroutineScope: CoroutineScope? = scope,
    ) {
        val (vault, activeDoc) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !cur.isAuthenticated || cur.activeVault == null) return
            cur.activeVault to cur.activeDocument
        }

        when (event) {
            is NativeVaultEvent.Connected -> {
                if (event.vaultId.isEmpty() || event.vaultId == vault.vaultId) {
                    synchronized(lock) {
                        if (!_state.value.isLocked) {
                            _state.value = _state.value.copy(sseState = NativeVaultSSEState.Connected)
                        }
                    }
                }
            }

            is NativeVaultEvent.TreeChanged -> {
                if (event.vaultId.isEmpty() || event.vaultId == vault.vaultId) {
                    scheduleSilentTreeRefresh(profile, coroutineScope = coroutineScope)
                }
            }

            is NativeVaultEvent.VaultResync -> {
                if (event.vaultId.isEmpty() || event.vaultId == vault.vaultId) {
                    scheduleSilentTreeRefresh(profile, coroutineScope = coroutineScope)
                    if (activeDoc != null) {
                        handleRemoteActiveNoteModification(
                            profile = profile,
                            vault = vault,
                            path = activeDoc.path,
                            version = "",
                            actorLabel = "external sync",
                            changedAt = event.changedAt,
                            coroutineScope = coroutineScope,
                        )
                    }
                }
            }

            is NativeVaultEvent.FileChanged -> {
                if (event.vaultId.isNotEmpty() && event.vaultId != vault.vaultId) return
                val knownInTree = _state.value.entries.any { !it.isDir && it.path == event.path }
                if (event.created || !knownInTree) {
                    scheduleSilentTreeRefresh(profile, coroutineScope = coroutineScope)
                }
                val hadEmbed = synchronized(lock) {
                    val cur = _state.value
                    val changed = event.path in cur.embeddedNoteContents || event.path in cur.failedEmbeddedNotePaths
                    if (changed) {
                        _state.value = cur.copy(
                            embeddedNoteContents = cur.embeddedNoteContents - event.path,
                            failedEmbeddedNotePaths = cur.failedEmbeddedNotePaths - event.path,
                        )
                    }
                    changed
                }
                if (hadEmbed && activeDoc != null && activeDoc.path != event.path) {
                    coroutineScope?.launch {
                        loadEmbeddedNotes(activeDoc, profile, isOnline = true)
                    }
                }
                if (activeDoc != null && activeDoc.path == event.path) {
                    if (event.version.isNotEmpty() && event.version == activeDoc.version) {
                        return
                    }
                    handleRemoteActiveNoteModification(
                        profile = profile,
                        vault = vault,
                        path = event.path,
                        version = event.version,
                        actorLabel = event.actorLabel.ifBlank { "another client" },
                        changedAt = event.changedAt,
                        coroutineScope = coroutineScope,
                    )
                }
            }

            is NativeVaultEvent.FileDeleted -> {
                if (event.vaultId.isNotEmpty() && event.vaultId != vault.vaultId) return
                scheduleSilentTreeRefresh(profile, coroutineScope = coroutineScope)
                onRemotePathDeleted?.invoke(vault.vaultId, vault.hostId, event.path)
                if (activeDoc != null &&
                    NativeNotesTreePathHelper.isPathEqualOrDescendant(activeDoc.path, event.path)
                ) {
                    val isDirty = isActiveNoteDirtyProvider?.invoke(vault.vaultId, vault.hostId, activeDoc.path) == true
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked) {
                            _state.value = if (isDirty) {
                                cur.copy(
                                    conflictBannerMessage = "This note was deleted remotely by ${event.actorLabel}. Your unsaved draft is still in memory.",
                                )
                            } else {
                                cur.copy(
                                    activeDocument = null,
                                    remoteUpdateNotice = null,
                                    statusBannerMessage = "\"${activeDoc.title}\" was deleted remotely by ${event.actorLabel}.",
                                )
                            }
                        }
                    }
                }
            }

            is NativeVaultEvent.FileRenamed -> {
                if (event.vaultId.isNotEmpty() && event.vaultId != vault.vaultId) return
                var reloadPath: String? = null
                synchronized(lock) {
                    if (!_state.value.isLocked) {
                        remapInMemoryPathsLocked(event.fromPath, event.toPath)
                        val updated = _state.value.activeDocument
                        if (updated != null &&
                            NativeNotesTreePathHelper.isPathEqualOrDescendant(updated.path, event.toPath)
                        ) {
                            reloadPath = updated.path
                        }
                    }
                }
                onRemotePathRenamed?.invoke(vault.vaultId, vault.hostId, event.fromPath, event.toPath)
                scheduleSilentTreeRefresh(profile, coroutineScope = coroutineScope)
                val targetPath = reloadPath
                if (targetPath != null &&
                    isActiveNoteDirtyProvider?.invoke(vault.vaultId, vault.hostId, targetPath) != true
                ) {
                    coroutineScope?.launch {
                        reloadActiveNotePreservingScroll(profile, targetPath)
                    }
                }
            }

            is NativeVaultEvent.AnnotationsChanged -> {
                if ((event.vaultId.isEmpty() || event.vaultId == vault.vaultId) && activeDoc?.path == event.path) {
                    onRemoteAnnotationsChanged?.invoke(vault.vaultId, vault.hostId, event.path)
                }
            }

            is NativeVaultEvent.SyncStatus -> {
                if ((event.vaultId.isEmpty() || event.vaultId == vault.vaultId) && event.status != null) {
                    applyLiveSyncStatus(event.status, profile = profile, coroutineScope = coroutineScope)
                }
            }

            is NativeVaultEvent.WatcherStatus,
            is NativeVaultEvent.Other,
            -> Unit
        }
    }

    suspend fun refreshTreeSilently(profile: ServerProfile) {
        val (vault, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                cur.activeVault == null
            ) {
                return
            }
            cur.activeVault to stateGeneration
        }
        try {
            val snapshot = service.fetchVaultTree(profile, vault.vaultId, vault.hostId)
            val tree = NativeVaultTreeBuilder.buildTree(snapshot.entries)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId
                ) {
                    return
                }
                _state.value = cur.copy(
                    activeVault = snapshot.vault,
                    entries = snapshot.entries,
                    treeNodes = tree,
                    aliasesByPath = snapshot.aliasesByPath,
                    vaultIndexNotes = if (snapshot.indexNotes.isNotEmpty()) snapshot.indexNotes else cur.vaultIndexNotes,
                    syncStatus = snapshot.vault.syncStatus ?: cur.syncStatus,
                    isOfflineMode = false,
                    isTreeTruncated = snapshot.truncated,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            }
        } catch (_: Exception) {
        }
    }

    suspend fun fetchServerContentForRemoteCompare(profile: ServerProfile?): NativeNoteDocument? {
        val (resolvedProfile, notice, startGen, vaultName) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                profile == null ||
                cur.remoteUpdateNotice == null
            ) {
                return null
            }
            _state.value = cur.copy(isLoadingRemoteCompare = true)
            Quadruple(profile, cur.remoteUpdateNotice, stateGeneration, cur.activeVault?.name)
        }
        return try {
            val latest = service.readNote(
                profile = resolvedProfile,
                vaultId = notice.vaultId,
                vaultName = vaultName,
                path = notice.path,
                hostId = notice.hostId,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                _state.value = cur.copy(
                    isLoadingRemoteCompare = false,
                    remoteUpdateNotice = notice.copy(
                        version = latest.version,
                        serverContent = latest.content,
                    ),
                )
            }
            latest
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            synchronized(lock) { _state.value = _state.value.copy(isLoadingRemoteCompare = false) }
            handleMutationError(err, startGen)
            null
        } catch (err: Exception) {
            synchronized(lock) { _state.value = _state.value.copy(isLoadingRemoteCompare = false) }
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            null
        }
    }

    suspend fun reloadActiveNoteFromRemoteNotice(profile: ServerProfile?): NativeNoteDocument? {
        val (resolvedProfile, notice, startGen, vaultName) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                profile == null ||
                cur.remoteUpdateNotice == null
            ) {
                return null
            }
            _state.value = cur.copy(isLoadingRemoteCompare = true)
            Quadruple(profile, cur.remoteUpdateNotice, stateGeneration, cur.activeVault?.name)
        }
        return try {
            val latest = service.readNote(
                profile = resolvedProfile,
                vaultId = notice.vaultId,
                vaultName = vaultName,
                path = notice.path,
                hostId = notice.hostId,
            )
            val shouldPersist = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                _state.value = cur.copy(
                    activeDocument = latest,
                    isOfflineMode = false,
                    isLoadingRemoteCompare = false,
                    remoteUpdateNotice = null,
                    conflictBannerMessage = null,
                    statusBannerMessage = "Reloaded latest remote version of ${latest.name}.",
                )
                cur.isAuthenticated
            }
            if (shouldPersist) {
                persistToOptInCacheIfEnabled(latest, resolvedProfile)
            }
            latest
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            synchronized(lock) { _state.value = _state.value.copy(isLoadingRemoteCompare = false) }
            handleMutationError(err, startGen)
            null
        } catch (err: Exception) {
            synchronized(lock) { _state.value = _state.value.copy(isLoadingRemoteCompare = false) }
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            null
        }
    }

    private fun handleRemoteActiveNoteModification(
        profile: ServerProfile,
        vault: NativeNoteVault,
        path: String,
        version: String,
        actorLabel: String,
        changedAt: Long,
        coroutineScope: CoroutineScope?,
    ) {
        val isDirty = isActiveNoteDirtyProvider?.invoke(vault.vaultId, vault.hostId, path) == true
        if (isDirty) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked) {
                    _state.value = cur.copy(
                        remoteUpdateNotice = NativeRemoteNoteUpdateNotice(
                            vaultId = vault.vaultId,
                            hostId = vault.hostId,
                            path = path,
                            version = version,
                            actorLabel = actorLabel.ifBlank { "another client" },
                            changedAt = changedAt,
                            serverContent = null,
                        ),
                    )
                }
            }
        } else {
            coroutineScope?.launch {
                reloadActiveNotePreservingScroll(profile, path)
            }
        }
    }

    private fun sseVaultKey(serverId: String, hostId: String?, vaultId: String): String =
        "${serverId.trim().lowercase()}|${hostId.orEmpty()}|$vaultId"

    private fun handleVaultSSEReconnected(
        profile: ServerProfile,
        coroutineScope: CoroutineScope? = scope,
    ) {
        scheduleSilentTreeRefresh(profile, delayMs = 80L, coroutineScope = coroutineScope)
        val activePath = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !cur.isAuthenticated || cur.activeVault == null) null
            else cur.activeDocument?.path
        } ?: return
        // Check both clean and dirty open notes: clean notes reload in place preserving scroll;
        // changed dirty notes raise the non-destructive "Updated remotely" banner without clobbering.
        coroutineScope?.launch {
            reloadActiveNotePreservingScroll(profile, activePath)
        }
    }

    /** Reloads active note in place WITHOUT setting `isLoadingNote = true`, preserving scroll position. */
    private suspend fun reloadActiveNotePreservingScroll(profile: ServerProfile, path: String) {
        val (vault, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                cur.activeVault == null
            ) {
                return
            }
            cur.activeVault to stateGeneration
        }
        try {
            val latest = service.readNote(profile, vault.vaultId, vault.name, path, vault.hostId)
            val isDirtyNow = isActiveNoteDirtyProvider?.invoke(vault.vaultId, vault.hostId, path) == true
            val applied = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId ||
                    cur.activeDocument?.path != path
                ) {
                    return
                }
                if (isDirtyNow) {
                    val remoteChanged = latest.version != cur.activeDocument.version ||
                        (latest.version.isEmpty() && latest.content != cur.activeDocument.content)
                    if (remoteChanged) {
                        val actorLabel = latest.lastActor?.trim()?.takeIf { it.isNotEmpty() } ?: "another client"
                        _state.value = cur.copy(
                            remoteUpdateNotice = NativeRemoteNoteUpdateNotice(
                                vaultId = vault.vaultId,
                                hostId = vault.hostId,
                                path = path,
                                version = latest.version,
                                actorLabel = actorLabel,
                                changedAt = latest.lastUpdatedAt ?: clockMs(),
                                serverContent = latest.content,
                            ),
                        )
                    }
                    false
                } else {
                    val needsUpdate = cur.activeDocument.version != latest.version ||
                        cur.activeDocument.content != latest.content ||
                        cur.activeDocument.isOfflineFallback
                    if (needsUpdate) {
                        _state.value = cur.copy(
                            activeDocument = latest,
                            isOfflineMode = false,
                            remoteUpdateNotice = null,
                        )
                        true
                    } else {
                        _state.value = cur.copy(
                            isOfflineMode = false,
                            remoteUpdateNotice = null,
                        )
                        false
                    }
                }
            }
            if (applied) {
                persistToOptInCacheIfEnabled(latest, profile)
                onCleanActiveNoteReloaded?.invoke(latest)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else if (err is NativeNotesError.ServerError && err.statusCode == 404) {
                val isDirtyNow = isActiveNoteDirtyProvider?.invoke(vault.vaultId, vault.hostId, path) == true
                synchronized(lock) {
                    val cur = _state.value
                    val active = cur.activeDocument
                    if (!cur.isLocked &&
                        stateGeneration == startGen &&
                        cur.activeVault?.vaultId == vault.vaultId &&
                        cur.activeVault.hostId == vault.hostId &&
                        active?.path == path
                    ) {
                        _state.value = if (isDirtyNow) {
                            cur.copy(
                                conflictBannerMessage = "This note was deleted remotely. Your unsaved draft is still in memory.",
                            )
                        } else {
                            cur.copy(
                                activeDocument = null,
                                remoteUpdateNotice = null,
                                statusBannerMessage = "\"${active.title}\" was deleted remotely.",
                            )
                        }
                    }
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun scheduleSilentTreeRefresh(
        profile: ServerProfile,
        delayMs: Long = 240L,
        coroutineScope: CoroutineScope? = scope,
    ) {
        val targetScope = coroutineScope ?: return
        val startGen = synchronized(lock) {
            sseTreeRefreshJob?.cancel()
            sseTreeRefreshJob = null
            if (_state.value.isLocked) return
            stateGeneration
        }
        val job = targetScope.launch {
            if (delayMs > 0L) delay(delayMs)
            val ok = synchronized(lock) { !_state.value.isLocked && stateGeneration == startGen }
            if (ok) refreshTreeSilently(profile)
        }
        synchronized(lock) {
            if (!_state.value.isLocked && stateGeneration == startGen) {
                sseTreeRefreshJob = job
            } else {
                job.cancel()
            }
        }
    }

    private fun beginMutation(profile: ServerProfile?): Triple<ServerProfile, NativeNoteVault, Long>? =
        synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                profile == null ||
                cur.activeVault == null
            ) {
                return null
            }
            _state.value = cur.copy(isMutatingVault = true, errorMessage = null)
            Triple(profile, cur.activeVault, stateGeneration)
        }

    private fun endMutation() = synchronized(lock) {
        val cur = _state.value
        if (cur.isMutatingVault) {
            _state.value = cur.copy(isMutatingVault = false)
        }
    }

    private fun handleMutationError(err: NativeNotesError, startGen: Long) {
        if (err == NativeNotesError.Unauthorized) {
            handleUnauthorizedFromMutation(err, startGen)
            return
        }
        synchronized(lock) {
            val cur = _state.value
            if (!cur.isLocked && stateGeneration == startGen) {
                _state.value = cur.copy(errorMessage = err.userMessage)
            }
        }
    }

    private fun handleUnauthorizedFromMutation(err: NativeNotesError, startGen: Long) {
        val notify = synchronized(lock) {
            if (_state.value.isLocked || stateGeneration != startGen) return
            clearAllLocked(authenticated = false, errorMessage = err.userMessage)
            true
        }
        if (notify) onUnauthorized?.invoke()
    }

    private fun stopVaultEventsLocked() {
        sseGeneration += 1L
        sseJob?.cancel()
        sseJob = null
        sseTreeRefreshJob?.cancel()
        sseTreeRefreshJob = null
        if (_state.value.sseState != NativeVaultSSEState.Disconnected) {
            _state.value = _state.value.copy(sseState = NativeVaultSSEState.Disconnected)
        }
    }

    private fun updateEntryFlagLocked(path: String, pinned: Boolean?, starred: Boolean?) {
        val cur = _state.value
        var changed = false
        val updated = cur.entries.map { entry ->
            if (!entry.isDir && entry.path == path) {
                changed = true
                entry.copy(
                    pinned = pinned ?: entry.pinned,
                    starred = starred ?: entry.starred,
                )
            } else {
                entry
            }
        }
        if (!changed) return
        _state.value = cur.copy(
            entries = updated,
            treeNodes = NativeVaultTreeBuilder.buildTree(updated),
        )
    }

    private fun remapInMemoryPathsLocked(fromPath: String, toPath: String) {
        val cur = _state.value
        val remappedDoc = cur.activeDocument?.let { doc ->
            val nextPath = NativeNotesTreePathHelper.remapPathOnRename(doc.path, fromPath, toPath)
            if (nextPath != null && nextPath != doc.path) {
                doc.copy(
                    path = nextPath,
                    name = NativeNotesPathPolicy.baseName(nextPath),
                    title = doc.frontmatter.title?.takeIf { it.isNotBlank() }
                        ?: NativeNotesPathPolicy.displayTitle(nextPath),
                )
            } else {
                doc
            }
        }
        val remappedHistory = cur.navHistory.remappingRenamed(fromPath, toPath)
        val remappedEmbeds = LinkedHashMap<String, String>()
        for ((k, v) in cur.embeddedNoteContents) {
            val mappedKey = NativeNotesTreePathHelper.remapPathOnRename(k, fromPath, toPath)
            if (mappedKey != null) remappedEmbeds[mappedKey] = v
        }
        val remappedFailedEmbeds = cur.failedEmbeddedNotePaths.mapNotNullTo(HashSet()) {
            NativeNotesTreePathHelper.remapPathOnRename(it, fromPath, toPath)
        }
        val remappedRecents = cur.recentNotePaths.mapNotNull {
            NativeNotesTreePathHelper.remapPathOnRename(it, fromPath, toPath)
        }
        val remappedNotice = cur.remoteUpdateNotice?.let { notice ->
            val nextPath = NativeNotesTreePathHelper.remapPathOnRename(notice.path, fromPath, toPath)
            if (nextPath != null && nextPath != notice.path) notice.copy(path = nextPath) else notice
        }
        _state.value = cur.copy(
            activeDocument = remappedDoc,
            navHistory = remappedHistory,
            navigationBackstack = remappedHistory.backEntries,
            navigationForwardStack = remappedHistory.forwardEntries,
            embeddedNoteContents = remappedEmbeds,
            failedEmbeddedNotePaths = remappedFailedEmbeds,
            recentNotePaths = remappedRecents,
            remoteUpdateNotice = remappedNotice,
        )
    }

    private fun pruneInMemoryStateUnderDeletedLocked(deletedPath: String) {
        val cur = _state.value
        val nextDoc = cur.activeDocument?.takeUnless {
            NativeNotesTreePathHelper.isPathEqualOrDescendant(it.path, deletedPath)
        }
        val nextNotice = if (nextDoc == null) null else cur.remoteUpdateNotice
        val nextHistory = cur.navHistory.removingDeleted(deletedPath)
        val nextEmbeds = cur.embeddedNoteContents.filterKeys {
            !NativeNotesTreePathHelper.isPathEqualOrDescendant(it, deletedPath)
        }
        val nextFailedEmbeds = cur.failedEmbeddedNotePaths.filterNotTo(HashSet()) {
            NativeNotesTreePathHelper.isPathEqualOrDescendant(it, deletedPath)
        }
        val nextRecents = cur.recentNotePaths.filterNot {
            NativeNotesTreePathHelper.isPathEqualOrDescendant(it, deletedPath)
        }
        _state.value = cur.copy(
            activeDocument = nextDoc,
            remoteUpdateNotice = nextNotice,
            navHistory = nextHistory,
            navigationBackstack = nextHistory.backEntries,
            navigationForwardStack = nextHistory.forwardEntries,
            embeddedNoteContents = nextEmbeds,
            failedEmbeddedNotePaths = nextFailedEmbeds,
            recentNotePaths = nextRecents,
        )
    }

    private fun clearAllLocked(authenticated: Boolean = _state.value.isAuthenticated, errorMessage: String? = null) {
        stopVaultEventsLocked()
        sseConnectedVaultKeys.clear()
        stateGeneration += 1
        noteLoadToken += 1
        searchJob?.cancel()
        searchJob = null
        pendingDailyNoteVaultKey = null
        _state.value = NativeNotesUiState(
            isLocked = _state.value.isLocked,
            isAuthenticated = authenticated,
            errorMessage = errorMessage,
        )
    }

    // ---- PA-458: Backlinks, Tags Tree, Quick Switcher, Daily Note & Git Sync Store Methods ----

    fun setSidebarMode(mode: NativeNotesSidebarMode) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(sidebarMode = mode)
    }

    fun setTagSortMode(mode: NativeTagSortMode) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(tagSortMode = mode)
    }

    fun updateTagFilterQuery(query: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(tagFilterQuery = query)
    }

    fun clearTagFilter() = synchronized(lock) {
        _state.value = _state.value.copy(
            selectedTagFilter = null,
            selectedTagMatchingPaths = emptyList(),
            isLoadingTagMatches = false,
            tagsErrorMessage = null,
        )
    }

    suspend fun loadVaultTags(profile: ServerProfile?, isOnline: Boolean = true) {
        val (resolvedProfile, vault, startGen, selectedTag) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                !isOnline ||
                cur.isOfflineMode ||
                profile == null ||
                cur.activeVault == null
            ) {
                return
            }
            _state.value = cur.copy(isLoadingTags = true, tagsErrorMessage = null)
            Quadruple(profile, cur.activeVault, stateGeneration, cur.selectedTagFilter)
        }
        try {
            val snap = service.fetchVaultTags(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                filterTag = selectedTag,
                hostId = vault.hostId,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId
                ) {
                    return
                }
                _state.value = cur.copy(
                    vaultTags = snap.tags,
                    selectedTagMatchingPaths = if (cur.selectedTagFilter != null) snap.matchingPaths else cur.selectedTagMatchingPaths,
                    isLoadingTags = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(isLoadingTags = false, tagsErrorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isLoadingTags = false, tagsErrorMessage = err.message ?: "Could not load tags.")
                }
            }
        }
    }

    suspend fun selectTagFilter(rawTag: String?, profile: ServerProfile?, isOnline: Boolean = true) {
        val cleanTag = rawTag?.let(NativeTagTreeBuilder::normalizeTag)
        if (cleanTag == null) {
            clearTagFilter()
            return
        }
        val (resolvedProfile, vault, startGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return
            val localMatches = localTagMatchingPathsLocked(cur, cleanTag)
            val canFetch = AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) &&
                cur.isAuthenticated &&
                isOnline &&
                !cur.isOfflineMode &&
                profile != null &&
                cur.activeVault != null
            _state.value = cur.copy(
                selectedTagFilter = cleanTag,
                selectedTagMatchingPaths = localMatches,
                isLoadingTagMatches = canFetch,
                tagsErrorMessage = null,
            )
            if (!canFetch) return
            Triple(profile, cur.activeVault, stateGeneration)
        }
        try {
            val snap = service.fetchVaultTags(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                filterTag = cleanTag,
                hostId = vault.hostId,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId ||
                    cur.selectedTagFilter != cleanTag
                ) {
                    return
                }
                _state.value = cur.copy(
                    vaultTags = if (snap.tags.isNotEmpty() || cur.vaultTags.isEmpty()) snap.tags else cur.vaultTags,
                    selectedTagMatchingPaths = snap.matchingPaths,
                    isLoadingTagMatches = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(isLoadingTagMatches = false, tagsErrorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isLoadingTagMatches = false, tagsErrorMessage = err.message ?: "Could not filter tag.")
                }
            }
        }
    }

    suspend fun jumpToTagFilter(rawTag: String, profile: ServerProfile?, isOnline: Boolean = true) {
        val clean = NativeTagTreeBuilder.normalizeTag(rawTag) ?: return
        setSidebarMode(NativeNotesSidebarMode.TAGS)
        selectTagFilter(clean, profile = profile, isOnline = isOnline)
    }

    suspend fun loadBacklinksAndLinks(
        profile: ServerProfile?,
        notePath: String,
        isOnline: Boolean = true,
    ) {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath)
        val (resolvedProfile, vault, startGen, safePath) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                !isOnline ||
                cur.isOfflineMode ||
                profile == null ||
                cur.activeVault == null ||
                cleanPath == null ||
                !NativeNotesPathPolicy.isMarkdownPath(cleanPath)
            ) {
                _state.value = cur.copy(
                    backlinksSnapshot = null,
                    localLinksSnapshot = null,
                    isLoadingBacklinks = false,
                    backlinksErrorMessage = null,
                )
                return
            }
            _state.value = cur.copy(isLoadingBacklinks = true, backlinksErrorMessage = null)
            Quadruple(profile, cur.activeVault, stateGeneration, cleanPath)
        }

        try {
            val bl = service.fetchBacklinks(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                notePath = safePath,
                includeUnlinked = true,
                hostId = vault.hostId,
            )
            val ll = try {
                service.fetchLocalLinks(
                    profile = resolvedProfile,
                    vaultId = vault.vaultId,
                    notePath = safePath,
                    hostId = vault.hostId,
                )
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                null
            }
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId ||
                    cur.activeDocument?.path != safePath
                ) {
                    return
                }
                _state.value = cur.copy(
                    backlinksSnapshot = bl,
                    localLinksSnapshot = ll,
                    isLoadingBacklinks = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(isLoadingBacklinks = false, backlinksErrorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(
                        isLoadingBacklinks = false,
                        backlinksErrorMessage = err.message ?: "Could not load backlinks.",
                    )
                }
            }
        }
    }

    suspend fun openNoteAtLine(
        profile: ServerProfile?,
        path: String,
        line: Int?,
        pushHistory: Boolean = true,
        isOnline: Boolean = true,
    ) {
        val targetLine = line?.takeIf { it >= 1 }
        val sameDoc = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return
            cur.activeDocument?.path == path
        }
        if (sameDoc && targetLine != null) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked) {
                    _state.value = cur.copy(
                        activeScrollTargetLine = targetLine,
                        scrollTargetNonce = cur.scrollTargetNonce + 1L,
                    )
                }
            }
            return
        }
        openNote(profile = profile, path = path, headingAnchor = null, pushHistory = pushHistory, isOnline = isOnline)
        if (targetLine != null) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && cur.activeDocument?.path == path) {
                    _state.value = cur.copy(
                        activeScrollTargetLine = targetLine,
                        scrollTargetNonce = cur.scrollTargetNonce + 1L,
                    )
                }
            }
        }
    }

    fun clearScrollTargetLine() = synchronized(lock) {
        _state.value = _state.value.copy(activeScrollTargetLine = null)
    }

    suspend fun loadVaultIndexNotes(profile: ServerProfile?, isOnline: Boolean = true) {
        val (resolvedProfile, vault, startGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return
            if (!isOnline || cur.isOfflineMode) {
                if (cur.vaultIndexNotes.isEmpty()) {
                    _state.value = cur.copy(
                        vaultIndexNotes = NativeNotesFuzzyMatcher.syntheticIndexNotes(cur.entries, cur.aliasesByPath),
                    )
                }
                return
            }
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                profile == null ||
                cur.activeVault == null
            ) {
                return
            }
            _state.value = cur.copy(isLoadingIndexNotes = true)
            Triple(profile, cur.activeVault, stateGeneration)
        }
        try {
            val notes = service.fetchVaultIndexNotes(resolvedProfile, vault.vaultId, vault.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId
                ) {
                    return
                }
                val nextAliases = LinkedHashMap<String, List<String>>()
                for (n in notes) {
                    if (n.aliases.isNotEmpty()) nextAliases[n.path] = n.aliases
                }
                _state.value = cur.copy(
                    vaultIndexNotes = notes,
                    aliasesByPath = if (nextAliases.isNotEmpty()) nextAliases else cur.aliasesByPath,
                    isLoadingIndexNotes = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(
                            isLoadingIndexNotes = false,
                            vaultIndexNotes = cur.vaultIndexNotes.ifEmpty {
                                NativeNotesFuzzyMatcher.syntheticIndexNotes(cur.entries, cur.aliasesByPath)
                            },
                        )
                    }
                }
            }
        } catch (_: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(
                        isLoadingIndexNotes = false,
                        vaultIndexNotes = cur.vaultIndexNotes.ifEmpty {
                            NativeNotesFuzzyMatcher.syntheticIndexNotes(cur.entries, cur.aliasesByPath)
                        },
                    )
                }
            }
        }
    }

    fun requestDailyNoteOnAppear(vaultId: String, hostId: String?) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        pendingDailyNoteVaultKey = "${hostId ?: "local"}:$vaultId"
        _state.value = cur.copy(openNoteRequestNonce = cur.openNoteRequestNonce + 1L)
    }

    fun consumePendingDailyNote(vaultId: String, hostId: String?): Boolean = synchronized(lock) {
        val key = "${hostId ?: "local"}:$vaultId"
        if (pendingDailyNoteVaultKey != key) return@synchronized false
        pendingDailyNoteVaultKey = null
        true
    }

    suspend fun openTodayDailyNote(
        profile: ServerProfile?,
        epochMs: Long = clockMs(),
        timeZone: TimeZone = TimeZone.getDefault(),
        isOnline: Boolean = true,
        treePreferences: NativeNotesTreePreferences? = null,
    ): NativePeriodicNoteResult? {
        val (resolvedProfile, vault, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked)) {
                _state.value = cur.copy(errorMessage = NativeNotesError.AppLocked.userMessage)
                return null
            }
            if (!cur.isAuthenticated || profile == null || cur.activeVault == null) return null
            if (!isOnline || cur.isOfflineMode) {
                _state.value = cur.copy(
                    statusBannerMessage = "Offline — reconnect to create or open today's Daily Note.",
                )
                return null
            }
            _state.value = cur.copy(isOpeningDailyNote = true, errorMessage = null)
            Triple(profile, cur.activeVault, stateGeneration)
        }
        val isoDate = NativeDailyNoteDateFormatter.isoDateString(epochMs, timeZone)
        val offsetMin = timeZone.getOffset(epochMs) / 60_000
        return try {
            val result = service.openPeriodicNote(
                profile = resolvedProfile,
                vaultId = vault.vaultId,
                kind = NativePeriodicNoteKind.DAILY,
                date = isoDate,
                createIfMissing = true,
                timeZone = timeZone.id,
                timezoneOffsetMinutes = offsetMin,
                hostId = vault.hostId,
            )
            val stillValid = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId
                ) {
                    false
                } else {
                    _state.value = cur.copy(isOpeningDailyNote = false)
                    true
                }
            }
            if (!stillValid) return null
            if (result.created) {
                refreshTreeSilently(resolvedProfile)
            }
            openNote(
                profile = resolvedProfile,
                path = result.path,
                headingAnchor = null,
                pushHistory = true,
                isOnline = true,
            )
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    treePreferences?.setLastOpenedNotePath(
                        notePath = result.path,
                        serverId = resolvedProfile.id,
                        hostId = vault.hostId,
                        vaultId = vault.vaultId,
                        isLocked = cur.isLocked,
                    )
                    if (result.created) {
                        _state.value = cur.copy(
                            statusBannerMessage = if (result.createdFromTemplate) {
                                "Created today's Daily Note from template."
                            } else {
                                "Created today's Daily Note ($isoDate)."
                            },
                        )
                    }
                }
            }
            result
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            synchronized(lock) { _state.value = _state.value.copy(isOpeningDailyNote = false) }
            handleMutationError(err, startGen)
            null
        } catch (err: Exception) {
            synchronized(lock) { _state.value = _state.value.copy(isOpeningDailyNote = false) }
            handleMutationError(NativeNotesError.Offline(err.message.orEmpty()), startGen)
            null
        }
    }

    suspend fun refreshSyncStatus(profile: ServerProfile?, isOnline: Boolean = true) {
        val (resolvedProfile, vault, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                !isOnline ||
                cur.isOfflineMode ||
                profile == null ||
                cur.activeVault == null ||
                !cur.activeVault.isGitRepo
            ) {
                return
            }
            _state.value = cur.copy(isLoadingSyncStatus = true, syncActionError = null)
            Triple(profile, cur.activeVault, stateGeneration)
        }
        try {
            val status = service.fetchVaultSyncStatus(resolvedProfile, vault.vaultId, vault.hostId)
            val shouldLoadConflicts = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId
                ) {
                    return
                }
                _state.value = cur.copy(
                    syncStatus = status,
                    syncConflicts = if (status.hasConflicts) cur.syncConflicts else null,
                    isLoadingSyncStatus = false,
                )
                status.hasConflicts
            }
            if (shouldLoadConflicts) {
                loadSyncConflicts(resolvedProfile, isOnline = isOnline)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(isLoadingSyncStatus = false, syncActionError = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isLoadingSyncStatus = false, syncActionError = err.message ?: "Could not check git sync.")
                }
            }
        }
    }

    suspend fun triggerSyncNow(profile: ServerProfile?, isOnline: Boolean = true): NativeVaultSyncStatus? {
        val (resolvedProfile, vault, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                !isOnline ||
                cur.isOfflineMode ||
                profile == null ||
                cur.activeVault == null ||
                !cur.activeVault.isGitRepo ||
                cur.isSyncingVault
            ) {
                return null
            }
            _state.value = cur.copy(isSyncingVault = true, syncActionError = null)
            Triple(profile, cur.activeVault, stateGeneration)
        }
        return try {
            val updated = service.triggerVaultSyncNow(resolvedProfile, vault.vaultId, vault.hostId)
            val valid = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId
                ) {
                    false
                } else {
                    _state.value = cur.copy(
                        syncStatus = updated,
                        syncConflicts = if (updated.hasConflicts) cur.syncConflicts else null,
                        isSyncingVault = false,
                    )
                    true
                }
            }
            if (!valid) return null
            if (updated.hasConflicts) {
                loadSyncConflicts(resolvedProfile, isOnline = true)
            } else {
                refreshTreeSilently(resolvedProfile)
            }
            updated
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(isSyncingVault = false, syncActionError = err.userMessage)
                    }
                }
            }
            null
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isSyncingVault = false, syncActionError = err.message ?: "Sync failed.")
                }
            }
            null
        }
    }

    suspend fun toggleSyncPaused(profile: ServerProfile?, isOnline: Boolean = true): NativeVaultSyncStatus? {
        val (resolvedProfile, vault, startGen, nextPaused) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                !isOnline ||
                cur.isOfflineMode ||
                profile == null ||
                cur.activeVault == null ||
                !cur.activeVault.isGitRepo ||
                cur.isUpdatingSyncPause
            ) {
                return null
            }
            val targetPaused = !(cur.syncStatus?.paused ?: false)
            _state.value = cur.copy(isUpdatingSyncPause = true, syncActionError = null)
            Quadruple(profile, cur.activeVault, stateGeneration, targetPaused)
        }
        return try {
            val updatedVault = service.setVaultSyncPaused(resolvedProfile, vault.vaultId, nextPaused, vault.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId
                ) {
                    return null
                }
                val resolvedSync = updatedVault.syncStatus ?: cur.syncStatus?.copy(
                    state = if (nextPaused) {
                        NativeVaultSyncState.PAUSED
                    } else if (cur.syncStatus.hasConflicts) {
                        NativeVaultSyncState.CONFLICT
                    } else {
                        NativeVaultSyncState.IDLE
                    },
                    paused = nextPaused,
                )
                _state.value = cur.copy(
                    activeVault = updatedVault,
                    syncStatus = resolvedSync,
                    isUpdatingSyncPause = false,
                )
                resolvedSync
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(isUpdatingSyncPause = false, syncActionError = err.userMessage)
                    }
                }
            }
            null
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isUpdatingSyncPause = false, syncActionError = err.message ?: "Could not update pause state.")
                }
            }
            null
        }
    }

    suspend fun loadSyncConflicts(profile: ServerProfile?, isOnline: Boolean = true) {
        val (resolvedProfile, vault, startGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated ||
                !isOnline ||
                cur.isOfflineMode ||
                profile == null ||
                cur.activeVault == null ||
                !cur.activeVault.isGitRepo
            ) {
                return
            }
            _state.value = cur.copy(isLoadingSyncConflicts = true)
            Triple(profile, cur.activeVault, stateGeneration)
        }
        try {
            val snap = service.fetchVaultSyncConflicts(resolvedProfile, vault.vaultId, vault.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    cur.activeVault?.vaultId != vault.vaultId ||
                    cur.activeVault.hostId != vault.hostId
                ) {
                    return
                }
                _state.value = cur.copy(syncConflicts = snap, isLoadingSyncConflicts = false)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                handleUnauthorizedFromMutation(err, startGen)
            } else {
                synchronized(lock) {
                    if (!_state.value.isLocked && stateGeneration == startGen) {
                        _state.value = _state.value.copy(isLoadingSyncConflicts = false)
                    }
                }
            }
        } catch (_: Exception) {
            synchronized(lock) {
                if (!_state.value.isLocked && stateGeneration == startGen) {
                    _state.value = _state.value.copy(isLoadingSyncConflicts = false)
                }
            }
        }
    }

    fun applyLiveSyncStatus(
        status: NativeVaultSyncStatus,
        profile: ServerProfile?,
        coroutineScope: CoroutineScope? = scope,
    ) {
        val shouldFetchConflicts = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return
            _state.value = cur.copy(
                syncStatus = status,
                syncConflicts = if (status.hasConflicts) cur.syncConflicts else null,
            )
            status.hasConflicts
        }
        if (shouldFetchConflicts && profile != null) {
            coroutineScope?.launch {
                loadSyncConflicts(profile, isOnline = true)
            }
        }
    }

    private fun updatedRecentPaths(existing: List<String>, rawPath: String): List<String> {
        val clean = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPath) ?: return existing
        val next = ArrayList<String>(minOf(50, existing.size + 1))
        next.add(clean)
        for (p in existing) {
            if (p != clean) {
                next.add(p)
                if (next.size >= 50) break
            }
        }
        return next
    }

    private fun localTagMatchingPathsLocked(state: NativeNotesUiState, normalizedTag: String): List<String> {
        val prefix = "$normalizedTag/"
        return state.vaultIndexNotes
            .filter { note -> note.tags.any { it == normalizedTag || it.startsWith(prefix) } }
            .map { it.path }
            .sortedBy { it.lowercase() }
    }

    private fun applyOfflineTreeFallback(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String,
        hostId: String?,
        reason: String,
    ) {
        val cache = offlineCache
        if (cache == null || !cache.isEnabled) {
            synchronized(lock) {
                _state.value = _state.value.copy(
                    isOfflineMode = true,
                    isLoadingTree = false,
                    activeVault = NativeNoteVault(
                        vaultId = vaultId,
                        name = vaultName,
                        hostId = hostId,
                        isOfflineFallback = true,
                    ),
                    entries = emptyList(),
                    treeNodes = emptyList(),
                    statusBannerMessage = "Offline — enable \"Cache Recent Notes Offline\" in Settings to read notes offline.",
                )
            }
            return
        }
        val cached = cache.notes(profile.id.trim().lowercase())
        val synthetic = NativeVaultTreeBuilder.syntheticEntries(cached, vaultId, hostId)
        val tree = NativeVaultTreeBuilder.buildTree(synthetic)
        synchronized(lock) {
            _state.value = _state.value.copy(
                isOfflineMode = true,
                isLoadingTree = false,
                activeVault = NativeNoteVault(
                    vaultId = vaultId,
                    name = vaultName,
                    hostId = hostId,
                    isOfflineFallback = true,
                ),
                entries = synthetic,
                treeNodes = tree,
                statusBannerMessage = if (synthetic.isEmpty()) "No cached notes for this vault yet." else reason,
            )
        }
    }

    private fun findCachedNote(
        serverId: String,
        hostId: String?,
        vaultId: String,
        path: String,
    ): OfflineCachedNote? {
        val cache = offlineCache ?: return null
        if (!cache.isEnabled) return null
        return cache.notes(serverId).firstOrNull {
            it.hostId == hostId && it.vaultId == vaultId && it.path == path
        }
    }

    private fun makeDocument(cached: OfflineCachedNote): NativeNoteDocument =
        NativeNoteDocument.fromRaw(
            vaultId = cached.vaultId,
            vaultName = cached.vaultName,
            hostId = cached.hostId,
            path = cached.path,
            titleOverride = cached.title,
            content = cached.markdown,
            version = cached.version.orEmpty(),
            size = cached.approximateBytes,
            mtimeMs = cached.updatedAtMs.toDouble(),
            isOfflineFallback = true,
            truncated = cached.truncated,
            mastery = cached.mastery,
            lastReviewed = cached.lastReviewed,
            nextReview = cached.nextReview,
            track = cached.track,
            trackTitle = cached.trackTitle,
        )

    private fun persistToOptInCacheIfEnabled(doc: NativeNoteDocument, profile: ServerProfile) {
        val cache = offlineCache ?: return
        val allowed = synchronized(lock) { !_state.value.isLocked && _state.value.isAuthenticated }
        if (!allowed || !cache.isEnabled) return
        if (!NativeNotesPathPolicy.isMarkdownPath(doc.path) || NativeNotesPathPolicy.isForbiddenSystemPath(doc.path)) {
            return
        }
        val serverId = profile.id.trim().lowercase()
        val (boundedMarkdown, wasTruncated) = NativeNotesTextUtils.sanitizeAndTruncateUtf8(
            doc.content,
            OfflineNotesLimits.MAX_BRIDGE_MARKDOWN_BYTES,
        )
        val req = OfflineNoteSyncRequest(
            serverId = serverId,
            hostId = doc.hostId,
            vaultId = doc.vaultId,
            vaultName = doc.vaultName?.let {
                NativeNotesTextUtils.sanitizeSingleLine(it, OfflineNotesLimits.MAX_VAULT_NAME_LENGTH, "")
                    .ifEmpty { null }
            },
            path = doc.path,
            title = NativeNotesTextUtils.sanitizeSingleLine(doc.title, OfflineNotesLimits.MAX_TITLE_LENGTH),
            markdown = boundedMarkdown,
            version = NativeNotesTextUtils.sanitizeVersion(doc.version),
            mastery = doc.mastery,
            lastReviewed = doc.lastReviewed,
            nextReview = doc.nextReview,
            track = doc.track?.let {
                NativeNotesTextUtils.sanitizeSingleLine(it, OfflineNotesLimits.MAX_TRACK_LENGTH, "").ifEmpty { null }
            },
            trackTitle = doc.trackTitle?.let {
                NativeNotesTextUtils.sanitizeSingleLine(it, OfflineNotesLimits.MAX_TRACK_LENGTH, "").ifEmpty { null }
            },
            updatedAtMs = if (doc.mtimeMs > 0.0) doc.mtimeMs.toLong() else clockMs(),
            truncated = wasTruncated || doc.truncated,
        )
        cache.upsert(req, serverId = serverId)
    }

    private data class Quadruple<A, B, C, D>(val first: A, val second: B, val third: C, val fourth: D)

    companion object {
        /**
         * Formats an Obsidian wikilink pointing unambiguously to [doc]'s vault-relative path
         * (without Markdown extension), using [doc.title] as the display alias when it differs.
         * Falls back to plain text if the path contains wikilink delimiter characters.
         */
        fun formatWikilinkForDocument(doc: NativeNoteDocument): String {
            val targetNoExt = NativeNotesPathPolicy.stripMarkdownExtension(doc.path).trim()
            val display = doc.title
                .replace('\n', ' ')
                .replace('\r', ' ')
                .replace('[', '(')
                .replace(']', ')')
                .replace('|', '-')
                .trim()
            if (targetNoExt.isEmpty() ||
                targetNoExt.contains('[') ||
                targetNoExt.contains(']') ||
                targetNoExt.contains('|') ||
                targetNoExt.contains('\n') ||
                targetNoExt.contains('\r')
            ) {
                return display.ifEmpty { NativeNotesPathPolicy.displayTitle(doc.path) }
            }
            return if (display.isNotEmpty() && !display.equals(targetNoExt, ignoreCase = true)) {
                "[[$targetNoExt|$display]]"
            } else {
                "[[$targetNoExt]]"
            }
        }
    }
}
