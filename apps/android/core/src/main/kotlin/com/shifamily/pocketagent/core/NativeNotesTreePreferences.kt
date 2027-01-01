package com.shifamily.pocketagent.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/**
 * Constants for persisted per-vault Native Notes tree & last-note preferences (`PA-455`).
 *
 * Mirror of iOS/macOS `NativeNotesTreePreferences` (`PocketAgentCore`) and Web
 * `vault-tree-pref.ts` / `vault-last-note-pref.ts`.
 */
object NativeNotesTreePreferencesLimits {
    /** Default bounded LRU cap matching Web `vault-last-note-pref.ts` (`MAX_ENTRIES = 64`). */
    const val DEFAULT_MAX_VAULTS: Int = 64

    /** Maximum number of expanded folder paths persisted per vault. */
    const val MAX_EXPANDED_FOLDERS_PER_VAULT: Int = 512

    /** Key inside backup-excluded `pocketagent_fast_path_prefs` SharedPreferences. */
    const val PREF_KEY_TREE_STATE_V1: String = "native_notes_tree_prefs_v1"
}

/**
 * Canonical `(serverId, hostId, vaultId)` scope isolating persisted Native Notes tree state
 * and last-opened note across servers, Hub hosts, and vaults.
 */
data class NativeNotesVaultScope(
    val serverId: String,
    val hostId: String?,
    val vaultId: String,
) {
    companion object {
        fun createOrNull(serverId: String, hostId: String? = null, vaultId: String): NativeNotesVaultScope? {
            val normServer = normalizeServerId(serverId) ?: return null
            val normVault = normalizeVaultId(vaultId) ?: return null
            return NativeNotesVaultScope(
                serverId = normServer,
                hostId = normalizeHostId(hostId),
                vaultId = normVault,
            )
        }

        fun normalizeServerId(raw: String): String? {
            val trimmed = raw.trim().lowercase()
            if (trimmed.isEmpty() || trimmed.toByteArray(Charsets.UTF_8).size > 128) return null
            return trimmed
        }

        fun normalizeHostId(raw: String?): String? {
            val trimmed = raw?.trim() ?: return null
            if (trimmed.isEmpty() || trimmed.toByteArray(Charsets.UTF_8).size > 128) return null
            return trimmed
        }

        fun normalizeVaultId(raw: String): String? {
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || trimmed.toByteArray(Charsets.UTF_8).size > 256) return null
            return trimmed
        }
    }
}

/**
 * Per-vault persisted tree & last-note UI preference state.
 *
 * On a brand-new vault with no saved preference, [expandedFolderPaths] is empty (all folders
 * start collapsed; `artifacts/` and top-level folders are never force-opened),
 * [lastOpenedNotePath] is `null`, and [showsTreeSidebar] is `null` (defaulting to `true`).
 */
data class NativeNotesVaultTreeState(
    val expandedFolderPaths: Set<String> = emptySet(),
    val lastOpenedNotePath: String? = null,
    val showsTreeSidebar: Boolean? = null,
) {
    val isAllDefault: Boolean
        get() = expandedFolderPaths.isEmpty() && lastOpenedNotePath == null && showsTreeSidebar == null

    fun sanitized(): NativeNotesVaultTreeState = NativeNotesVaultTreeState(
        expandedFolderPaths = sanitizeFolders(expandedFolderPaths),
        lastOpenedNotePath = lastOpenedNotePath?.let(NativeNotesPathPolicy::normalizeSafeVaultPath),
        showsTreeSidebar = showsTreeSidebar,
    )

    /**
     * Returns a copy with all folder/note paths remapped for a rename or move (`fromPath` -> `toPath`),
     * leaving unrelated sibling prefixes (e.g. `"Interview2"` when renaming `"Interview"`) untouched.
     */
    fun remappingForRename(fromPath: String, toPath: String): NativeNotesVaultTreeState {
        val cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath) ?: return this
        val cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath) ?: return this
        if (cleanFrom == cleanTo) return this
        val remappedExpanded = NativeNotesTreePathHelper.remapFolderPathsOnRename(
            expandedFolderPaths,
            fromPath = cleanFrom,
            toPath = cleanTo,
        )
        val remappedLastNote = lastOpenedNotePath?.let {
            NativeNotesTreePathHelper.remapPathOnRename(it, fromPath = cleanFrom, toPath = cleanTo)
        }
        return NativeNotesVaultTreeState(
            expandedFolderPaths = sanitizeFolders(remappedExpanded),
            lastOpenedNotePath = remappedLastNote?.let(NativeNotesPathPolicy::normalizeSafeVaultPath),
            showsTreeSidebar = showsTreeSidebar,
        )
    }

    /**
     * Returns a copy with any expanded folder paths or [lastOpenedNotePath] equal to or nested
     * under [deletedPath] removed, without affecting sibling prefixes.
     */
    fun removingUnderDeletedPath(deletedPath: String): NativeNotesVaultTreeState {
        val cleanDeleted = NativeNotesPathPolicy.normalizeSafeVaultPath(deletedPath) ?: return this
        val prunedExpanded = NativeNotesTreePathHelper.removeFolderPathsUnder(
            expandedFolderPaths,
            deletedPath = cleanDeleted,
        )
        val prunedLastNote = lastOpenedNotePath?.takeUnless {
            NativeNotesTreePathHelper.isPathEqualOrDescendant(it, cleanDeleted)
        }
        return NativeNotesVaultTreeState(
            expandedFolderPaths = sanitizeFolders(prunedExpanded),
            lastOpenedNotePath = prunedLastNote?.let(NativeNotesPathPolicy::normalizeSafeVaultPath),
            showsTreeSidebar = showsTreeSidebar,
        )
    }

    companion object {
        val EMPTY = NativeNotesVaultTreeState()

        internal fun sanitizeFolders(raw: Iterable<String>): Set<String> {
            val unique = LinkedHashSet<String>()
            for (item in raw) {
                val clean = NativeNotesPathPolicy.normalizeSafeVaultPath(item) ?: continue
                unique.add(clean)
            }
            val sorted = unique.sorted()
            val bounded = if (sorted.size > NativeNotesTreePreferencesLimits.MAX_EXPANDED_FOLDERS_PER_VAULT) {
                sorted.take(NativeNotesTreePreferencesLimits.MAX_EXPANDED_FOLDERS_PER_VAULT)
            } else {
                sorted
            }
            return bounded.toSet()
        }
    }
}

/**
 * Pure-JVM path helpers shared by Android Notes browser UI and tests (ancestor expansion,
 * rename/delete remapping, and initial/last-note resolution).
 */
object NativeNotesTreePathHelper {
    /**
     * Returns ordered ancestor folder paths for a vault-relative note path
     * (e.g. `"a/b/note.md"` -> `["a", "a/b"]`; `"README.md"` -> `[]`).
     * Rejects traversal / `.obsidian/` / invalid paths.
     */
    fun ancestorFolders(notePath: String): List<String> {
        val clean = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) ?: return emptyList()
        val parts = clean.split('/')
        if (parts.size <= 1) return emptyList()
        val out = ArrayList<String>(parts.size - 1)
        var prefix = ""
        for (i in 0 until parts.lastIndex) {
            prefix = if (prefix.isEmpty()) parts[i] else "$prefix/${parts[i]}"
            out.add(prefix)
        }
        return out
    }

    fun isPathEqualOrDescendant(path: String, ancestorPath: String): Boolean =
        path == ancestorPath || path.startsWith("$ancestorPath/")

    fun remapPathOnRename(path: String, fromPath: String, toPath: String): String? {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        val cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath) ?: return cleanPath
        val cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath) ?: return cleanPath
        if (cleanFrom == cleanTo) return cleanPath
        if (cleanPath == cleanFrom) return cleanTo
        val prefix = "$cleanFrom/"
        if (cleanPath.startsWith(prefix)) {
            val suffix = cleanPath.substring(prefix.length)
            return NativeNotesPathPolicy.normalizeSafeVaultPath("$cleanTo/$suffix")
        }
        return cleanPath
    }

    fun remapFolderPathsOnRename(paths: Set<String>, fromPath: String, toPath: String): Set<String> {
        if (paths.isEmpty()) return emptySet()
        val cleanFrom = NativeNotesPathPolicy.normalizeSafeVaultPath(fromPath) ?: return paths
        val cleanTo = NativeNotesPathPolicy.normalizeSafeVaultPath(toPath) ?: return paths
        if (cleanFrom == cleanTo) return paths
        val next = LinkedHashSet<String>(paths.size)
        for (dir in paths) {
            val remapped = remapPathOnRename(dir, fromPath = cleanFrom, toPath = cleanTo) ?: continue
            next.add(remapped)
        }
        return next
    }

    fun removeFolderPathsUnder(paths: Set<String>, deletedPath: String): Set<String> {
        if (paths.isEmpty()) return emptySet()
        val cleanDeleted = NativeNotesPathPolicy.normalizeSafeVaultPath(deletedPath) ?: return paths
        val next = LinkedHashSet<String>(paths.size)
        for (dir in paths) {
            val cleanDir = NativeNotesPathPolicy.normalizeSafeVaultPath(dir) ?: continue
            if (isPathEqualOrDescendant(cleanDir, cleanDeleted)) continue
            next.add(cleanDir)
        }
        return next
    }
}

sealed class NativeNotesInitialNoteResolution {
    data class OpenExplicit(val path: String) : NativeNotesInitialNoteResolution()
    data class ReopenRemembered(val path: String) : NativeNotesInitialNoteResolution()
    data class None(val clearStaleLastNote: Boolean) : NativeNotesInitialNoteResolution()
}

object NativeNotesInitialNoteResolver {
    fun resolve(
        explicitInitialNotePath: String?,
        persistedLastOpenedNotePath: String?,
        entries: List<NativeVaultTreeEntry>,
        isOfflineMode: Boolean,
        isTreeTruncated: Boolean = false,
        hasTreeError: Boolean = false,
    ): NativeNotesInitialNoteResolution {
        val explicit = explicitInitialNotePath?.let(NativeNotesPathPolicy::normalizeSafeVaultPath)
        if (explicit != null) {
            return NativeNotesInitialNoteResolution.OpenExplicit(explicit)
        }

        val candidate = persistedLastOpenedNotePath?.let(NativeNotesPathPolicy::normalizeSafeVaultPath)
            ?: return NativeNotesInitialNoteResolution.None(clearStaleLastNote = false)

        val fileExistsInTree = entries.any { entry ->
            !entry.isDir && NativeNotesPathPolicy.normalizeSafeVaultPath(entry.path) == candidate
        }
        if (fileExistsInTree) {
            if (NativeNotesPathPolicy.prefersFullWebEditor(candidate)) {
                return NativeNotesInitialNoteResolution.None(clearStaleLastNote = false)
            }
            return NativeNotesInitialNoteResolution.ReopenRemembered(candidate)
        }

        val confirmedMissing = !isOfflineMode && !isTreeTruncated && !hasTreeError
        return NativeNotesInitialNoteResolution.None(clearStaleLastNote = confirmedMissing)
    }
}

/**
 * Storage backend interface for [NativeNotesTreePreferences].
 *
 * Production `:app` binds this to backup-excluded `pocketagent_fast_path_prefs`
 * `SharedPreferences` in `FastPathPreferences.kt`; unit tests use [InMemoryNativeNotesTreePreferenceStore].
 */
interface NativeNotesTreePreferenceStore {
    fun loadRawJson(): String?
    fun saveRawJson(rawJson: String?)
}

class InMemoryNativeNotesTreePreferenceStore(
    initialRawJson: String? = null,
) : NativeNotesTreePreferenceStore {
    private val lock = Any()
    private var raw: String? = initialRawJson

    override fun loadRawJson(): String? = synchronized(lock) { raw }

    override fun saveRawJson(rawJson: String?) = synchronized(lock) {
        raw = rawJson
    }
}

@Serializable
private data class PersistedVaultTreeRecordDto(
    val serverId: String,
    val hostId: String? = null,
    val vaultId: String,
    val expandedFolderPaths: List<String> = emptyList(),
    val lastOpenedNotePath: String? = null,
    val showsTreeSidebar: Boolean? = null,
)

@Serializable
private data class PersistedVaultTreeEnvelopeDto(
    val version: Int = 1,
    val entries: List<PersistedVaultTreeRecordDto> = emptyList(),
)

/**
 * Thread-safe per-vault Native Notes tree & last-note preference store (`PA-455`).
 *
 * Security & privacy invariants:
 * - Persists strictly in backup-excluded app-private `SharedPreferences` (via [store]).
 * - Scoped strictly by `(serverId, hostId, vaultId)` with bounded LRU eviction (`maxVaults = 64`).
 * - App Lock fail-closed invariant: [load] and all mutations return empty / no-op WITHOUT
 *   reading [store] whenever `isLocked == true` (`AppLockPolicy.allowsNativeNotesPresentation`).
 * - Lifecycle wipes ([wipeServer], [wipeAll]) ALWAYS execute immediately regardless of lock state
 *   on logout, server deletion, URL/origin change, or full sign-out.
 */
class NativeNotesTreePreferences(
    private val store: NativeNotesTreePreferenceStore = InMemoryNativeNotesTreePreferenceStore(),
    val maxVaults: Int = NativeNotesTreePreferencesLimits.DEFAULT_MAX_VAULTS,
) {
    private val lock = Any()
    private val effectiveMaxVaults: Int = maxOf(1, maxVaults)
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    fun load(
        serverId: String,
        hostId: String?,
        vaultId: String,
        isLocked: Boolean,
    ): NativeNotesVaultTreeState {
        if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = isLocked)) {
            return NativeNotesVaultTreeState.EMPTY
        }
        val scope = NativeNotesVaultScope.createOrNull(serverId, hostId, vaultId)
            ?: return NativeNotesVaultTreeState.EMPTY
        return synchronized(lock) {
            val envelope = readEnvelopeLocked()
            val rec = envelope.entries.firstOrNull { matches(it, scope) }
                ?: return@synchronized NativeNotesVaultTreeState.EMPTY
            NativeNotesVaultTreeState(
                expandedFolderPaths = rec.expandedFolderPaths.toSet(),
                lastOpenedNotePath = rec.lastOpenedNotePath,
                showsTreeSidebar = rec.showsTreeSidebar,
            ).sanitized()
        }
    }

    fun save(
        state: NativeNotesVaultTreeState,
        serverId: String,
        hostId: String?,
        vaultId: String,
        isLocked: Boolean,
    ) {
        if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = isLocked)) return
        val scope = NativeNotesVaultScope.createOrNull(serverId, hostId, vaultId) ?: return
        synchronized(lock) {
            mutateVaultLocked(scope) { state.sanitized() }
        }
    }

    fun setExpandedFolderPaths(
        paths: Set<String>,
        serverId: String,
        hostId: String?,
        vaultId: String,
        isLocked: Boolean,
    ) {
        if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = isLocked)) return
        val scope = NativeNotesVaultScope.createOrNull(serverId, hostId, vaultId) ?: return
        synchronized(lock) {
            mutateVaultLocked(scope) { current ->
                current.copy(expandedFolderPaths = paths).sanitized()
            }
        }
    }

    fun setFolderExpanded(
        folderPath: String,
        expanded: Boolean,
        serverId: String,
        hostId: String?,
        vaultId: String,
        isLocked: Boolean,
    ): Set<String> {
        if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = isLocked)) return emptySet()
        val scope = NativeNotesVaultScope.createOrNull(serverId, hostId, vaultId) ?: return emptySet()
        val cleanFolder = NativeNotesPathPolicy.normalizeSafeVaultPath(folderPath) ?: return emptySet()
        return synchronized(lock) {
            var updated: Set<String> = emptySet()
            mutateVaultLocked(scope) { current ->
                val nextFolders = if (expanded) {
                    current.expandedFolderPaths + cleanFolder
                } else {
                    current.expandedFolderPaths - cleanFolder
                }
                val next = current.copy(expandedFolderPaths = nextFolders).sanitized()
                updated = next.expandedFolderPaths
                next
            }
            updated
        }
    }

    fun setLastOpenedNotePath(
        notePath: String?,
        serverId: String,
        hostId: String?,
        vaultId: String,
        isLocked: Boolean,
    ) {
        if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = isLocked)) return
        val scope = NativeNotesVaultScope.createOrNull(serverId, hostId, vaultId) ?: return
        val cleanPath = if (notePath != null) {
            NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) ?: return
        } else {
            null
        }
        synchronized(lock) {
            mutateVaultLocked(scope) { current ->
                current.copy(lastOpenedNotePath = cleanPath).sanitized()
            }
        }
    }

    fun clearLastOpenedNotePath(
        serverId: String,
        hostId: String?,
        vaultId: String,
        isLocked: Boolean,
    ) = setLastOpenedNotePath(
        notePath = null,
        serverId = serverId,
        hostId = hostId,
        vaultId = vaultId,
        isLocked = isLocked,
    )

    fun setShowsTreeSidebar(
        shows: Boolean,
        serverId: String,
        hostId: String?,
        vaultId: String,
        isLocked: Boolean,
    ) {
        if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = isLocked)) return
        val scope = NativeNotesVaultScope.createOrNull(serverId, hostId, vaultId) ?: return
        synchronized(lock) {
            mutateVaultLocked(scope) { current ->
                current.copy(showsTreeSidebar = shows).sanitized()
            }
        }
    }

    /** Remaps persisted `expandedFolderPaths` and `lastOpenedNotePath` on folder/note rename/move. */
    fun remapPathsForRename(
        fromPath: String,
        toPath: String,
        serverId: String,
        hostId: String?,
        vaultId: String,
        isLocked: Boolean,
    ): NativeNotesVaultTreeState {
        if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = isLocked)) {
            return NativeNotesVaultTreeState.EMPTY
        }
        val scope = NativeNotesVaultScope.createOrNull(serverId, hostId, vaultId)
            ?: return NativeNotesVaultTreeState.EMPTY
        return synchronized(lock) {
            val envelope = readEnvelopeLocked()
            val existing = envelope.entries.firstOrNull { matches(it, scope) }
                ?: return@synchronized NativeNotesVaultTreeState.EMPTY
            val current = NativeNotesVaultTreeState(
                expandedFolderPaths = existing.expandedFolderPaths.toSet(),
                lastOpenedNotePath = existing.lastOpenedNotePath,
                showsTreeSidebar = existing.showsTreeSidebar,
            ).sanitized()
            val remapped = current.remappingForRename(fromPath = fromPath, toPath = toPath)
            if (remapped != current) {
                mutateVaultLocked(scope) { remapped }
            }
            remapped
        }
    }

    /** Removes persisted `expandedFolderPaths` and clears `lastOpenedNotePath` under [deletedPath]. */
    fun removePathsUnderDeleted(
        deletedPath: String,
        serverId: String,
        hostId: String?,
        vaultId: String,
        isLocked: Boolean,
    ): NativeNotesVaultTreeState {
        if (!AppLockPolicy.allowsNativeNotesPresentation(isLocked = isLocked)) {
            return NativeNotesVaultTreeState.EMPTY
        }
        val scope = NativeNotesVaultScope.createOrNull(serverId, hostId, vaultId)
            ?: return NativeNotesVaultTreeState.EMPTY
        return synchronized(lock) {
            val envelope = readEnvelopeLocked()
            val existing = envelope.entries.firstOrNull { matches(it, scope) }
                ?: return@synchronized NativeNotesVaultTreeState.EMPTY
            val current = NativeNotesVaultTreeState(
                expandedFolderPaths = existing.expandedFolderPaths.toSet(),
                lastOpenedNotePath = existing.lastOpenedNotePath,
                showsTreeSidebar = existing.showsTreeSidebar,
            ).sanitized()
            val pruned = current.removingUnderDeletedPath(deletedPath)
            if (pruned != current) {
                mutateVaultLocked(scope) { pruned }
            }
            pruned
        }
    }

    /** Immediately wipes all persisted vault tree & last-note prefs for [serverId] (even while locked). */
    fun wipeServer(serverId: String) {
        val normServer = NativeNotesVaultScope.normalizeServerId(serverId) ?: return
        synchronized(lock) {
            val envelope = readEnvelopeLocked()
            val kept = envelope.entries.filterNot { it.serverId == normServer }
            if (kept.size != envelope.entries.size) {
                writeEnvelopeLocked(PersistedVaultTreeEnvelopeDto(version = 1, entries = kept))
            }
        }
    }

    /** Immediately wipes all persisted vault tree & last-note prefs across all servers (even while locked). */
    fun wipeAll() = synchronized(lock) {
        store.saveRawJson(null)
    }

    val persistedVaultCount: Int
        get() = synchronized(lock) { readEnvelopeLocked().entries.size }

    private fun matches(rec: PersistedVaultTreeRecordDto, scope: NativeNotesVaultScope): Boolean =
        rec.serverId == scope.serverId && rec.hostId == scope.hostId && rec.vaultId == scope.vaultId

    private fun mutateVaultLocked(
        scope: NativeNotesVaultScope,
        transform: (NativeNotesVaultTreeState) -> NativeNotesVaultTreeState,
    ) {
        val envelope = readEnvelopeLocked()
        val mutable = envelope.entries.toMutableList()
        val existingIdx = mutable.indexOfFirst { matches(it, scope) }
        val existingState = if (existingIdx >= 0) {
            val rec = mutable.removeAt(existingIdx)
            NativeNotesVaultTreeState(
                expandedFolderPaths = rec.expandedFolderPaths.toSet(),
                lastOpenedNotePath = rec.lastOpenedNotePath,
                showsTreeSidebar = rec.showsTreeSidebar,
            ).sanitized()
        } else {
            NativeNotesVaultTreeState.EMPTY
        }

        val nextState = transform(existingState).sanitized()
        if (!nextState.isAllDefault) {
            mutable.add(
                PersistedVaultTreeRecordDto(
                    serverId = scope.serverId,
                    hostId = scope.hostId,
                    vaultId = scope.vaultId,
                    expandedFolderPaths = nextState.expandedFolderPaths.sorted(),
                    lastOpenedNotePath = nextState.lastOpenedNotePath,
                    showsTreeSidebar = nextState.showsTreeSidebar,
                ),
            )
        }
        val trimmed = if (mutable.size > effectiveMaxVaults) {
            mutable.takeLast(effectiveMaxVaults)
        } else {
            mutable
        }
        writeEnvelopeLocked(PersistedVaultTreeEnvelopeDto(version = 1, entries = trimmed))
    }

    private fun readEnvelopeLocked(): PersistedVaultTreeEnvelopeDto {
        val raw = store.loadRawJson()?.takeIf { it.isNotBlank() }
            ?: return PersistedVaultTreeEnvelopeDto()
        val decoded = try {
            json.decodeFromString<PersistedVaultTreeEnvelopeDto>(raw)
        } catch (_: Exception) {
            return PersistedVaultTreeEnvelopeDto()
        }
        if (decoded.version != 1) return PersistedVaultTreeEnvelopeDto()

        val seen = LinkedHashMap<NativeNotesVaultScope, PersistedVaultTreeRecordDto>()
        for (rec in decoded.entries) {
            val scope = NativeNotesVaultScope.createOrNull(rec.serverId, rec.hostId, rec.vaultId)
                ?: continue
            val sanitized = NativeNotesVaultTreeState(
                expandedFolderPaths = rec.expandedFolderPaths.toSet(),
                lastOpenedNotePath = rec.lastOpenedNotePath,
                showsTreeSidebar = rec.showsTreeSidebar,
            ).sanitized()
            if (sanitized.isAllDefault) continue
            // Re-insert so later duplicate wins and stays MRU.
            seen.remove(scope)
            seen[scope] = PersistedVaultTreeRecordDto(
                serverId = scope.serverId,
                hostId = scope.hostId,
                vaultId = scope.vaultId,
                expandedFolderPaths = sanitized.expandedFolderPaths.sorted(),
                lastOpenedNotePath = sanitized.lastOpenedNotePath,
                showsTreeSidebar = sanitized.showsTreeSidebar,
            )
        }
        val list = seen.values.toList()
        val bounded = if (list.size > effectiveMaxVaults) list.takeLast(effectiveMaxVaults) else list
        return PersistedVaultTreeEnvelopeDto(version = 1, entries = bounded)
    }

    private fun writeEnvelopeLocked(envelope: PersistedVaultTreeEnvelopeDto) {
        if (envelope.entries.isEmpty()) {
            store.saveRawJson(null)
            return
        }
        store.saveRawJson(json.encodeToString(envelope))
    }
}
