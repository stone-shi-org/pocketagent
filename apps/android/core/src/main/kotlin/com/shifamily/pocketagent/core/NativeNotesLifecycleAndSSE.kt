package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

// ---- Native Notes File/Folder CRUD, Pin/Star, Trash, Uploads & Vault SSE (PA-456) ----

object NativeNotesAttachmentLimits {
    /** Server-enforced raw attachment byte cap (`packages/protocol/src/prompt-attachment.ts`). */
    const val MAX_ATTACHMENT_UPLOAD_BYTES: Int = 20 * 1024 * 1024

    /** Server-enforced maximum filename length (`MAX_ATTACHMENT_NAME_CHARS`). */
    const val MAX_ATTACHMENT_NAME_CHARS: Int = 255
}

/**
 * Validates and normalizes a new Markdown note path, combining an optional [parentFolder]
 * and appending `.md` when no Markdown extension is supplied.
 * Strictly refuses `..`, `.obsidian`, `.git`, `.worktrees`, `.annotations`,
 * `.pocketagent-notes`, absolute paths, and control characters.
 */
fun NativeNotesPathPolicy.normalizeNewNotePath(rawName: String, parentFolder: String? = null): String? {
    val trimmed = rawName.trim().replace('\\', '/')
    if (trimmed.isEmpty() || trimmed.startsWith("/")) return null
    val combined = if (!parentFolder.isNullOrBlank()) {
        val cleanParent = normalizeSafeVaultPath(parentFolder) ?: return null
        "$cleanParent/$trimmed"
    } else {
        trimmed
    }
    val cleanBase = normalizeSafeVaultPath(combined) ?: return null
    return if (isMarkdownPath(cleanBase)) cleanBase else normalizeSafeVaultPath("$cleanBase.md")
}

/** Validates and normalizes a new folder path, combining an optional [parentFolder]. */
fun NativeNotesPathPolicy.normalizeNewFolderPath(rawName: String, parentFolder: String? = null): String? {
    val trimmed = rawName.trim().replace('\\', '/')
    if (trimmed.isEmpty() || trimmed.startsWith("/")) return null
    val combined = if (!parentFolder.isNullOrBlank()) {
        val cleanParent = normalizeSafeVaultPath(parentFolder) ?: return null
        "$cleanParent/$trimmed"
    } else {
        trimmed
    }
    return normalizeSafeVaultPath(combined)
}

/**
 * Validates a rename or move target path for an existing file or folder.
 * Preserves `.md` when renaming a Markdown note without typing an extension, refuses
 * identical paths, refuses moving a folder inside itself, and strictly enforces
 * [NativeNotesPathPolicy.normalizeSafeVaultPath] on both endpoints.
 */
fun NativeNotesPathPolicy.normalizeRenameTargetPath(
    fromPath: String,
    targetInput: String,
    isDir: Boolean,
): String? {
    val cleanFrom = normalizeSafeVaultPath(fromPath) ?: return null
    val trimmed = targetInput.trim().replace('\\', '/')
    if (trimmed.isEmpty() || trimmed.startsWith("/")) return null
    val candidate = if (!isDir && isMarkdownPath(cleanFrom) && fileExtension(trimmed).isEmpty()) {
        "$trimmed.md"
    } else {
        trimmed
    }
    val cleanTo = normalizeSafeVaultPath(candidate) ?: return null
    if (cleanTo == cleanFrom) return null
    if (isDir && cleanTo.startsWith("$cleanFrom/")) return null
    return cleanTo
}

/** Sanitizes an attachment filename for `POST /api/notes/vaults/:id/attachments?name=...`. */
fun NativeNotesPathPolicy.sanitizeAttachmentFileName(raw: String, fallbackExtension: String = "bin"): String {
    val lastSeg = raw.trim().replace('\\', '/').substringAfterLast('/')
    val sb = StringBuilder(lastSeg.length)
    for (ch in lastSeg) {
        if (ch == '\n' || ch == '\r' || Character.isISOControl(ch)) continue
        sb.append(ch)
    }
    var cleaned = sb.toString().trim().trimStart('.').replace("..", ".")
    if (cleaned.length > 180) {
        val ext = fileExtension(cleaned)
        cleaned = if (ext.isNotEmpty() && ext.length <= 12) {
            val stemLimit = maxOf(1, 180 - ext.length - 1)
            "${cleaned.take(stemLimit)}.$ext"
        } else {
            cleaned.take(180)
        }
    }
    if (cleaned.isEmpty()) {
        val ext = fallbackExtension.trim().trimStart('.')
        return if (ext.isEmpty()) "attachment.bin" else "attachment.$ext"
    }
    return cleaned
}

// ---- Domain Models ----

enum class NativeVaultTreeFilter(val label: String) {
    ALL("All"),
    STARRED("Starred"),
    PINNED("Pinned"),
}

data class NativeRenameLinkSample(
    val line: Int,
    val before: String,
    val after: String,
)

data class NativeRenameAffectedNote(
    val path: String,
    val linkCount: Int,
    val samples: List<NativeRenameLinkSample> = emptyList(),
)

data class NativeRenamePreview(
    val fromPath: String,
    val toPath: String,
    val isDir: Boolean,
    val movedFileCount: Int,
    val affectedNoteCount: Int,
    val totalLinkUpdates: Int,
    val linkStyle: String = "wikilink",
    val affectedNotes: List<NativeRenameAffectedNote> = emptyList(),
)

data class NativeRenameResult(
    val changeId: String,
    val fromPath: String,
    val toPath: String,
    val isDir: Boolean,
    val movedFileCount: Int,
    val updatedNotePaths: List<String> = emptyList(),
    val totalLinkUpdates: Int = 0,
    val linkStyle: String = "wikilink",
    val commitSha: String? = null,
)

data class NativeUndoConflict(
    val relPath: String,
    val currentActor: String,
    val changedAt: Long,
    val reason: String,
)

data class NativeUndoChangeResult(
    val ok: Boolean,
    val changeId: String,
    val restoredPaths: List<String>,
    val skippedConflicts: List<NativeUndoConflict> = emptyList(),
    val commitSha: String? = null,
)

/** Strictly memory-only 1-tap Undo banner shown after a rename/move change batch. */
data class NativeVaultUndoToast(
    val changeId: String,
    val vaultId: String,
    val hostId: String?,
    val fromPath: String,
    val toPath: String,
    val isDir: Boolean,
    val movedFileCount: Int,
    val totalLinkUpdates: Int,
    val summary: String,
)

data class NativeTrashEntry(
    val versionId: String,
    val relPath: String,
    val name: String,
    val size: Int,
    val deletedAt: Long,
    val actor: String,
    val chatId: String? = null,
    val chatTitle: String? = null,
    val sha256: String = "",
    val summary: String = "",
)

data class NativeTrashRestoreResult(
    val ok: Boolean,
    val relPath: String,
    val versionId: String? = null,
)

data class NativeTrashPurgeResult(
    val ok: Boolean,
    val deletedFiles: Int,
    val deletedVersions: Int,
    val freedBlobs: Int,
)

data class NativeNoteAttachmentUploadResult(
    val path: String,
    val name: String,
    val size: Int,
    val mtimeMs: Double,
    val embedText: String,
) {
    /** Guaranteed Obsidian embed syntax (`![[filename]]` fallback if server omits `embedText`). */
    val effectiveEmbedText: String
        get() = embedText.trim().ifEmpty { "![[$name]]" }
}

/** Strictly memory-only notice shown when SSE detects a remote edit on a dirty Quick Editor draft. */
data class NativeRemoteNoteUpdateNotice(
    val vaultId: String,
    val hostId: String?,
    val path: String,
    val version: String,
    val actorLabel: String,
    val changedAt: Long,
    val serverContent: String? = null,
)

sealed class NativeVaultSSEState {
    data object Disconnected : NativeVaultSSEState()
    data object Connecting : NativeVaultSSEState()
    data object Connected : NativeVaultSSEState()
    data class Reconnecting(val attempt: Int) : NativeVaultSSEState()
}

/** Vault-scoped live events emitted by `GET [/h/<hostId>]/api/notes/vaults/:id/events`. */
sealed class NativeVaultEvent {
    data class Connected(val vaultId: String) : NativeVaultEvent()

    data class FileChanged(
        val vaultId: String,
        val path: String,
        val version: String,
        val size: Int,
        val mtimeMs: Double,
        val actor: String,
        val actorLabel: String,
        val changedAt: Long,
        val created: Boolean,
    ) : NativeVaultEvent()

    data class FileDeleted(
        val vaultId: String,
        val path: String,
        val actor: String,
        val actorLabel: String,
        val changedAt: Long,
    ) : NativeVaultEvent()

    data class FileRenamed(
        val vaultId: String,
        val fromPath: String,
        val toPath: String,
        val version: String,
        val size: Int,
        val mtimeMs: Double,
        val actor: String,
        val actorLabel: String,
        val changedAt: Long,
    ) : NativeVaultEvent()

    data class TreeChanged(val vaultId: String, val changedAt: Long) : NativeVaultEvent()
    data class VaultResync(val vaultId: String, val changedAt: Long, val reason: String) : NativeVaultEvent()
    data class AnnotationsChanged(
        val vaultId: String,
        val path: String,
        val version: String?,
        val changedAt: Long,
    ) : NativeVaultEvent()

    data class WatcherStatus(val vaultId: String) : NativeVaultEvent()
    data class SyncStatus(val vaultId: String, val status: NativeVaultSyncStatus? = null) : NativeVaultEvent()
    data class Other(val type: String, val vaultId: String?) : NativeVaultEvent()
}

// ---- Pure Vault SSE Frame Parser ----

/**
 * Pure-JVM SSE parser decoding `GET /api/notes/vaults/:id/events` frames
 * (`data: <json>\n\n`, `: ping\n\n` heartbeats, CRLF endings, multi-line `data:`).
 * Malformed JSON frames are safely skipped without aborting the stream.
 */
class NativeVaultSSEParser {
    private val dataLines = ArrayList<String>()

    fun feedLine(rawLine: String): NativeVaultEvent? {
        val line = if (rawLine.endsWith("\r")) rawLine.dropLast(1) else rawLine
        if (line.isEmpty()) {
            return flush()
        }
        if (line.startsWith(":")) {
            return null
        }
        if (line.startsWith("data:")) {
            var value = line.substring(5)
            if (value.startsWith(" ")) {
                value = value.substring(1)
            }
            dataLines.add(value)
        }
        return null
    }

    fun flush(): NativeVaultEvent? {
        if (dataLines.isEmpty()) return null
        val payload = dataLines.joinToString("\n")
        dataLines.clear()
        return decodeEvent(payload)
    }

    companion object {
        private val json = Json { ignoreUnknownKeys = true }

        fun decodeEvent(jsonString: String): NativeVaultEvent? {
            val obj = try {
                json.parseToJsonElement(jsonString) as? JsonObject
            } catch (_: Exception) {
                null
            } ?: return null

            val type = (obj["type"] as? JsonPrimitive)?.contentOrNull ?: return null
            val vaultId = (obj["vaultId"] as? JsonPrimitive)?.contentOrNull.orEmpty()

            return when (type) {
                "connected" -> NativeVaultEvent.Connected(vaultId = vaultId)

                "file_changed" -> {
                    val rawPath = (obj["path"] as? JsonPrimitive)?.contentOrNull ?: return null
                    val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPath) ?: return null
                    val actor = (obj["actor"] as? JsonPrimitive)?.contentOrNull ?: "external"
                    NativeVaultEvent.FileChanged(
                        vaultId = vaultId,
                        path = cleanPath,
                        version = (obj["version"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                        size = maxOf(0, (obj["size"] as? JsonPrimitive)?.intOrNull ?: 0),
                        mtimeMs = (obj["mtimeMs"] as? JsonPrimitive)?.doubleOrNull ?: 0.0,
                        actor = actor,
                        actorLabel = (obj["actorLabel"] as? JsonPrimitive)?.contentOrNull ?: actor,
                        changedAt = (obj["changedAt"] as? JsonPrimitive)?.longOrNull ?: 0L,
                        created = (obj["created"] as? JsonPrimitive)?.booleanOrNull ?: false,
                    )
                }

                "file_deleted" -> {
                    val rawPath = (obj["path"] as? JsonPrimitive)?.contentOrNull ?: return null
                    val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPath) ?: return null
                    val actor = (obj["actor"] as? JsonPrimitive)?.contentOrNull ?: "external"
                    NativeVaultEvent.FileDeleted(
                        vaultId = vaultId,
                        path = cleanPath,
                        actor = actor,
                        actorLabel = (obj["actorLabel"] as? JsonPrimitive)?.contentOrNull ?: actor,
                        changedAt = (obj["changedAt"] as? JsonPrimitive)?.longOrNull ?: 0L,
                    )
                }

                "file_renamed" -> {
                    val rawFrom = (obj["fromPath"] as? JsonPrimitive)?.contentOrNull ?: return null
                    val rawTo = (obj["toPath"] as? JsonPrimitive)?.contentOrNull ?: return null
                    val cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(rawFrom) ?: return null
                    val cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(rawTo) ?: return null
                    val actor = (obj["actor"] as? JsonPrimitive)?.contentOrNull ?: "external"
                    NativeVaultEvent.FileRenamed(
                        vaultId = vaultId,
                        fromPath = cleanFrom,
                        toPath = cleanTo,
                        version = (obj["version"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                        size = maxOf(0, (obj["size"] as? JsonPrimitive)?.intOrNull ?: 0),
                        mtimeMs = (obj["mtimeMs"] as? JsonPrimitive)?.doubleOrNull ?: 0.0,
                        actor = actor,
                        actorLabel = (obj["actorLabel"] as? JsonPrimitive)?.contentOrNull ?: actor,
                        changedAt = (obj["changedAt"] as? JsonPrimitive)?.longOrNull ?: 0L,
                    )
                }

                "tree_changed" -> NativeVaultEvent.TreeChanged(
                    vaultId = vaultId,
                    changedAt = (obj["changedAt"] as? JsonPrimitive)?.longOrNull ?: 0L,
                )

                "vault_resync" -> NativeVaultEvent.VaultResync(
                    vaultId = vaultId,
                    changedAt = (obj["changedAt"] as? JsonPrimitive)?.longOrNull ?: 0L,
                    reason = (obj["reason"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                )

                "annotations_changed" -> {
                    val rawPath = (obj["path"] as? JsonPrimitive)?.contentOrNull ?: return null
                    val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPath) ?: return null
                    NativeVaultEvent.AnnotationsChanged(
                        vaultId = vaultId,
                        path = cleanPath,
                        version = (obj["version"] as? JsonPrimitive)?.contentOrNull,
                        changedAt = (obj["changedAt"] as? JsonPrimitive)?.longOrNull ?: 0L,
                    )
                }

                "watcher_status" -> NativeVaultEvent.WatcherStatus(vaultId = vaultId)
                "sync_status" -> NativeVaultEvent.SyncStatus(
                    vaultId = vaultId,
                    status = NativeVaultSyncStatusDto.decodeFromJsonElement(obj["status"]),
                )
                else -> NativeVaultEvent.Other(type = type, vaultId = vaultId.ifEmpty { null })
            }
        }
    }
}

// ---- Filtered Tree Builder Helper ----

fun NativeVaultTreeBuilder.filteredNodes(
    entries: List<NativeVaultTreeEntry>,
    treeNodes: List<NativeVaultTreeNode>,
    filter: NativeVaultTreeFilter,
): List<NativeVaultTreeNode> = when (filter) {
    NativeVaultTreeFilter.ALL -> treeNodes
    NativeVaultTreeFilter.STARRED -> entries
        .filter { !it.isDir && it.starred && !NativeNotesPathPolicy.isForbiddenSystemPath(it.path) }
        .sortedWith(
            compareByDescending<NativeVaultTreeEntry> { it.pinned }
                .thenBy { it.name.lowercase() }
                .thenBy { it.path },
        )
        .map { NativeVaultTreeNode(path = it.path, name = it.name, isDir = false, entry = it) }

    NativeVaultTreeFilter.PINNED -> entries
        .filter { !it.isDir && it.pinned && !NativeNotesPathPolicy.isForbiddenSystemPath(it.path) }
        .sortedWith(compareBy<NativeVaultTreeEntry> { it.name.lowercase() }.thenBy { it.path })
        .map { NativeVaultTreeNode(path = it.path, name = it.name, isDir = false, entry = it) }
}

// ---- Authenticated Request Builders (CRUD, Pin/Star, Trash, Uploads, Vault SSE) ----

object NativeNotesLifecycleRequestBuilder {
    fun createNoteRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        content: String = "",
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        if (!NativeNotesPathPolicy.isMarkdownPath(cleanPath)) return null
        if (content.toByteArray(Charsets.UTF_8).size > NativeNoteEditorRequestBuilder.MAX_EDITABLE_NOTE_BYTES) {
            return null
        }
        val bodyJson = buildJsonObject {
            put("path", cleanPath)
            put("content", content)
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/note",
            method = "POST",
            bodyJson = bodyJson,
            cookieHeader = cookieHeader,
        )
    }

    fun createFolderRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        val bodyJson = buildJsonObject { put("path", cleanPath) }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/doc-workspaces/$encVault/files/mkdir",
            method = "POST",
            bodyJson = bodyJson,
            cookieHeader = cookieHeader,
        )
    }

    fun previewRenameRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        fromPath: String,
        toPath: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath) ?: return null
        val cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath) ?: return null
        if (cleanFrom == cleanTo) return null
        val bodyJson = buildJsonObject {
            put("fromPath", cleanFrom)
            put("toPath", cleanTo)
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/rename/preview",
            method = "POST",
            bodyJson = bodyJson,
            cookieHeader = cookieHeader,
        )
    }

    fun executeRenameRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        fromPath: String,
        toPath: String,
        updateLinks: Boolean = true,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath) ?: return null
        val cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath) ?: return null
        if (cleanFrom == cleanTo) return null
        val bodyJson = buildJsonObject {
            put("fromPath", cleanFrom)
            put("toPath", cleanTo)
            put("updateLinks", updateLinks)
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/rename",
            method = "POST",
            bodyJson = bodyJson,
            cookieHeader = cookieHeader,
        )
    }

    fun undoVaultChangeRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        changeId: String,
        confirmConflicts: Boolean = false,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        if (!OfflineNoteRequestValidator.isValidOpaqueId(changeId)) return null
        val bodyJson = buildJsonObject {
            put("confirmConflicts", confirmConflicts)
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encChange = AttentionInboxRequestBuilder.encodeSegment(changeId)
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/changes/$encChange/undo",
            method = "POST",
            bodyJson = bodyJson,
            cookieHeader = cookieHeader,
        )
    }

    fun deleteFileRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        baseVersion: String? = null,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        val query = buildString {
            append("path=").append(encPath)
            if (!baseVersion.isNullOrBlank()) {
                append("&baseVersion=").append(AttentionInboxRequestBuilder.encodeQueryValue(baseVersion.trim()))
            }
        }
        return makeSimpleRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/doc-workspaces/$encVault/files?$query",
            method = "DELETE",
            cookieHeader = cookieHeader,
        )
    }

    fun listTrashRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeSimpleRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/doc-workspaces/$encVault/trash",
            method = "GET",
            cookieHeader = cookieHeader,
        )
    }

    fun restoreTrashRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        versionId: String,
        path: String? = null,
        overwrite: Boolean = false,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        if (!OfflineNoteRequestValidator.isValidOpaqueId(versionId)) return null
        val cleanPath = if (!path.isNullOrBlank()) {
            NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        } else {
            null
        }
        val bodyJson = buildJsonObject {
            put("versionId", versionId)
            if (cleanPath != null) put("path", cleanPath)
            put("overwrite", overwrite)
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/doc-workspaces/$encVault/trash/restore",
            method = "POST",
            bodyJson = bodyJson,
            cookieHeader = cookieHeader,
        )
    }

    fun purgeTrashItemRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        versionId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        if (!OfflineNoteRequestValidator.isValidOpaqueId(versionId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encVer = AttentionInboxRequestBuilder.encodeSegment(versionId)
        return makeSimpleRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/doc-workspaces/$encVault/trash/$encVer",
            method = "DELETE",
            cookieHeader = cookieHeader,
        )
    }

    fun emptyTrashRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeSimpleRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/doc-workspaces/$encVault/trash",
            method = "DELETE",
            cookieHeader = cookieHeader,
        )
    }

    fun setNotePinRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        pinned: Boolean,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        val bodyJson = buildJsonObject {
            put("path", cleanPath)
            put("pinned", pinned)
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/pin",
            method = "POST",
            bodyJson = bodyJson,
            cookieHeader = cookieHeader,
        )
    }

    fun setNoteStarRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        starred: Boolean,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        val bodyJson = buildJsonObject {
            put("path", cleanPath)
            put("starred", starred)
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return makeJsonRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/star",
            method = "POST",
            bodyJson = bodyJson,
            cookieHeader = cookieHeader,
        )
    }

    fun uploadAttachmentRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        fileName: String,
        mimeType: String?,
        notePath: String? = null,
        bytes: ByteArray,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        if (bytes.isEmpty() || bytes.size > NativeNotesAttachmentLimits.MAX_ATTACHMENT_UPLOAD_BYTES) {
            return null
        }
        val safeName = NativeNotesPathPolicy.sanitizeAttachmentFileName(fileName)
        if (safeName.length > NativeNotesAttachmentLimits.MAX_ATTACHMENT_NAME_CHARS) return null
        val safeNotePath = if (!notePath.isNullOrBlank()) {
            NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) ?: return null
        } else {
            null
        }
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val query = buildString {
            append("name=").append(AttentionInboxRequestBuilder.encodeQueryValue(safeName))
            if (safeNotePath != null) {
                append("&notePath=").append(AttentionInboxRequestBuilder.encodeQueryValue(safeNotePath))
            }
        }
        val fullUrl = "$normalized$prefix/api/notes/vaults/$encVault/attachments?$query"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        val contentType = mimeType?.trim()?.takeIf { it.isNotEmpty() } ?: "application/octet-stream"
        return HttpRequest(
            url = fullUrl,
            method = "POST",
            headers = mapOf(
                "Content-Type" to contentType,
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bytes,
        )
    }

    fun vaultEventsRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val fullUrl = "$normalized$prefix/api/notes/vaults/$encVault/events"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = "GET",
            headers = mapOf(
                "Accept" to "text/event-stream",
                "Cache-Control" to "no-cache",
                "Cookie" to cookieHeader,
            ),
        )
    }

    private fun makeSimpleRequest(
        baseUrlString: String,
        path: String,
        method: String,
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
        val headers = buildMap {
            put("Accept", "application/json")
            put("Cookie", cookieHeader)
            if (method != "GET") {
                put("Origin", origin.serialized)
            }
        }
        return HttpRequest(url = fullUrl, method = method, headers = headers)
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
