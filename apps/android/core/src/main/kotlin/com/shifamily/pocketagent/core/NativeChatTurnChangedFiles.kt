package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import java.util.Locale
import kotlin.math.max
import kotlin.math.min

// ---- Per-Turn Changed Files & Pocket Agent Undo Models (PA-450) ----

data class NativeDocTurnChangedFile(
    val workspaceId: String,
    val relPath: String,
    val summary: String = "",
    val tombstone: Boolean = false,
    val fromRelPath: String? = null,
    val versionId: String? = null,
    val action: String? = null,
) {
    val id: String get() = "$workspaceId:$relPath:${versionId.orEmpty()}"

    companion object {
        fun parse(obj: JsonObject): NativeDocTurnChangedFile? {
            val workspaceId = obj.cfStr("workspaceId")?.takeIf { it.isNotEmpty() } ?: return null
            val relPath = obj.cfStr("relPath")?.takeIf { it.isNotEmpty() } ?: return null
            return NativeDocTurnChangedFile(
                workspaceId = workspaceId,
                relPath = relPath,
                summary = obj.cfStr("summary").orEmpty(),
                tombstone = obj.cfBool("tombstone") ?: false,
                fromRelPath = obj.cfStr("fromRelPath")?.takeIf { it.isNotEmpty() },
                versionId = obj.cfStr("versionId")?.takeIf { it.isNotEmpty() },
                action = obj.cfStr("action")?.takeIf { it.isNotEmpty() },
            )
        }
    }
}

data class NativeToolFileMutation(
    val rawPath: String,
    val toolName: String,
    val addedLines: Int? = null,
    val removedLines: Int? = null,
    val hasFullWrite: Boolean = false,
)

data class NativeTurnChangedFileRecord(
    val turnId: String?,
    val docFiles: List<NativeDocTurnChangedFile>,
    val undone: Boolean = false,
)

data class NativeTurnChangedFileEntry(
    val id: String,
    val relPath: String,
    val summary: String? = null,
    val addedLines: Int? = null,
    val removedLines: Int? = null,
    val workspaceId: String? = null,
    val versionId: String? = null,
    val tombstone: Boolean = false,
    val action: String? = null,
    val inWorktree: Boolean = false,
    val worktreeBranch: String? = null,
    val isFromDocWorkspace: Boolean = false,
) {
    val lineStatText: String?
        get() {
            val added = addedLines ?: 0
            val removed = removedLines ?: 0
            if (added <= 0 && removed <= 0) return null
            return when {
                added > 0 && removed > 0 -> "+$added -$removed"
                added > 0 -> "+$added"
                else -> "-$removed"
            }
        }
}

data class NativeTurnChangedFilesSummary(
    val files: List<NativeTurnChangedFileEntry>,
    val turnId: String? = null,
    val undone: Boolean = false,
    val hasDocWorkspaceFiles: Boolean = false,
    val totalAddedLines: Int = 0,
    val totalRemovedLines: Int = 0,
    val hasLineCounts: Boolean = false,
) {
    val collapsedSummaryText: String
        get() {
            val count = files.size
            val noun = if (count == 1) "file" else "files"
            val base = "$count $noun changed"
            if (!hasLineCounts || (totalAddedLines <= 0 && totalRemovedLines <= 0)) return base
            return when {
                totalAddedLines > 0 && totalRemovedLines > 0 -> "$base, +$totalAddedLines -$totalRemovedLines"
                totalAddedLines > 0 -> "$base, +$totalAddedLines"
                else -> "$base, -$totalRemovedLines"
            }
        }

    fun accessibilitySummaryLabel(isExpanded: Boolean): String {
        val disclosure = if (isExpanded) "expanded" else "collapsed"
        return if (undone) "$collapsedSummaryText, undone, $disclosure" else "$collapsedSummaryText, $disclosure"
    }
}

// ---- Pocket Agent Turn Undo Wire Models & Policy ----

data class NativeTurnUndoConflict(
    val relPath: String,
    val currentActor: String,
    val changedAt: Long,
    val reason: String,
) {
    val id: String get() = "$relPath:$changedAt"

    companion object {
        fun parse(obj: JsonObject): NativeTurnUndoConflict? {
            val relPath = obj.cfStr("relPath")?.takeIf { it.isNotEmpty() } ?: return null
            val currentActor = obj.cfStr("currentActor") ?: "unknown"
            val changedAt = obj.cfLong("changedAt") ?: 0L
            val reason = obj.cfStr("reason")?.takeIf { it.isNotEmpty() }
                ?: "$relPath was modified after this turn"
            return NativeTurnUndoConflict(
                relPath = relPath,
                currentActor = currentActor,
                changedAt = changedAt,
                reason = reason,
            )
        }
    }
}

data class NativeTurnUndoResponse(
    val ok: Boolean,
    val turnId: String,
    val restoredPaths: List<String>,
    val skippedConflicts: List<NativeTurnUndoConflict>,
) {
    companion object {
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }

        fun parse(rawJson: String): NativeTurnUndoResponse {
            val root = try {
                json.parseToJsonElement(rawJson) as? JsonObject
            } catch (_: Exception) {
                null
            } ?: throw NativeChatError.ServerError(200, "Invalid undo response payload.")
            val ok = root.cfBool("ok") ?: false
            val turnId = root.cfStr("turnId").orEmpty()
            val restoredPaths = (root["restoredPaths"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
                .orEmpty()
            val conflicts = (root["skippedConflicts"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let { c -> NativeTurnUndoConflict.parse(c) } }
                .orEmpty()
            return NativeTurnUndoResponse(
                ok = ok,
                turnId = turnId,
                restoredPaths = restoredPaths,
                skippedConflicts = conflicts,
            )
        }
    }
}

data class NativePendingTurnUndoConflict(
    val turnId: String,
    val conflicts: List<NativeTurnUndoConflict>,
) {
    val dialogMessage: String
        get() {
            val bullets = conflicts.joinToString("\n") { "• ${it.reason}" }
            return "The following file(s) were modified after this turn and were skipped:\n$bullets\n\nOverwrite them with their pre-turn versions anyway?"
        }
}

class NativeTurnUndoSingleFlightGuard {
    private val lock = Any()
    private var activeTurnId: String? = null

    val inFlightTurnId: String?
        get() = synchronized(lock) { activeTurnId }

    val isInFlight: Boolean
        get() = synchronized(lock) { activeTurnId != null }

    fun tryBegin(turnId: String): Boolean = synchronized(lock) {
        val trimmed = turnId.trim()
        if (trimmed.isEmpty() || activeTurnId != null) return@synchronized false
        activeTurnId = trimmed
        true
    }

    fun finish() = synchronized(lock) {
        activeTurnId = null
    }
}

object NativeTurnUndoPolicy {
    fun canShowUndoButton(
        isPlannerChat: Boolean,
        hasDocFiles: Boolean,
        turnId: String?,
        undone: Boolean,
    ): Boolean = isPlannerChat && hasDocFiles && !undone && !turnId.isNullOrBlank()

    fun canShowUndoneBadge(
        isPlannerChat: Boolean,
        hasDocFiles: Boolean,
        undone: Boolean,
    ): Boolean = isPlannerChat && hasDocFiles && undone

    fun isUndoActionEnabled(
        isPlannerChat: Boolean,
        hasDocFiles: Boolean,
        turnId: String?,
        undone: Boolean,
        isBusy: Boolean,
        isLocked: Boolean,
        inFlightTurnId: String?,
    ): Boolean {
        if (!canShowUndoButton(isPlannerChat, hasDocFiles, turnId, undone)) return false
        return !isBusy && !isLocked && inFlightTurnId == null
    }
}

// ---- Mutating Tool Extraction, LCS Line Diff Stat & Path Normalization ----

object NativeTurnChangedFilesExtractor {
    val MUTATING_FILE_TOOLS: Set<String> = setOf(
        "Edit", "Write", "MultiEdit", "NotebookEdit",
        "write_to_file", "write_file", "replace_file_content",
        "multi_replace_file_content", "edit_file", "sed_file", "write", "edit",
        "fileChange", "apply_patch",
    )

    private val FULL_WRITE_TOOLS: Set<String> = setOf("Write", "write_file", "write_to_file", "write")
    private val IGNORED_TOP_SEGMENTS: Set<String> = setOf(".git", ".obsidian", ".pocketagent", ".worktrees")
    private const val MAX_EXACT_LCS_LINES_PER_SIDE: Int = 400

    private enum class PatchSectionMode { UPDATE, ADD, DELETE }

    fun extractToolMutations(
        toolName: String,
        filePath: String?,
        rawInput: JsonObject?,
    ): List<NativeToolFileMutation> {
        if (toolName !in MUTATING_FILE_TOOLS) return emptyList()
        val input = rawInput ?: JsonObject(emptyMap())

        if (toolName == "apply_patch") {
            for (key in listOf("patch", "input", "patchText", "diff", "raw_patch")) {
                val patchText = input.cfStr(key)?.takeIf { it.isNotBlank() } ?: continue
                val parsed = parseApplyPatchMutations(patchText, toolName)
                if (parsed.isNotEmpty()) return parsed
            }
        }

        if (toolName == "fileChange") {
            val changes = input["changes"] as? JsonArray
            if (changes != null && changes.isNotEmpty()) {
                val results = mutableListOf<NativeToolFileMutation>()
                for (entry in changes) {
                    val rec = entry as? JsonObject ?: continue
                    val path = rec.cfStr("path")?.trim()?.takeIf { it.isNotEmpty() } ?: continue
                    val kind = rec.cfStr("kind")?.lowercase(Locale.US).orEmpty()
                    val isAdd = kind == "add" || kind == "create"
                    val mode = when {
                        isAdd -> PatchSectionMode.ADD
                        kind == "delete" || kind == "remove" -> PatchSectionMode.DELETE
                        else -> PatchSectionMode.UPDATE
                    }
                    val stat = rec.cfStr("diff")?.let { diffText ->
                        countUnifiedHunkLines(diffText.replace("\r\n", "\n").split('\n'), mode)
                    }
                    results.add(
                        NativeToolFileMutation(
                            rawPath = path,
                            toolName = toolName,
                            addedLines = stat?.first,
                            removedLines = stat?.second,
                            hasFullWrite = isAdd,
                        ),
                    )
                }
                if (results.isNotEmpty()) return results
            }
            for (key in listOf("patch", "diff", "input")) {
                val patchText = input.cfStr(key)?.takeIf { it.isNotBlank() } ?: continue
                val parsed = parseApplyPatchMutations(patchText, toolName)
                if (parsed.isNotEmpty()) return parsed
            }
        }

        val singlePath = candidateFilePath(filePath, input) ?: return emptyList()
        val stat = extractBeforeAfterLineStat(toolName, input)
        return listOf(
            NativeToolFileMutation(
                rawPath = singlePath,
                toolName = toolName,
                addedLines = stat?.first,
                removedLines = stat?.second,
                hasFullWrite = toolName in FULL_WRITE_TOOLS,
            ),
        )
    }

    fun parseApplyPatchMutations(
        patchText: String,
        toolName: String = "apply_patch",
    ): List<NativeToolFileMutation> {
        val lines = patchText.replace("\r\n", "\n").split('\n')
        val codexResults = mutableListOf<NativeToolFileMutation>()

        var activePath: String? = null
        var activeMode = PatchSectionMode.UPDATE
        val activeBody = mutableListOf<String>()
        var sawCodexHeader = false

        fun commitCodex() {
            val path = activePath?.takeIf { it.isNotEmpty() } ?: return
            val stat = countUnifiedHunkLines(activeBody, activeMode)
            codexResults.add(
                NativeToolFileMutation(
                    rawPath = path,
                    toolName = toolName,
                    addedLines = stat?.first,
                    removedLines = stat?.second,
                    hasFullWrite = activeMode == PatchSectionMode.ADD,
                ),
            )
            activePath = null
            activeMode = PatchSectionMode.UPDATE
            activeBody.clear()
        }

        for (line in lines) {
            if (line == "*** Begin Patch") continue
            if (line == "*** End Patch") {
                commitCodex()
                break
            }
            stripPrefix(line, "*** Update File:")?.let { rest ->
                sawCodexHeader = true
                commitCodex()
                activePath = rest
                activeMode = PatchSectionMode.UPDATE
                continue
            }
            stripPrefix(line, "*** Add File:")?.let { rest ->
                sawCodexHeader = true
                commitCodex()
                activePath = rest
                activeMode = PatchSectionMode.ADD
                continue
            }
            stripPrefix(line, "*** Delete File:")?.let { rest ->
                sawCodexHeader = true
                commitCodex()
                activePath = rest
                activeMode = PatchSectionMode.DELETE
                continue
            }
            stripPrefix(line, "*** Move to:")?.let { rest ->
                if (activePath != null) activePath = rest
                continue
            }
            if (activePath != null) activeBody.add(line)
        }
        commitCodex()
        if (sawCodexHeader) return codexResults

        // Standard unified diff fallback (`--- a/...` / `+++ b/...`)
        val unifiedResults = mutableListOf<NativeToolFileMutation>()
        var uPath: String? = null
        var uMode = PatchSectionMode.UPDATE
        val uBody = mutableListOf<String>()

        fun stripAB(raw: String): String =
            if (raw.startsWith("a/") || raw.startsWith("b/")) raw.substring(2).trim() else raw.trim()

        fun commitUnified() {
            val path = uPath?.takeIf { it.isNotEmpty() } ?: return
            val stat = countUnifiedHunkLines(uBody, uMode)
            unifiedResults.add(
                NativeToolFileMutation(
                    rawPath = path,
                    toolName = toolName,
                    addedLines = stat?.first,
                    removedLines = stat?.second,
                    hasFullWrite = uMode == PatchSectionMode.ADD,
                ),
            )
            uPath = null
            uMode = PatchSectionMode.UPDATE
            uBody.clear()
        }

        var idx = 0
        while (idx < lines.size) {
            val line = lines[idx]
            if (line.startsWith("--- ") && idx + 1 < lines.size && lines[idx + 1].startsWith("+++ ")) {
                commitUnified()
                val fromRaw = line.substring(4).substringBefore('\t').trim()
                val toRaw = lines[idx + 1].substring(4).substringBefore('\t').trim()
                when {
                    fromRaw == "/dev/null" && toRaw != "/dev/null" -> {
                        uPath = stripAB(toRaw)
                        uMode = PatchSectionMode.ADD
                    }
                    toRaw == "/dev/null" && fromRaw != "/dev/null" -> {
                        uPath = stripAB(fromRaw)
                        uMode = PatchSectionMode.DELETE
                    }
                    toRaw != "/dev/null" -> {
                        uPath = stripAB(toRaw)
                        uMode = PatchSectionMode.UPDATE
                    }
                }
                idx += 2
                continue
            }
            if (uPath != null) uBody.add(line)
            idx += 1
        }
        commitUnified()
        return unifiedResults
    }

    fun computeLineDiffStat(before: String, after: String): Pair<Int, Int> {
        val a = if (before.isEmpty()) emptyList() else before.replace("\r\n", "\n").split('\n')
        val b = if (after.isEmpty()) emptyList() else after.replace("\r\n", "\n").split('\n')
        if (a.isEmpty()) return b.size to 0
        if (b.isEmpty()) return 0 to a.size

        var prefix = 0
        val minLen = min(a.size, b.size)
        while (prefix < minLen && a[prefix] == b[prefix]) prefix += 1
        var suffix = 0
        while (suffix < (minLen - prefix) && a[a.size - 1 - suffix] == b[b.size - 1 - suffix]) suffix += 1

        val midA = a.subList(prefix, a.size - suffix)
        val midB = b.subList(prefix, b.size - suffix)
        if (midA.isEmpty() && midB.isEmpty()) return 0 to 0
        if (midA.isEmpty()) return midB.size to 0
        if (midB.isEmpty()) return 0 to midA.size

        if (midA.size > MAX_EXACT_LCS_LINES_PER_SIDE || midB.size > MAX_EXACT_LCS_LINES_PER_SIDE) {
            val countsA = HashMap<String, Int>()
            for (line in midA) countsA[line] = (countsA[line] ?: 0) + 1
            var shared = 0
            for (line in midB) {
                val rem = countsA[line] ?: 0
                if (rem > 0) {
                    countsA[line] = rem - 1
                    shared += 1
                }
            }
            return max(0, midB.size - shared) to max(0, midA.size - shared)
        }

        var prev = IntArray(midB.size + 1)
        var curr = IntArray(midB.size + 1)
        for (i in midA.lastIndex downTo 0) {
            for (j in midB.lastIndex downTo 0) {
                curr[j] = if (midA[i] == midB[j]) prev[j + 1] + 1 else max(prev[j], curr[j + 1])
            }
            val tmp = prev
            prev = curr
            curr = tmp
        }
        val lcsLen = prev[0]
        return (midB.size - lcsLen) to (midA.size - lcsLen)
    }

    data class NormalizedPathResult(
        val relPath: String,
        val inWorktree: Boolean,
        val worktreeBranch: String?,
    )

    fun normalizeRelativePath(
        rawPath: String,
        rootPaths: List<String>,
    ): NormalizedPathResult? {
        val trimmed = rawPath.trim()
        if (trimmed.isEmpty() || trimmed.any { it.code <= 0x1F || it.code == 0x7F }) return null
        val normPath = stripMacPrivatePrefix(trimmed.replace('\\', '/'))
        val cleanedRoots = rootPaths.map(::normalizeRoot).filter { it.isNotEmpty() }

        val worktreeRoots = mutableListOf<Pair<String, String>>()
        val mainRoots = mutableListOf<String>()
        for (root in cleanedRoots) {
            val branch = detectWorktreeBranch(root)
            if (branch != null) {
                if (worktreeRoots.none { it.first == root }) worktreeRoots.add(root to branch)
            } else if (root !in mainRoots) {
                mainRoots.add(root)
            }
        }
        worktreeRoots.sortByDescending { it.first.length }
        mainRoots.sortByDescending { it.length }

        val sessionInWorktree = worktreeRoots.isNotEmpty()
        val primaryWorktreeBranch = worktreeRoots.firstOrNull()?.second

        if (!isAbsolute(normPath)) {
            val strippedDot = if (normPath.startsWith("./")) normPath.substring(2) else normPath
            val clean = cleanRelativeSegments(strippedDot) ?: return null
            return NormalizedPathResult(clean, sessionInWorktree, primaryWorktreeBranch)
        }

        for ((wtRoot, branch) in worktreeRoots) {
            val prefix = "$wtRoot/"
            if (normPath.startsWith(prefix)) {
                val clean = cleanRelativeSegments(normPath.substring(prefix.length)) ?: return null
                return NormalizedPathResult(clean, inWorktree = true, worktreeBranch = branch)
            }
        }

        for (root in mainRoots) {
            val prefix = "$root/"
            if (normPath.startsWith(prefix)) {
                val clean = cleanRelativeSegments(normPath.substring(prefix.length)) ?: return null
                return NormalizedPathResult(clean, inWorktree = false, worktreeBranch = null)
            }
        }

        if (cleanedRoots.isEmpty()) {
            val clean = cleanRelativeSegments(normPath.trimStart('/')) ?: return null
            return NormalizedPathResult(clean, inWorktree = false, worktreeBranch = null)
        }

        return null
    }

    fun buildTurnSummary(
        docFiles: List<NativeDocTurnChangedFile>,
        turnId: String?,
        undone: Boolean,
        tools: List<NativeChatToolCallItem>,
        toolMutationsByToolId: Map<String, List<NativeToolFileMutation>>,
        rootPaths: List<String>,
    ): NativeTurnChangedFilesSummary? {
        val toolStatsByRelPath = HashMap<String, Triple<Int, Int, Boolean>>()
        val derivedOrder = mutableListOf<String>()
        val derivedMap = HashMap<String, DerivedAccumulator>()

        for (tool in tools) {
            if (tool.status != NativeChatToolStatus.OK || tool.name !in MUTATING_FILE_TOOLS) continue
            val recorded = toolMutationsByToolId[tool.id]
            val mutations = when {
                !recorded.isNullOrEmpty() -> recorded
                !tool.filePath.isNullOrBlank() -> listOf(
                    NativeToolFileMutation(
                        rawPath = tool.filePath,
                        toolName = tool.name,
                        hasFullWrite = tool.name in FULL_WRITE_TOOLS,
                    ),
                )
                else -> emptyList()
            }

            for (mutation in mutations) {
                val resolved = normalizeRelativePath(mutation.rawPath, rootPaths) ?: continue
                if (mutation.addedLines != null && mutation.removedLines != null) {
                    val prev = toolStatsByRelPath[resolved.relPath] ?: Triple(0, 0, false)
                    toolStatsByRelPath[resolved.relPath] =
                        Triple(prev.first + mutation.addedLines, prev.second + mutation.removedLines, true)
                }
                val key = "${if (resolved.inWorktree) "wt:" else "main:"}${resolved.relPath}"
                val acc = derivedMap.getOrPut(key) {
                    derivedOrder.add(key)
                    DerivedAccumulator(key, resolved.relPath, resolved.inWorktree, resolved.worktreeBranch)
                }
                acc.toolNames.add(mutation.toolName)
                if (mutation.hasFullWrite) acc.hasFullWrite = true
                if (mutation.addedLines != null && mutation.removedLines != null) {
                    acc.addedLines += mutation.addedLines
                    acc.removedLines += mutation.removedLines
                    acc.hasLineStat = true
                }
            }
        }

        // Source A: Pocket Agent server-authoritative `turn_complete.changedFiles`
        if (docFiles.isNotEmpty()) {
            val entries = ArrayList<NativeTurnChangedFileEntry>(docFiles.size)
            var totalAdded = 0
            var totalRemoved = 0
            var anyLineCount = false
            for (f in docFiles) {
                val stat = toolStatsByRelPath[f.relPath]
                if (stat != null && stat.third) {
                    totalAdded += stat.first
                    totalRemoved += stat.second
                    anyLineCount = true
                }
                entries.add(
                    NativeTurnChangedFileEntry(
                        id = f.id,
                        relPath = f.relPath,
                        summary = f.summary.takeIf { it.isNotEmpty() },
                        addedLines = if (stat?.third == true) stat.first else null,
                        removedLines = if (stat?.third == true) stat.second else null,
                        workspaceId = f.workspaceId,
                        versionId = f.versionId,
                        tombstone = f.tombstone,
                        action = f.action,
                        isFromDocWorkspace = true,
                    ),
                )
            }
            return NativeTurnChangedFilesSummary(
                files = entries,
                turnId = turnId,
                undone = undone,
                hasDocWorkspaceFiles = true,
                totalAddedLines = totalAdded,
                totalRemovedLines = totalRemoved,
                hasLineCounts = anyLineCount,
            )
        }

        // Source B: Coding-agent derived changed files
        if (derivedOrder.isEmpty()) return null
        val entries = ArrayList<NativeTurnChangedFileEntry>(derivedOrder.size)
        var totalAdded = 0
        var totalRemoved = 0
        var anyLineCount = false

        for (key in derivedOrder) {
            val acc = derivedMap[key] ?: continue
            val uniqueTools = acc.toolNames.distinct()
            val verb = if (acc.hasFullWrite && uniqueTools.size == 1) "Wrote" else "Edited"
            val summary = "$verb via ${uniqueTools.joinToString(", ")}"
            if (acc.hasLineStat) {
                totalAdded += acc.addedLines
                totalRemoved += acc.removedLines
                anyLineCount = true
            }
            entries.add(
                NativeTurnChangedFileEntry(
                    id = acc.id,
                    relPath = acc.relPath,
                    summary = summary,
                    addedLines = if (acc.hasLineStat) acc.addedLines else null,
                    removedLines = if (acc.hasLineStat) acc.removedLines else null,
                    action = if (acc.hasFullWrite) "created" else "modified",
                    inWorktree = acc.inWorktree,
                    worktreeBranch = acc.worktreeBranch,
                    isFromDocWorkspace = false,
                ),
            )
        }

        return NativeTurnChangedFilesSummary(
            files = entries,
            turnId = turnId,
            undone = false,
            hasDocWorkspaceFiles = false,
            totalAddedLines = totalAdded,
            totalRemovedLines = totalRemoved,
            hasLineCounts = anyLineCount,
        )
    }

    fun matchDiffFilePath(requestedRelPath: String, diffFiles: List<GitDiffFile>): String? {
        val needle = requestedRelPath.trim().replace('\\', '/')
        if (needle.isEmpty()) return null
        diffFiles.firstOrNull { it.newPath == needle || it.oldPath == needle }?.let { return it.newPath }
        val suffix = "/$needle"
        return diffFiles.firstOrNull {
            it.newPath.endsWith(suffix) || it.oldPath?.endsWith(suffix) == true
        }?.newPath
    }

    private data class DerivedAccumulator(
        val id: String,
        val relPath: String,
        val inWorktree: Boolean,
        val worktreeBranch: String?,
        val toolNames: MutableList<String> = mutableListOf(),
        var hasFullWrite: Boolean = false,
        var addedLines: Int = 0,
        var removedLines: Int = 0,
        var hasLineStat: Boolean = false,
    )

    private fun candidateFilePath(explicitFilePath: String?, input: JsonObject): String? {
        if (!explicitFilePath.isNullOrBlank()) return explicitFilePath
        for (key in listOf("file_path", "path", "TargetFile", "target_file", "notebook_path")) {
            val value = input.cfStr(key)?.takeIf { it.isNotBlank() }
            if (value != null) return value
        }
        return null
    }

    private fun extractBeforeAfterLineStat(toolName: String, input: JsonObject): Pair<Int, Int>? {
        if (toolName == "Edit") {
            val before = input.cfStr("old_string")
            val after = input.cfStr("new_string")
            if (before != null && after != null) return computeLineDiffStat(before, after)
        }
        if (toolName == "Write") {
            val after = input.cfStr("content") ?: input.cfStr("file_text")
            if (after != null) return computeLineDiffStat("", after)
        }
        if (toolName == "write_file") {
            val after = input.cfStr("content")
            if (after != null) return computeLineDiffStat("", after)
        }
        if (toolName == "write_to_file" || toolName == "write") {
            val after = input.cfStr("CodeContent") ?: input.cfStr("content") ?: input.cfStr("file_text")
            if (after != null) return computeLineDiffStat("", after)
        }
        if (toolName == "replace_file_content" || toolName == "edit") {
            val before = input.cfStr("TargetContent") ?: input.cfStr("old_string") ?: input.cfStr("oldText")
            val after = input.cfStr("ReplacementContent") ?: input.cfStr("new_string") ?: input.cfStr("newText")
            if (before != null && after != null) return computeLineDiffStat(before, after)
        }
        if (toolName == "edit_file") {
            val edits = input["edits"] as? JsonArray
            if (edits != null) {
                var add = 0
                var rem = 0
                var matched = false
                for (e in edits) {
                    val obj = e as? JsonObject ?: continue
                    val oldT = obj.cfStr("oldText")
                    val newT = obj.cfStr("newText")
                    if (oldT != null && newT != null) {
                        val s = computeLineDiffStat(oldT, newT)
                        add += s.first
                        rem += s.second
                        matched = true
                    }
                }
                if (matched) return add to rem
            }
        }
        if (toolName == "MultiEdit") {
            val edits = input["edits"] as? JsonArray
            if (edits != null) {
                var add = 0
                var rem = 0
                var matched = false
                for (e in edits) {
                    val obj = e as? JsonObject ?: continue
                    val oldT = obj.cfStr("old_string")
                    val newT = obj.cfStr("new_string")
                    if (oldT != null && newT != null) {
                        val s = computeLineDiffStat(oldT, newT)
                        add += s.first
                        rem += s.second
                        matched = true
                    }
                }
                if (matched) return add to rem
            }
        }
        if (toolName == "multi_replace_file_content") {
            val chunks = input["ReplacementChunks"] as? JsonArray
            if (chunks != null) {
                var add = 0
                var rem = 0
                var matched = false
                for (c in chunks) {
                    val obj = c as? JsonObject ?: continue
                    val oldT = obj.cfStr("TargetContent")
                    val newT = obj.cfStr("ReplacementContent")
                    if (oldT != null && newT != null) {
                        val s = computeLineDiffStat(oldT, newT)
                        add += s.first
                        rem += s.second
                        matched = true
                    }
                }
                if (matched) return add to rem
            }
        }
        if (toolName == "NotebookEdit") {
            val after = input.cfStr("new_source")
            if (after != null) {
                return computeLineDiffStat(input.cfStr("old_source").orEmpty(), after)
            }
        }
        val rawDiff = input["_diff"] as? JsonObject
        if (rawDiff != null) {
            val before = rawDiff.cfStr("before")
            val after = rawDiff.cfStr("after")
            if (before != null && after != null) return computeLineDiffStat(before, after)
        }
        return null
    }

    private fun countUnifiedHunkLines(bodyLines: List<String>, mode: PatchSectionMode): Pair<Int, Int>? {
        var added = 0
        var removed = 0
        var sawLine = false
        for (line in bodyLines) {
            if (line.startsWith("@@") ||
                line == "*** End of File" ||
                line.startsWith("\\ No newline") ||
                line.startsWith("+++ ") ||
                line.startsWith("--- ")
            ) {
                continue
            }
            when {
                line.startsWith("+") -> {
                    sawLine = true
                    added += 1
                }
                line.startsWith("-") -> {
                    sawLine = true
                    removed += 1
                }
                line.startsWith(" ") -> sawLine = true
                mode == PatchSectionMode.ADD -> {
                    sawLine = true
                    added += 1
                }
            }
        }
        if (!sawLine) return null
        return (if (mode == PatchSectionMode.DELETE) 0 else added) to
            (if (mode == PatchSectionMode.ADD) 0 else removed)
    }

    private fun stripPrefix(line: String, prefix: String): String? {
        if (!line.startsWith(prefix)) return null
        return line.substring(prefix.length).trim().takeIf { it.isNotEmpty() }
    }

    private fun stripMacPrivatePrefix(path: String): String {
        for (sub in listOf("/var", "/tmp", "/etc")) {
            val priv = "/private$sub"
            if (path == priv) return sub
            if (path.startsWith("$priv/")) return path.substring("/private".length)
        }
        return path
    }

    private fun normalizeRoot(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val norm = stripMacPrivatePrefix(trimmed.replace('\\', '/'))
        return if (norm.length > 1) norm.trimEnd('/').ifEmpty { "/" } else norm
    }

    private fun isAbsolute(path: String): Boolean {
        if (path.startsWith("/")) return true
        return path.length >= 3 && path[0].isLetter() && path[1] == ':' && path[2] == '/'
    }

    private fun detectWorktreeBranch(normRoot: String): String? {
        val marker = "/.worktrees/"
        val idx = normRoot.lastIndexOf(marker)
        if (idx < 0) return null
        val tail = normRoot.substring(idx + marker.length)
        return tail.substringBefore('/').takeIf { it.isNotEmpty() }
    }

    private fun cleanRelativeSegments(raw: String): String? {
        val segments = mutableListOf<String>()
        for (part in raw.split('/')) {
            if (part.isEmpty() || part == ".") continue
            if (part == "..") return null
            segments.add(part)
        }
        if (segments.isEmpty() || segments[0] in IGNORED_TOP_SEGMENTS) return null
        return segments.joinToString("/")
    }
}

private fun JsonObject.cfStr(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

private fun JsonObject.cfBool(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.booleanOrNull

private fun JsonObject.cfLong(key: String): Long? =
    (this[key] as? JsonPrimitive)?.longOrNull
