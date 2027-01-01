package com.shifamily.pocketagent.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import java.util.Calendar
import java.util.GregorianCalendar
import java.util.Locale
import java.util.TimeZone

// ---- Native Notes PKM Navigation & Git Sync Models & Pure Logic (PA-458) ----

/** Sidebar switcher mode for the Native Notes browser (`Files | Tags`). */
enum class NativeNotesSidebarMode(val label: String) {
    FILES("Files"),
    TAGS("Tags"),
}

// ---- Backlinks & Local Outgoing Links (`GET .../backlinks`, `GET .../links`) ----

enum class NativeNoteBacklinkSyntax(val wire: String) {
    WIKILINK("wikilink"),
    MARKDOWN("markdown"),
    ;

    companion object {
        fun fromWire(raw: String?): NativeNoteBacklinkSyntax = when (raw?.lowercase()) {
            "markdown" -> MARKDOWN
            else -> WIKILINK
        }
    }
}

data class NativeNoteBacklinkMatch(
    val line: Int,
    val context: String,
    val matchStart: Int,
    val matchEnd: Int,
    val rawText: String,
    val syntax: NativeNoteBacklinkSyntax = NativeNoteBacklinkSyntax.WIKILINK,
    val isEmbed: Boolean = false,
    val heading: String? = null,
    val blockRef: String? = null,
    val displayText: String? = null,
    val occurrenceIndex: Int = 0,
) {
    val id: String = "L$line:$matchStart-$matchEnd:$occurrenceIndex"
}

data class NativeNoteBacklinkFileGroup(
    val sourcePath: String,
    val sourceTitle: String,
    val sourceVersion: String = "",
    val matches: List<NativeNoteBacklinkMatch>,
)

data class NativeNoteUnlinkedMentionMatch(
    val line: Int,
    val context: String,
    val matchStart: Int,
    val matchEnd: Int,
    val matchedText: String,
    val matchedTerm: String,
    val occurrenceIndex: Int = 0,
) {
    val id: String = "U$line:$matchStart-$matchEnd:$occurrenceIndex"
}

data class NativeNoteUnlinkedMentionFileGroup(
    val sourcePath: String,
    val sourceTitle: String,
    val sourceVersion: String = "",
    val matches: List<NativeNoteUnlinkedMentionMatch>,
)

data class NativeNoteBacklinksSnapshot(
    val vaultId: String,
    val targetPath: String,
    val targetTitle: String,
    val aliases: List<String> = emptyList(),
    val linkedCount: Int,
    val linkedFileCount: Int,
    val unlinkedCount: Int,
    val unlinkedFileCount: Int,
    val linked: List<NativeNoteBacklinkFileGroup>,
    val unlinked: List<NativeNoteUnlinkedMentionFileGroup>,
) {
    val totalMentionCount: Int get() = linkedCount + unlinkedCount
}

data class NativeNoteLocalLinkNode(
    val path: String,
    val title: String,
    val count: Int,
)

data class NativeNoteLocalLinksSnapshot(
    val vaultId: String,
    val targetPath: String,
    val targetTitle: String,
    val incoming: List<NativeNoteLocalLinkNode>,
    val outgoing: List<NativeNoteLocalLinkNode>,
) {
    val outgoingCount: Int get() = outgoing.size
    val incomingCount: Int get() = incoming.size
}

// ---- Nested Tags Tree (`GET .../tags`, mirrors `apps/web/src/notes/tag-tree.ts`) ----

data class NativeVaultTagItem(
    val tag: String,
    val count: Int,
    val directCount: Int = 0,
    val occurrenceCount: Int = 0,
)

data class NativeVaultTagsSnapshot(
    val vaultId: String,
    val tags: List<NativeVaultTagItem>,
    val filteredTag: String? = null,
    val matchingPaths: List<String> = emptyList(),
)

data class NativeTagTreeNode(
    val segment: String,
    val fullTag: String,
    val count: Int,
    val directCount: Int = 0,
    val occurrenceCount: Int = 0,
    val children: List<NativeTagTreeNode> = emptyList(),
)

enum class NativeTagSortMode(val label: String) {
    COUNT("Count"),
    NAME("A–Z"),
}

/** Pure-JVM port of `apps/web/src/notes/tag-tree.ts`. */
object NativeTagTreeBuilder {
    fun normalizeTag(raw: String): String? {
        val cleaned = raw.trim().trimStart('#').trim('/').lowercase(Locale.ROOT)
        if (cleaned.isEmpty() || cleaned.toByteArray(Charsets.UTF_8).size > 256) return null
        if (cleaned.any { Character.isISOControl(it) || it == '\n' || it == '\r' }) return null
        val segments = cleaned.split('/').filter { it.isNotEmpty() }
        if (segments.isEmpty()) return null
        return segments.joinToString("/")
    }

    private class MutableTagNode(
        val segment: String,
        val fullTag: String,
        var count: Int = 0,
        var directCount: Int = 0,
        var occurrenceCount: Int = 0,
    ) {
        val children = ArrayList<MutableTagNode>()

        fun freeze(sortBy: NativeTagSortMode): NativeTagTreeNode {
            val sortedChildren = children
                .map { it.freeze(sortBy) }
                .sortedWith(comparatorFor(sortBy))
            return NativeTagTreeNode(
                segment = segment,
                fullTag = fullTag,
                count = count,
                directCount = directCount,
                occurrenceCount = occurrenceCount,
                children = sortedChildren,
            )
        }
    }

    private fun comparatorFor(sortBy: NativeTagSortMode): Comparator<NativeTagTreeNode> =
        Comparator { a, b ->
            if (sortBy == NativeTagSortMode.COUNT && b.count != a.count) {
                return@Comparator b.count.compareTo(a.count)
            }
            a.segment.compareTo(b.segment, ignoreCase = true)
                .takeIf { it != 0 } ?: a.fullTag.compareTo(b.fullTag)
        }

    fun buildTree(
        tags: List<NativeVaultTagItem>,
        sortBy: NativeTagSortMode = NativeTagSortMode.COUNT,
    ): List<NativeTagTreeNode> {
        val byFull = LinkedHashMap<String, MutableTagNode>()
        val roots = ArrayList<MutableTagNode>()

        val ordered = tags.mapNotNull { item ->
            val norm = normalizeTag(item.tag) ?: return@mapNotNull null
            item.copy(tag = norm)
        }.sortedWith(
            compareBy<NativeVaultTagItem> { it.tag.count { ch -> ch == '/' } }
                .thenBy { it.tag },
        )

        fun ensureNode(fullTag: String, item: NativeVaultTagItem? = null): MutableTagNode {
            val existing = byFull[fullTag]
            if (existing != null) {
                if (item != null) {
                    existing.count = maxOf(0, item.count)
                    existing.directCount = maxOf(0, item.directCount)
                    existing.occurrenceCount = maxOf(0, item.occurrenceCount)
                }
                return existing
            }
            val slash = fullTag.lastIndexOf('/')
            val segment = if (slash >= 0) fullTag.substring(slash + 1) else fullTag
            val node = MutableTagNode(
                segment = segment,
                fullTag = fullTag,
                count = maxOf(0, item?.count ?: 0),
                directCount = maxOf(0, item?.directCount ?: 0),
                occurrenceCount = maxOf(0, item?.occurrenceCount ?: 0),
            )
            byFull[fullTag] = node
            if (slash >= 0) {
                val parent = ensureNode(fullTag.substring(0, slash))
                parent.children.add(node)
            } else {
                roots.add(node)
            }
            return node
        }

        for (item in ordered) {
            ensureNode(item.tag, item)
        }

        return roots.map { it.freeze(sortBy) }.sortedWith(comparatorFor(sortBy))
    }

    fun filterTree(nodes: List<NativeTagTreeNode>, rawQuery: String): List<NativeTagTreeNode> {
        val needle = rawQuery.trim().trimStart('#').lowercase(Locale.ROOT)
        if (needle.isEmpty()) return nodes

        fun visit(list: List<NativeTagTreeNode>): List<NativeTagTreeNode> {
            val out = ArrayList<NativeTagTreeNode>()
            for (node in list) {
                val selfMatches = node.fullTag.lowercase(Locale.ROOT).contains(needle)
                val matchingChildren = visit(node.children)
                if (selfMatches || matchingChildren.isNotEmpty()) {
                    out.add(
                        node.copy(
                            children = if (selfMatches && matchingChildren.isEmpty()) {
                                node.children
                            } else {
                                matchingChildren
                            },
                        ),
                    )
                }
            }
            return out
        }

        return visit(nodes)
    }
}

// ---- Vault Index & Fuzzy Quick Switcher (`GET .../index/notes`, mirrors `apps/web/src/notes/fuzzy-match.ts`) ----

data class NativeVaultIndexNote(
    val path: String,
    val title: String,
    val aliases: List<String> = emptyList(),
    val tags: List<String> = emptyList(),
    val isMarkdown: Boolean = true,
    val mtimeMs: Double = 0.0,
)

data class NativeFuzzyScoreResult(
    val score: Double,
    val indices: List<Int>,
)

enum class NativeQuickSwitcherMatchedField {
    TITLE,
    ALIAS,
    PATH,
    RECENT,
}

data class NativeQuickSwitcherMatch(
    val note: NativeVaultIndexNote,
    val score: Double,
    val matchedField: NativeQuickSwitcherMatchedField,
    val matchedAlias: String? = null,
    val titleIndices: List<Int> = emptyList(),
    val aliasIndices: List<Int> = emptyList(),
    val pathIndices: List<Int> = emptyList(),
)

/** Pure-JVM port of `apps/web/src/notes/fuzzy-match.ts` for Vault Quick Switcher (`Ctrl+O`). */
object NativeNotesFuzzyMatcher {
    private fun isBoundaryChar(ch: Char): Boolean =
        ch == '/' || ch == '\\' || ch == '-' || ch == '_' || ch == ' ' || ch == '.'

    private fun isCamelBoundary(prev: Char, cur: Char): Boolean =
        cur in 'A'..'Z' && prev in 'a'..'z'

    fun fuzzyMatchString(needleRaw: String, haystack: String): NativeFuzzyScoreResult? {
        val needle = needleRaw.trim().lowercase(Locale.ROOT)
        if (needle.isEmpty()) return NativeFuzzyScoreResult(0.0, emptyList())
        if (haystack.isEmpty()) return null

        val hayLower = haystack.lowercase(Locale.ROOT)
        val nLen = needle.length
        val hLen = hayLower.length
        if (nLen > hLen) return null

        val exactSubIdx = hayLower.indexOf(needle)
        if (exactSubIdx != -1) {
            val indices = List(nLen) { k -> exactSubIdx + k }
            var score = nLen * 16.0
            score += when {
                exactSubIdx == 0 && nLen == hLen -> 120.0
                exactSubIdx == 0 -> 75.0
                isBoundaryChar(haystack[exactSubIdx - 1]) -> 55.0
                else -> 25.0
            }
            score -= minOf(30.0, (hLen - nLen) * 0.5)
            return NativeFuzzyScoreResult(score, indices)
        }

        val indices = ArrayList<Int>(nLen)
        var qi = 0
        var score = 0.0
        var prevIdx = -1
        var consecutive = 0

        var hi = 0
        while (hi < hLen && qi < nLen) {
            if (hayLower[hi] != needle[qi]) {
                hi += 1
                continue
            }

            var chosen = hi
            if (hi > 0 && !isBoundaryChar(haystack[hi - 1]) && prevIdx != hi - 1) {
                val alt = findNextBoundaryMatch(haystack, hayLower, needle, qi, hi + 1)
                if (alt != -1) {
                    chosen = alt
                    hi = alt
                }
            }

            indices.add(chosen)
            var charScore = 8.0
            if (chosen == 0) {
                charScore += 18.0
            } else if (isBoundaryChar(haystack[chosen - 1])) {
                charScore += 14.0
            } else if (isCamelBoundary(haystack[chosen - 1], haystack[chosen])) {
                charScore += 10.0
            }

            if (prevIdx != -1 && chosen == prevIdx + 1) {
                consecutive += 1
                charScore += minOf(18.0, consecutive * 6.0)
            } else {
                consecutive = 0
                if (prevIdx != -1) {
                    charScore -= minOf(8.0, (chosen - prevIdx - 1) * 0.6)
                }
            }

            score += charScore
            prevIdx = chosen
            qi += 1
            hi += 1
        }

        if (qi < nLen) return null
        score -= minOf(25.0, (hLen - nLen) * 0.35)
        return NativeFuzzyScoreResult(score, indices)
    }

    fun rankNotes(
        notes: List<NativeVaultIndexNote>,
        queryRaw: String,
        recentPaths: List<String> = emptyList(),
        limit: Int = 60,
    ): List<NativeQuickSwitcherMatch> {
        val clampedLimit = maxOf(1, limit)
        val query = queryRaw.trim()
        val recentRank = HashMap<String, Int>(recentPaths.size)
        for ((idx, path) in recentPaths.withIndex()) {
            if (!recentRank.containsKey(path)) {
                recentRank[path] = idx
            }
        }

        if (query.isEmpty()) {
            val ordered = notes.sortedWith(
                Comparator { a, b ->
                    val ra = recentRank[a.path]
                    val rb = recentRank[b.path]
                    if (ra != null && rb != null) return@Comparator ra.compareTo(rb)
                    if (ra != null) return@Comparator -1
                    if (rb != null) return@Comparator 1
                    if (a.isMarkdown != b.isMarkdown) return@Comparator if (a.isMarkdown) -1 else 1
                    if (a.mtimeMs != b.mtimeMs) return@Comparator b.mtimeMs.compareTo(a.mtimeMs)
                    a.path.compareTo(b.path, ignoreCase = true)
                },
            )
            return ordered.take(clampedLimit).map { note ->
                NativeQuickSwitcherMatch(
                    note = note,
                    score = 0.0,
                    matchedField = NativeQuickSwitcherMatchedField.RECENT,
                )
            }
        }

        val tokens = query.split(Regex("\\s+")).filter { it.isNotEmpty() }
        val scored = ArrayList<NativeQuickSwitcherMatch>()

        for (note in notes) {
            val fullTitle = fuzzyMatchString(query, note.title)
            var bestAlias: Pair<String, NativeFuzzyScoreResult>? = null
            for (alias in note.aliases) {
                val r = fuzzyMatchString(query, alias)
                if (r != null && (bestAlias == null || r.score > bestAlias.second.score)) {
                    bestAlias = alias to r
                }
            }
            val fullPath = fuzzyMatchString(query, note.path)

            var bestScore = Double.NEGATIVE_INFINITY
            var matchedField = NativeQuickSwitcherMatchedField.PATH
            var matchedAlias: String? = null
            var titleIndices: List<Int> = emptyList()
            var aliasIndices: List<Int> = emptyList()
            var pathIndices: List<Int> = emptyList()

            if (fullTitle != null) {
                val s = fullTitle.score * 1.35 + if (note.isMarkdown) 15.0 else 0.0
                if (s > bestScore) {
                    bestScore = s
                    matchedField = NativeQuickSwitcherMatchedField.TITLE
                    matchedAlias = null
                    titleIndices = fullTitle.indices
                    aliasIndices = emptyList()
                    pathIndices = emptyList()
                }
            }
            if (bestAlias != null) {
                val s = bestAlias.second.score * 1.25 + if (note.isMarkdown) 12.0 else 0.0
                if (s > bestScore) {
                    bestScore = s
                    matchedField = NativeQuickSwitcherMatchedField.ALIAS
                    matchedAlias = bestAlias.first
                    titleIndices = emptyList()
                    aliasIndices = bestAlias.second.indices
                    pathIndices = emptyList()
                }
            }
            if (fullPath != null) {
                val s = fullPath.score + if (note.isMarkdown) 10.0 else 0.0
                if (s > bestScore) {
                    bestScore = s
                    matchedField = NativeQuickSwitcherMatchedField.PATH
                    matchedAlias = null
                    titleIndices = emptyList()
                    aliasIndices = emptyList()
                    pathIndices = fullPath.indices
                }
            }

            if (bestScore == Double.NEGATIVE_INFINITY && tokens.size > 1) {
                var tokenSum = 0.0
                var allMatched = true
                val tTitle = ArrayList<List<Int>>()
                val tAlias = ArrayList<List<Int>>()
                val tPath = ArrayList<List<Int>>()
                var pickedAlias: String? = null

                for (tok in tokens) {
                    val tm = fuzzyMatchString(tok, note.title)
                    var am: Pair<String, NativeFuzzyScoreResult>? = null
                    for (alias in note.aliases) {
                        val r = fuzzyMatchString(tok, alias)
                        if (r != null && (am == null || r.score > am.second.score)) {
                            am = alias to r
                        }
                    }
                    val pm = fuzzyMatchString(tok, note.path)
                    if (tm == null && am == null && pm == null) {
                        allMatched = false
                        break
                    }
                    val ts = tm?.let { it.score * 1.3 } ?: Double.NEGATIVE_INFINITY
                    val asScore = am?.let { it.second.score * 1.2 } ?: Double.NEGATIVE_INFINITY
                    val ps = pm?.score ?: Double.NEGATIVE_INFINITY
                    when {
                        ts >= asScore && ts >= ps && tm != null -> {
                            tokenSum += ts
                            tTitle.add(tm.indices)
                        }
                        asScore >= ps && am != null -> {
                            tokenSum += asScore
                            if (pickedAlias == null) pickedAlias = am.first
                            if (pickedAlias == am.first) tAlias.add(am.second.indices)
                        }
                        pm != null -> {
                            tokenSum += ps
                            tPath.add(pm.indices)
                        }
                    }
                }

                if (allMatched) {
                    bestScore = tokenSum + if (note.isMarkdown) 8.0 else 0.0
                    titleIndices = mergeIndices(tTitle)
                    aliasIndices = mergeIndices(tAlias)
                    pathIndices = mergeIndices(tPath)
                    matchedAlias = pickedAlias
                    matchedField = when {
                        titleIndices.isNotEmpty() -> NativeQuickSwitcherMatchedField.TITLE
                        pickedAlias != null -> NativeQuickSwitcherMatchedField.ALIAS
                        else -> NativeQuickSwitcherMatchedField.PATH
                    }
                }
            }

            if (bestScore == Double.NEGATIVE_INFINITY) continue
            val rIdx = recentRank[note.path]
            if (rIdx != null) {
                bestScore += maxOf(0.0, 8.0 - rIdx * 0.5)
            }

            scored.add(
                NativeQuickSwitcherMatch(
                    note = note,
                    score = bestScore,
                    matchedField = matchedField,
                    matchedAlias = matchedAlias,
                    titleIndices = titleIndices,
                    aliasIndices = aliasIndices,
                    pathIndices = pathIndices,
                ),
            )
        }

        scored.sortWith(
            compareByDescending<NativeQuickSwitcherMatch> { it.score }
                .thenBy { it.note.path.lowercase(Locale.ROOT) },
        )
        return scored.take(clampedLimit)
    }

    fun syntheticIndexNotes(
        entries: List<NativeVaultTreeEntry>,
        aliasesByPath: Map<String, List<String>> = emptyMap(),
    ): List<NativeVaultIndexNote> = entries.mapNotNull { entry ->
        if (entry.isDir) return@mapNotNull null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(entry.path) ?: return@mapNotNull null
        NativeVaultIndexNote(
            path = cleanPath,
            title = NativeNotesPathPolicy.displayTitle(cleanPath),
            aliases = aliasesByPath[cleanPath].orEmpty(),
            tags = emptyList(),
            isMarkdown = NativeNotesPathPolicy.isMarkdownPath(cleanPath),
            mtimeMs = entry.mtimeMs,
        )
    }

    private fun findNextBoundaryMatch(
        haystack: String,
        hayLower: String,
        needle: String,
        qi: Int,
        fromIdx: Int,
    ): Int {
        val ch = needle[qi]
        for (i in fromIdx until hayLower.length) {
            if (hayLower[i] != ch) continue
            val atBoundary = isBoundaryChar(haystack[i - 1]) || isCamelBoundary(haystack[i - 1], haystack[i])
            if (!atBoundary) continue
            var rem = qi + 1
            var j = i + 1
            while (j < hayLower.length && rem < needle.length) {
                if (hayLower[j] == needle[rem]) rem += 1
                j += 1
            }
            if (rem == needle.length) return i
        }
        return -1
    }

    private fun mergeIndices(lists: List<List<Int>>): List<Int> {
        val set = HashSet<Int>()
        for (list in lists) set.addAll(list)
        return set.sorted()
    }
}

// ---- 1-Tap Daily Note & Native Deep-Link Routing (`POST .../calendar/periodic-note`) ----

enum class NativePeriodicNoteKind(val wire: String) {
    DAILY("daily"),
    WEEKLY("weekly"),
    MONTHLY("monthly"),
    YEARLY("yearly"),
    ;

    companion object {
        fun fromWire(raw: String?): NativePeriodicNoteKind =
            entries.firstOrNull { it.wire.equals(raw, ignoreCase = true) } ?: DAILY
    }
}

data class NativePeriodicNoteResult(
    val kind: NativePeriodicNoteKind,
    val date: String,
    val path: String,
    val exists: Boolean,
    val created: Boolean,
    val createdFromTemplate: Boolean = false,
    val version: String? = null,
)

object NativeDailyNoteDateFormatter {
    fun isoDateString(
        epochMs: Long = System.currentTimeMillis(),
        timeZone: TimeZone = TimeZone.getDefault(),
    ): String {
        val cal = GregorianCalendar(timeZone, Locale.US)
        cal.timeInMillis = epochMs
        val y = cal.get(Calendar.YEAR)
        val m = cal.get(Calendar.MONTH) + 1
        val d = cal.get(Calendar.DAY_OF_MONTH)
        return String.format(Locale.US, "%04d-%02d-%02d", y, m, d)
    }

    fun isValidIsoDate(raw: String): Boolean {
        if (raw.length != 10 || raw[4] != '-' || raw[7] != '-') return false
        val y = raw.substring(0, 4).toIntOrNull() ?: return false
        val m = raw.substring(5, 7).toIntOrNull() ?: return false
        val d = raw.substring(8, 10).toIntOrNull() ?: return false
        return y in 1900..9999 && m in 1..12 && d in 1..31
    }
}

data class NativeDailyNoteRouteTarget(
    val vaultId: String,
    val hostId: String?,
    val vaultName: String,
)

/** Result of dispatching a `pocketagent://daily-note` route into Fast-Path Native Notes (`PA-458`). */
data class NativeDailyNoteDispatchResult(
    val target: NativeDailyNoteRouteTarget,
    val vaultSelection: FastPathTargetSelection.NotesVault,
    val notesStore: NativeNotesBrowserStore,
    val usedSessionTabPool: Boolean,
)

/**
 * Pure-JVM routing policy deciding whether `pocketagent://daily-note` (or `#/notes/<id>?date=today`)
 * opens natively inside Fast-Path Notes rather than forcing WebView (`PA-458`).
 */
object NativeDailyNoteRoutingPolicy {
    fun resolveNativeTarget(
        isFastPathEnabled: Boolean,
        isLocked: Boolean,
        requestedVaultId: String? = null,
        requestedHostId: String? = null,
        activeVault: NativeNoteVault? = null,
        availableVaults: List<FleetVaultItem> = emptyList(),
        defaultVaultIdHint: String? = null,
        defaultHostIdHint: String? = null,
        isHub: Boolean = false,
    ): NativeDailyNoteRouteTarget? {
        if (!isFastPathEnabled || !AppLockPolicy.allowsNativeNotesPresentation(isLocked = isLocked)) {
            return null
        }

        val cleanHost = requestedHostId?.trim()?.takeIf { it.isNotEmpty() }
        val effectiveHost = cleanHost ?: if (isHub) (activeVault?.hostId ?: defaultHostIdHint) else null

        val cleanVault = requestedVaultId?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanVault != null && OfflineNoteRequestValidator.isValidOpaqueId(cleanVault)) {
            val matched = availableVaults.firstOrNull {
                it.vaultId == cleanVault && (effectiveHost == null || it.hostId == effectiveHost)
            }
            if (matched != null) {
                return NativeDailyNoteRouteTarget(matched.vaultId, matched.hostId, matched.name)
            }
            return NativeDailyNoteRouteTarget(
                vaultId = cleanVault,
                hostId = if (isHub) effectiveHost else null,
                vaultName = activeVault?.takeIf { it.vaultId == cleanVault }?.name ?: "Notes",
            )
        }

        if (activeVault != null && (effectiveHost == null || activeVault.hostId == effectiveHost)) {
            return NativeDailyNoteRouteTarget(activeVault.vaultId, activeVault.hostId, activeVault.name)
        }

        val hostScoped = if (effectiveHost != null) {
            availableVaults.filter { it.hostId == effectiveHost }.ifEmpty { availableVaults }
        } else {
            availableVaults
        }

        val cleanHintVault = defaultVaultIdHint?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanHintVault != null) {
            val hinted = hostScoped.firstOrNull { it.vaultId == cleanHintVault }
            if (hinted != null) {
                return NativeDailyNoteRouteTarget(hinted.vaultId, hinted.hostId, hinted.name)
            }
        }

        val firstOnline = hostScoped.firstOrNull()
        if (firstOnline != null) {
            return NativeDailyNoteRouteTarget(firstOnline.vaultId, firstOnline.hostId, firstOnline.name)
        }

        if (cleanHintVault != null && OfflineNoteRequestValidator.isValidOpaqueId(cleanHintVault)) {
            return NativeDailyNoteRouteTarget(
                vaultId = cleanHintVault,
                hostId = if (isHub) effectiveHost else null,
                vaultName = "Notes",
            )
        }

        return null
    }

    /**
     * Parses a hash route like `#/notes/<vaultId>?date=today` or
     * `#/h/<hostId>/notes/<vaultId>?date=today` and returns `(vaultId, hostId)` when it
     * explicitly requests today's Daily Note (`date=today`), or `null` otherwise.
     */
    fun parseDailyNoteHashRoute(rawHashRoute: String): Pair<String, String?>? {
        val trimmed = rawHashRoute.trim().removePrefix("#").removePrefix("/")
        val qIdx = trimmed.indexOf('?')
        if (qIdx < 0) return null
        val pathPart = trimmed.substring(0, qIdx).trim('/')
        val queryPart = trimmed.substring(qIdx + 1)
        val hasDateToday = queryPart.split('&').any { pair ->
            val eq = pair.indexOf('=')
            if (eq < 0) return@any false
            val k = pair.substring(0, eq).lowercase(Locale.ROOT)
            val v = pair.substring(eq + 1).lowercase(Locale.ROOT)
            k == "date" && v == "today"
        }
        if (!hasDateToday) return null
        val segs = pathPart.split('/').filter { it.isNotEmpty() }
        return when {
            segs.size == 2 && segs[0] == "notes" && OfflineNoteRequestValidator.isValidOpaqueId(segs[1]) ->
                segs[1] to null
            segs.size == 4 && segs[0] == "h" && segs[2] == "notes" &&
                OfflineNoteRequestValidator.isValidOpaqueId(segs[1]) &&
                OfflineNoteRequestValidator.isValidOpaqueId(segs[3]) ->
                segs[3] to segs[1]
            else -> null
        }
    }

    /**
     * Pure-JVM Fast-Path Daily Note dispatcher (`PA-458`).
     *
     * When the multi-tab `SessionTabStore` pool is active (Android tablets, foldables, DeX),
     * reads `activeVault` from the active pooled notes store, opens/selects the vault's
     * permanent Notes tab in [tabStore], and queues `requestDailyNoteOnAppear(...)` on the
     * exact pooled store returned by `tabStore.resolveNotesStore(vaultSelection, useTabPool = true)`
     * (the same store rendered by `TabletWideShellScreen` and `RootShellCodeOpsOverlays`).
     * On compact phones (`useSessionTabPool == false` or `tabStore == null`), falls back to
     * [appLevelNotesStore] and closes any active single-pane chat target.
     */
    fun dispatchNativeDailyNote(
        isFastPathEnabled: Boolean,
        isLocked: Boolean,
        requestedVaultId: String? = null,
        requestedHostId: String? = null,
        useSessionTabPool: Boolean,
        tabStore: SessionTabStore?,
        fastPathRouter: FastPathRouter,
        appLevelNotesStore: NativeNotesBrowserStore,
        appLevelChatStore: NativeChatStore? = null,
        availableVaults: List<FleetVaultItem> = emptyList(),
        defaultVaultIdHint: String? = null,
        defaultHostIdHint: String? = null,
        isHub: Boolean = false,
    ): NativeDailyNoteDispatchResult? {
        val poolStore = if (useSessionTabPool) tabStore else null
        val activeTarget = if (poolStore != null) {
            poolStore.activeTarget ?: fastPathRouter.currentState.selectedTarget
        } else {
            fastPathRouter.currentState.selectedTarget
        }
        val activeNotesStore = if (poolStore != null) {
            poolStore.resolveNotesStore(target = activeTarget, useTabPool = true)
        } else {
            appLevelNotesStore
        }
        val activeVault = activeNotesStore.currentState.activeVault
            ?: (activeTarget as? FastPathTargetSelection.NotesVault)?.let { notesTarget ->
                NativeNoteVault(
                    vaultId = notesTarget.vaultId,
                    name = notesTarget.name,
                    hostId = notesTarget.hostId,
                )
            }

        val target = resolveNativeTarget(
            isFastPathEnabled = isFastPathEnabled,
            isLocked = isLocked,
            requestedVaultId = requestedVaultId,
            requestedHostId = requestedHostId,
            activeVault = activeVault,
            availableVaults = availableVaults,
            defaultVaultIdHint = defaultVaultIdHint,
            defaultHostIdHint = defaultHostIdHint,
            isHub = isHub,
        ) ?: return null

        val vaultSelection = FastPathTargetSelection.NotesVault(
            vaultId = target.vaultId,
            hostId = target.hostId,
            name = target.vaultName,
        )

        val targetNotesStore = if (poolStore != null) {
            poolStore.openPermanent(vaultSelection)
            poolStore.resolveNotesStore(target = vaultSelection, useTabPool = true)
        } else {
            appLevelChatStore?.closeActiveTarget()
            appLevelNotesStore
        }

        targetNotesStore.requestDailyNoteOnAppear(
            vaultId = target.vaultId,
            hostId = target.hostId,
        )
        fastPathRouter.selectNativeTarget(vaultSelection)

        return NativeDailyNoteDispatchResult(
            target = target,
            vaultSelection = vaultSelection,
            notesStore = targetNotesStore,
            usedSessionTabPool = poolStore != null,
        )
    }
}

// ---- Git Sync Status & Conflicts (`GET/POST .../sync`, `PATCH .../vaults/:id`, `GET .../sync/conflicts`) ----

enum class NativeVaultSyncState(val wire: String) {
    IDLE("idle"),
    SYNCING("syncing"),
    PAUSED("paused"),
    CONFLICT("conflict"),
    ERROR("error"),
    NO_REMOTE("no_remote"),
    ;

    companion object {
        fun fromWire(raw: String?): NativeVaultSyncState =
            entries.firstOrNull { it.wire.equals(raw, ignoreCase = true) } ?: IDLE
    }
}

enum class NativeVaultSyncConflictFileStatus(val wire: String) {
    MODIFIED("modified"),
    ADDED("added"),
    DELETED("deleted"),
    ;

    companion object {
        fun fromWire(raw: String?): NativeVaultSyncConflictFileStatus =
            entries.firstOrNull { it.wire.equals(raw, ignoreCase = true) } ?: MODIFIED
    }
}

data class NativeVaultSyncConflictFileSummary(
    val path: String,
    val localStatus: NativeVaultSyncConflictFileStatus,
    val remoteStatus: NativeVaultSyncConflictFileStatus,
    val isBinary: Boolean = false,
)

data class NativeVaultSyncConflictSummary(
    val detectedAt: Long,
    val branch: String,
    val upstream: String,
    val localHeadSha: String,
    val remoteSha: String,
    val baseSha: String? = null,
    val files: List<NativeVaultSyncConflictFileSummary>,
)

data class NativeVaultSyncStatus(
    val state: NativeVaultSyncState,
    val paused: Boolean = false,
    val intervalSeconds: Int = 300,
    val hasRemote: Boolean = true,
    val remoteName: String? = null,
    val upstreamRef: String? = null,
    val ahead: Int = 0,
    val behind: Int = 0,
    val dirtyCount: Int = 0,
    val lastSyncAt: Long? = null,
    val lastAttemptAt: Long? = null,
    val lastError: String? = null,
    val waitingForTurn: Boolean = false,
    val conflict: NativeVaultSyncConflictSummary? = null,
) {
    val isEffectivelyPaused: Boolean get() = paused || state == NativeVaultSyncState.PAUSED
    val hasConflicts: Boolean get() = state == NativeVaultSyncState.CONFLICT || conflict != null
}

data class NativeVaultSyncConflictFileDetail(
    val path: String,
    val localStatus: NativeVaultSyncConflictFileStatus,
    val remoteStatus: NativeVaultSyncConflictFileStatus,
    val isBinary: Boolean = false,
    val truncated: Boolean = false,
)

data class NativeVaultSyncConflictsSnapshot(
    val vaultId: String,
    val conflict: NativeVaultSyncConflictSummary?,
    val files: List<NativeVaultSyncConflictFileDetail>,
)

enum class NativeVaultSyncBadgeTone {
    OK,
    INFO,
    WARN,
    DANGER,
    MUTED,
}

data class NativeVaultSyncBadge(
    val label: String,
    val tone: NativeVaultSyncBadgeTone,
    val title: String,
    val aheadBehind: String? = null,
)

/** Pure-JVM port of `apps/web/src/notes/sync-format.ts`. */
object NativeVaultSyncFormatter {
    fun formatRelativeSyncTime(epochMs: Long?, nowMs: Long = System.currentTimeMillis()): String {
        if (epochMs == null) return "Never synced"
        val diffSec = maxOf(0L, (nowMs - epochMs) / 1000L)
        if (diffSec < 15L) return "just now"
        if (diffSec < 60L) return "${diffSec}s ago"
        val diffMin = diffSec / 60L
        if (diffMin < 60L) return "${diffMin}m ago"
        val diffHr = diffMin / 60L
        if (diffHr < 24L) return "${diffHr}h ago"
        val diffDays = diffHr / 24L
        return "${diffDays}d ago"
    }

    fun formatAheadBehind(ahead: Int, behind: Int): String? {
        val parts = ArrayList<String>(2)
        if (ahead > 0) parts.add("↑$ahead")
        if (behind > 0) parts.add("↓$behind")
        return if (parts.isEmpty()) null else parts.joinToString(" ")
    }

    fun describeBadge(
        status: NativeVaultSyncStatus?,
        isSyncingLocally: Boolean = false,
        nowMs: Long = System.currentTimeMillis(),
    ): NativeVaultSyncBadge? {
        if (status == null) return null
        val aheadBehind = formatAheadBehind(status.ahead, status.behind)
        val lastSyncLabel = formatRelativeSyncTime(status.lastSyncAt, nowMs)

        if (isSyncingLocally || status.state == NativeVaultSyncState.SYNCING) {
            return NativeVaultSyncBadge("Syncing…", NativeVaultSyncBadgeTone.INFO, "Git sync in progress…", aheadBehind)
        }
        if (status.waitingForTurn) {
            return NativeVaultSyncBadge(
                "Waiting for turn…",
                NativeVaultSyncBadgeTone.INFO,
                "Sync deferred until the active agent turn in this vault finishes.",
                aheadBehind,
            )
        }
        if (status.state == NativeVaultSyncState.CONFLICT) {
            val count = status.conflict?.files?.size ?: 0
            return NativeVaultSyncBadge(
                label = if (count > 0) "Conflict ($count)" else "Conflict",
                tone = NativeVaultSyncBadgeTone.DANGER,
                title = status.lastError
                    ?: "Sync conflict in $count ${if (count == 1) "file" else "files"}. Sync is paused until resolved.",
                aheadBehind = aheadBehind,
            )
        }
        if (status.state == NativeVaultSyncState.ERROR) {
            return NativeVaultSyncBadge(
                label = "Sync error",
                tone = NativeVaultSyncBadgeTone.DANGER,
                title = status.lastError ?: "Last git sync failed.",
                aheadBehind = aheadBehind,
            )
        }
        if (status.state == NativeVaultSyncState.NO_REMOTE || !status.hasRemote) {
            return NativeVaultSyncBadge(
                label = "Local only",
                tone = NativeVaultSyncBadgeTone.MUTED,
                title = "No git remote configured for this vault.",
                aheadBehind = null,
            )
        }
        if (status.paused || status.state == NativeVaultSyncState.PAUSED) {
            return NativeVaultSyncBadge(
                label = "Paused",
                tone = NativeVaultSyncBadgeTone.WARN,
                title = "Automatic git sync is paused. Last sync: $lastSyncLabel.",
                aheadBehind = aheadBehind,
            )
        }

        val label = if (status.lastSyncAt != null) "Synced $lastSyncLabel" else "Sync ready"
        val parts = ArrayList<String>()
        parts.add(if (status.lastSyncAt != null) "Last synced $lastSyncLabel" else "Not synced yet")
        status.upstreamRef?.takeIf { it.isNotEmpty() }?.let { parts.add("Upstream: $it") }
        if (aheadBehind != null) parts.add("Diff: $aheadBehind")
        if (status.dirtyCount > 0) parts.add("${status.dirtyCount} uncommitted")

        return NativeVaultSyncBadge(
            label = label,
            tone = if (aheadBehind != null) NativeVaultSyncBadgeTone.INFO else NativeVaultSyncBadgeTone.OK,
            title = parts.joinToString(" · "),
            aheadBehind = aheadBehind,
        )
    }

    fun branchDisplayLabel(vault: NativeNoteVault?, status: NativeVaultSyncStatus?): String? {
        vault?.gitBranch?.takeIf { it.isNotBlank() }?.let { return it }
        status?.conflict?.branch?.takeIf { it.isNotBlank() }?.let { return it }
        status?.upstreamRef?.takeIf { it.isNotBlank() }?.let { upstream ->
            val slash = upstream.indexOf('/')
            if (slash >= 0 && slash + 1 < upstream.length) return upstream.substring(slash + 1)
            return upstream
        }
        return null
    }

    fun canTriggerSyncNow(
        status: NativeVaultSyncStatus?,
        isSyncingLocally: Boolean,
        isOnline: Boolean,
        isLocked: Boolean,
    ): Boolean {
        if (isLocked || !isOnline || isSyncingLocally) return false
        if (status == null) return true
        return status.state != NativeVaultSyncState.SYNCING &&
            status.state != NativeVaultSyncState.NO_REMOTE &&
            status.hasRemote
    }
}

// ---- Authenticated Request Builders (Standalone & Hub `/h/<hostId>`) ----

object NativeNotesPKMRequestBuilder {
    private val json = Json {
        encodeDefaults = true
        ignoreUnknownKeys = true
    }

    @Serializable
    private data class PeriodicNoteBody(
        val kind: String,
        val date: String,
        val createIfMissing: Boolean,
        val timeZone: String? = null,
        val timezoneOffsetMinutes: Int? = null,
    )

    @Serializable
    private data class UpdateSyncPausedBody(
        val syncPaused: Boolean,
    )

    fun backlinksRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        notePath: String,
        includeUnlinked: Boolean = true,
        limit: Int? = null,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) ?: return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val qs = StringBuilder("path=").append(AttentionInboxRequestBuilder.encodeQueryValue(cleanPath))
        if (!includeUnlinked) qs.append("&includeUnlinked=false")
        if (limit != null && limit > 0) qs.append("&limit=").append(limit.coerceAtMost(500))
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault/backlinks?$qs",
            cookieHeader = cookieHeader,
        )
    }

    fun localLinksRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        notePath: String,
        limit: Int? = null,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) ?: return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val qs = StringBuilder("path=").append(AttentionInboxRequestBuilder.encodeQueryValue(cleanPath))
        if (limit != null && limit > 0) qs.append("&limit=").append(limit.coerceAtMost(500))
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault/links?$qs",
            cookieHeader = cookieHeader,
        )
    }

    fun tagsRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        filterTag: String? = null,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val qs = if (!filterTag.isNullOrBlank()) {
            val cleanTag = NativeTagTreeBuilder.normalizeTag(filterTag) ?: return null
            "?tag=${AttentionInboxRequestBuilder.encodeQueryValue(cleanTag)}"
        } else {
            ""
        }
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault/tags$qs",
            cookieHeader = cookieHeader,
        )
    }

    fun indexNotesRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? = NativeNotesRequestBuilder.vaultIndexNotesRequest(
        baseUrlString = baseUrlString,
        hostId = hostId,
        vaultId = vaultId,
        cookieHeader = cookieHeader,
    )

    fun openPeriodicNoteRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        kind: NativePeriodicNoteKind = NativePeriodicNoteKind.DAILY,
        date: String,
        createIfMissing: Boolean = true,
        timeZone: String? = TimeZone.getDefault().id,
        timezoneOffsetMinutes: Int? = TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60_000,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        if (!NativeDailyNoteDateFormatter.isValidIsoDate(date)) return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val body = json.encodeToString(
            PeriodicNoteBody(
                kind = kind.wire,
                date = date,
                createIfMissing = createIfMissing,
                timeZone = timeZone?.trim()?.takeIf { it.isNotEmpty() }?.take(120),
                timezoneOffsetMinutes = timezoneOffsetMinutes?.coerceIn(-840, 840),
            ),
        )
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault/calendar/periodic-note",
            method = "POST",
            bodyJson = body,
            cookieHeader = cookieHeader,
        )
    }

    fun syncStatusRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault/sync",
            cookieHeader = cookieHeader,
        )
    }

    fun triggerSyncRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault/sync",
            method = "POST",
            bodyJson = "{}",
            cookieHeader = cookieHeader,
        )
    }

    fun updateSyncPausedRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        syncPaused: Boolean,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val body = json.encodeToString(UpdateSyncPausedBody(syncPaused = syncPaused))
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault",
            method = "PATCH",
            bodyJson = body,
            cookieHeader = cookieHeader,
        )
    }

    fun syncConflictsRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults/$encVault/sync/conflicts",
            cookieHeader = cookieHeader,
        )
    }

    private fun makeJsonRequest(
        baseUrlString: String,
        path: String,
        method: String,
        bodyJson: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val fullUrl = "$normalized$path"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = method,
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Wire DTOs (Shared across NativeNotesClient & SSE Parser) ----

@Serializable
internal data class NativeVaultSyncConflictFileSummaryDto(
    val path: String = "",
    val localStatus: String? = null,
    val remoteStatus: String? = null,
    val isBinary: Boolean? = null,
) {
    fun toDomain(): NativeVaultSyncConflictFileSummary? {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        return NativeVaultSyncConflictFileSummary(
            path = cleanPath,
            localStatus = NativeVaultSyncConflictFileStatus.fromWire(localStatus),
            remoteStatus = NativeVaultSyncConflictFileStatus.fromWire(remoteStatus),
            isBinary = isBinary ?: false,
        )
    }
}

@Serializable
internal data class NativeVaultSyncConflictSummaryDto(
    val detectedAt: Long? = null,
    val branch: String? = null,
    val upstream: String? = null,
    val localHeadSha: String? = null,
    val remoteSha: String? = null,
    val baseSha: String? = null,
    val files: List<NativeVaultSyncConflictFileSummaryDto>? = null,
) {
    fun toDomain(): NativeVaultSyncConflictSummary = NativeVaultSyncConflictSummary(
        detectedAt = detectedAt ?: 0L,
        branch = branch.orEmpty(),
        upstream = upstream.orEmpty(),
        localHeadSha = localHeadSha.orEmpty(),
        remoteSha = remoteSha.orEmpty(),
        baseSha = baseSha,
        files = files.orEmpty().mapNotNull { it.toDomain() },
    )
}

@Serializable
internal data class NativeVaultSyncStatusDto(
    val state: String? = null,
    val paused: Boolean? = null,
    val intervalSeconds: Int? = null,
    val hasRemote: Boolean? = null,
    val remoteName: String? = null,
    val upstreamRef: String? = null,
    val ahead: Int? = null,
    val behind: Int? = null,
    val dirtyCount: Int? = null,
    val lastSyncAt: Long? = null,
    val lastAttemptAt: Long? = null,
    val lastError: String? = null,
    val waitingForTurn: Boolean? = null,
    val conflict: NativeVaultSyncConflictSummaryDto? = null,
) {
    fun toDomain(): NativeVaultSyncStatus = NativeVaultSyncStatus(
        state = NativeVaultSyncState.fromWire(state),
        paused = paused ?: false,
        intervalSeconds = maxOf(0, intervalSeconds ?: 300),
        hasRemote = hasRemote ?: false,
        remoteName = remoteName,
        upstreamRef = upstreamRef,
        ahead = maxOf(0, ahead ?: 0),
        behind = maxOf(0, behind ?: 0),
        dirtyCount = maxOf(0, dirtyCount ?: 0),
        lastSyncAt = lastSyncAt,
        lastAttemptAt = lastAttemptAt,
        lastError = lastError,
        waitingForTurn = waitingForTurn ?: false,
        conflict = conflict?.toDomain(),
    )

    companion object {
        private val sseJson = Json { ignoreUnknownKeys = true }

        fun decodeFromJsonElement(element: JsonElement?): NativeVaultSyncStatus? {
            if (element == null) return null
            return try {
                sseJson.decodeFromJsonElement(serializer(), element).toDomain()
            } catch (_: Exception) {
                null
            }
        }
    }
}

@Serializable
internal data class NativeBacklinkMatchDto(
    val line: Int? = null,
    val context: String? = null,
    val matchStart: Int? = null,
    val matchEnd: Int? = null,
    val rawText: String? = null,
    val syntax: String? = null,
    val isEmbed: Boolean? = null,
    val heading: String? = null,
    val blockRef: String? = null,
    val displayText: String? = null,
)

@Serializable
internal data class NativeBacklinkFileGroupDto(
    val sourcePath: String = "",
    val sourceTitle: String? = null,
    val sourceVersion: String? = null,
    val matches: List<NativeBacklinkMatchDto>? = null,
)

@Serializable
internal data class NativeUnlinkedMentionMatchDto(
    val line: Int? = null,
    val context: String? = null,
    val matchStart: Int? = null,
    val matchEnd: Int? = null,
    val matchedText: String? = null,
    val matchedTerm: String? = null,
)

@Serializable
internal data class NativeUnlinkedMentionFileGroupDto(
    val sourcePath: String = "",
    val sourceTitle: String? = null,
    val sourceVersion: String? = null,
    val matches: List<NativeUnlinkedMentionMatchDto>? = null,
)

@Serializable
internal data class NativeBacklinksResponseDto(
    val vaultId: String? = null,
    val targetPath: String? = null,
    val targetTitle: String? = null,
    val aliases: List<String>? = null,
    val linkedCount: Int? = null,
    val linkedFileCount: Int? = null,
    val unlinkedCount: Int? = null,
    val unlinkedFileCount: Int? = null,
    val linked: List<NativeBacklinkFileGroupDto>? = null,
    val unlinked: List<NativeUnlinkedMentionFileGroupDto>? = null,
)

@Serializable
internal data class NativeLocalLinkNodeDto(
    val path: String = "",
    val title: String? = null,
    val count: Int? = null,
)

@Serializable
internal data class NativeLocalLinksResponseDto(
    val vaultId: String? = null,
    val targetPath: String? = null,
    val targetTitle: String? = null,
    val incoming: List<NativeLocalLinkNodeDto>? = null,
    val outgoing: List<NativeLocalLinkNodeDto>? = null,
)

@Serializable
internal data class NativeVaultTagItemDto(
    val tag: String = "",
    val count: Int? = null,
    val directCount: Int? = null,
    val occurrenceCount: Int? = null,
)

@Serializable
internal data class NativeVaultTagsResponseDto(
    val vaultId: String? = null,
    val tags: List<NativeVaultTagItemDto>? = null,
    val filteredTag: String? = null,
    val matchingPaths: List<String>? = null,
)

@Serializable
internal data class NativePeriodicNoteResponseDto(
    val ok: Boolean? = null,
    val kind: String? = null,
    val date: String? = null,
    val path: String = "",
    val exists: Boolean? = null,
    val created: Boolean? = null,
    val createdFromTemplate: Boolean? = null,
    val version: String? = null,
)

@Serializable
internal data class NativeTriggerSyncResponseDto(
    val ok: Boolean? = null,
    val syncStatus: NativeVaultSyncStatusDto,
)

@Serializable
internal data class NativeVaultSyncConflictFileDetailDto(
    val path: String = "",
    val localStatus: String? = null,
    val remoteStatus: String? = null,
    val isBinary: Boolean? = null,
    val truncated: Boolean? = null,
)

@Serializable
internal data class NativeVaultSyncConflictsResponseDto(
    val vaultId: String? = null,
    val conflict: NativeVaultSyncConflictSummaryDto? = null,
    val files: List<NativeVaultSyncConflictFileDetailDto>? = null,
)
