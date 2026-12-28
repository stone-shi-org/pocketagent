package com.shifamily.pocketagent.palette

import com.shifamily.pocketagent.core.CommandPaletteBuiltInAction
import com.shifamily.pocketagent.core.CommandPaletteFuzzyMatcher
import com.shifamily.pocketagent.core.CommandPaletteIndexState
import com.shifamily.pocketagent.core.CommandPaletteItem
import com.shifamily.pocketagent.core.CommandPaletteItemKind
import com.shifamily.pocketagent.core.CommandPaletteLimits
import com.shifamily.pocketagent.core.CommandPaletteResyncReason
import com.shifamily.pocketagent.core.CommandPaletteSyncRequest
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Process-scoped, strictly in-memory store for the native Compose `Ctrl+K` Command Palette (`PA-379`).
 *
 * Privacy & lifecycle invariants:
 * - Zero disk persistence (never touches files, SharedPreferences, AppSearch, or backups).
 * - Holds ONLY non-sensitive titles, closed kinds (`server|host|session|note|agent|action`),
 *   optional short subtitles, and opaque `#/...` hash routes.
 * - Buffers `syncCommandPaletteIndex` strictly in memory while App Lock is active and always
 *   returns `emptyList()` from [search] while locked.
 * - Immediately wipes active items and deferred buffers on logout, server switch, or deletion.
 */
class CommandPaletteStore(
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val indexState = CommandPaletteIndexState(initialLocked = initialLocked)

    private val _revision = MutableStateFlow(0)
    val revision: StateFlow<Int> = _revision.asStateFlow()

    private val _resyncEvents = MutableSharedFlow<CommandPaletteResyncReason>(extraBufferCapacity = 8)
    val resyncEvents: SharedFlow<CommandPaletteResyncReason> = _resyncEvents.asSharedFlow()

    fun syncWebItems(
        request: CommandPaletteSyncRequest,
        profile: ServerProfile?,
        isLockedOverride: Boolean? = null,
    ) {
        if (profile == null) return
        val serverId = profile.id.lowercase()
        val updated = synchronized(lock) {
            if (isLockedOverride == true || indexState.isLocked) {
                indexState.deferSync(request, serverId)
                false
            } else {
                indexState.receiveSync(request, serverId)
            }
        }
        if (updated) bumpRevision()
    }

    fun deferWebItems(request: CommandPaletteSyncRequest, profile: ServerProfile?) {
        if (profile == null) return
        synchronized(lock) {
            indexState.deferSync(request, profile.id.lowercase())
        }
    }

    fun setLocked(locked: Boolean) {
        val shouldResync = synchronized(lock) {
            indexState.setLocked(locked)
        }
        bumpRevision()
        if (!locked && shouldResync) {
            _resyncEvents.tryEmit(CommandPaletteResyncReason.UNLOCKED)
        }
    }

    fun handleLogin(profile: ServerProfile?) {
        if (profile == null) return
        synchronized(lock) {
            indexState.handleLogin(profile.id.lowercase())
        }
        bumpRevision()
    }

    fun handleLogout(profile: ServerProfile?) {
        if (profile == null) return
        synchronized(lock) {
            indexState.handleLogout(profile.id.lowercase())
        }
        bumpRevision()
    }

    fun handleServerSwitched(fromProfileId: String?) {
        if (fromProfileId.isNullOrBlank()) return
        synchronized(lock) {
            indexState.handleServerSwitched(fromProfileId.lowercase())
        }
        bumpRevision()
    }

    fun handleServerDeleted(profile: ServerProfile) {
        synchronized(lock) {
            indexState.handleServerDeleted(profile.id.lowercase())
        }
        bumpRevision()
    }

    fun clearAll() {
        synchronized(lock) {
            indexState.clearAll()
        }
        bumpRevision()
    }

    /** Requests a fresh web index sync when the palette opens with an empty web index. */
    fun requestResyncIfEmpty(profile: ServerProfile?, isLocked: Boolean) {
        if (isLocked || profile == null) return
        val isEmpty = synchronized(lock) {
            !indexState.isLocked && indexState.visibleItems(profile.id.lowercase()).isEmpty()
        }
        if (isEmpty) {
            _resyncEvents.tryEmit(CommandPaletteResyncReason.OPENED)
        }
    }

    /**
     * Returns ranked search results combining built-in quick actions, saved servers, and the
     * active server's strictly in-memory web-synced items. Always returns `emptyList()` while locked.
     */
    fun search(
        query: String,
        activeProfile: ServerProfile?,
        allProfiles: List<ServerProfile>,
        isMultiWindowSupported: Boolean,
        hasOfflineNotes: Boolean,
        isLocked: Boolean,
        limit: Int = CommandPaletteLimits.MAX_DISPLAYED_RESULTS,
    ): List<CommandPaletteItem> {
        if (isLocked || activeProfile == null) return emptyList()

        val webItems = synchronized(lock) {
            if (indexState.isLocked) return emptyList()
            indexState.visibleItems(activeProfile.id.lowercase())
        }

        val combined = ArrayList<CommandPaletteItem>(webItems.size + allProfiles.size + 8)
        val seenIds = HashSet<String>()

        // 1. Built-in native quick actions
        for (item in builtInActionItems(isMultiWindowSupported, hasOfflineNotes)) {
            if (seenIds.add(item.id)) {
                combined.add(item)
            }
        }

        // 2. Saved servers
        for (profile in allProfiles) {
            val itemId = "server:${profile.id.lowercase()}"
            if (!seenIds.add(itemId)) continue
            val isActive = profile.id == activeProfile.id
            val subtitle = when {
                isActive && profile.kind == ServerKind.HUB -> "Active Hub"
                isActive -> "Active Server"
                profile.kind == ServerKind.HUB -> "Switch to Hub"
                else -> "Switch to Server"
            }
            combined.add(
                CommandPaletteItem(
                    id = itemId,
                    kind = CommandPaletteItemKind.SERVER,
                    title = profile.name,
                    subtitle = subtitle,
                    route = "#/",
                    serverProfileId = profile.id,
                ),
            )
        }

        // 3. Active server's strictly in-memory web-synced hosts, sessions, notes, agents, and actions
        for (item in webItems) {
            if (seenIds.add(item.id)) {
                combined.add(item)
            }
        }

        return CommandPaletteFuzzyMatcher.rank(
            items = combined,
            rawQuery = query,
            limit = limit,
        ).map { it.item }
    }

    private fun bumpRevision() {
        _revision.value = _revision.value + 1
    }

    companion object {
        fun builtInActionItems(
            isMultiWindowSupported: Boolean,
            hasOfflineNotes: Boolean,
        ): List<CommandPaletteItem> {
            val actions = ArrayList<CommandPaletteBuiltInAction>(6).apply {
                add(CommandPaletteBuiltInAction.GLOBAL_SEARCH)
                add(CommandPaletteBuiltInAction.QUICK_CAPTURE)
                add(CommandPaletteBuiltInAction.OPEN_APPROVALS)
                add(CommandPaletteBuiltInAction.SWITCH_SERVER)
                if (isMultiWindowSupported) add(CommandPaletteBuiltInAction.NEW_WINDOW)
                if (hasOfflineNotes) add(CommandPaletteBuiltInAction.OPEN_OFFLINE_READER)
            }
            return actions.map { action ->
                val route = if (action == CommandPaletteBuiltInAction.OPEN_APPROVALS) "#/agents" else "#/"
                CommandPaletteItem(
                    id = action.itemId,
                    kind = CommandPaletteItemKind.ACTION,
                    title = action.title,
                    subtitle = action.subtitle,
                    route = route,
                    builtInAction = action,
                )
            }
        }
    }
}
