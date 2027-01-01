package com.shifamily.pocketagent.core

import java.util.UUID
import kotlin.math.max
import kotlin.math.min

// ---- Per-Window Session Tabs Model & Bounded LRU Pool State (PA-453, mirrors MacSessionTabModel.swift) ----

object SessionTabLimits {
    /** Active tab plus up to 3 most-recently-used background tabs stay live-connected. */
    const val DEFAULT_MAX_CONNECTED_TABS: Int = 4
    const val MIN_CONNECTED_TABS: Int = 1
}

/**
 * Strictly in-memory scroll & view state retained per open tab across tab switches
 * (including across LRU eviction and reconnection). Never persisted to disk.
 */
data class TabScrollState(
    val firstVisibleItemIndex: Int = 0,
    val firstVisibleItemScrollOffset: Int = 0,
    val scrollOffsetY: Double? = null,
    val isPinnedToBottom: Boolean = true,
    val activeNotePath: String? = null,
    val showsNotesSidebar: Boolean? = null,
) {
    val safeFirstVisibleItemIndex: Int get() = max(0, firstVisibleItemIndex)
    val safeFirstVisibleItemScrollOffset: Int get() = max(0, firstVisibleItemScrollOffset)
    val safeScrollOffsetY: Double? get() = scrollOffsetY?.takeIf { it.isFinite() && it >= 0.0 }
    val normalizedActiveNotePath: String? get() = activeNotePath?.trim()?.takeIf { it.isNotEmpty() }

    companion object {
        val DEFAULT = TabScrollState()
    }
}

/** Coarse tab category matching sidebar sections and Material icons. */
enum class SessionTabKind(val wireValue: String, val accessibilityKindLabel: String) {
    PLANNER_CHAT("plannerChat", "Pocket Agent chat"),
    CODING_SESSION("codingSession", "Coding session"),
    CONVERSATION("conversation", "Conversation"),
    TERMINAL_SESSION("terminalSession", "Terminal"),
    NOTES_VAULT("notesVault", "Notes"),
    DOC_WORKSPACE("docWorkspace", "Document workspace");

    companion object {
        fun from(target: FastPathTargetSelection): SessionTabKind = when (target) {
            is FastPathTargetSelection.PlannerChat -> PLANNER_CHAT
            is FastPathTargetSelection.CodingSession -> CODING_SESSION
            is FastPathTargetSelection.Conversation -> CONVERSATION
            is FastPathTargetSelection.TerminalSession -> TERMINAL_SESSION
            is FastPathTargetSelection.NotesVault -> NOTES_VAULT
            is FastPathTargetSelection.DocWorkspace -> DOC_WORKSPACE
        }
    }
}

/** One open session tab inside a wide tablet window's main area. */
data class SessionTab(
    val target: FastPathTargetSelection,
    /** Single reusable preview tab opened by sidebar single-tap (rendered in italics). */
    val isPreview: Boolean,
    val titleOverride: String? = null,
    val lastActivatedTick: Long = 0L,
    val scrollState: TabScrollState = defaultScrollStateFor(target),
) {
    val id: String get() = target.id
    val kind: SessionTabKind get() = SessionTabKind.from(target)
    val hostId: String? get() = target.hostId

    val normalizedTitleOverride: String?
        get() = titleOverride?.trim()?.takeIf { it.isNotEmpty() }

    val displayTitle: String
        get() = normalizedTitleOverride ?: target.displayTitle

    /** Exact hash route for Open Full Web or Open in Adjacent Window, preserving active note path. */
    val effectiveFullWebHashRoute: String
        get() {
            if (target is FastPathTargetSelection.NotesVault) {
                val notePath = scrollState.normalizedActiveNotePath ?: target.initialNotePath
                if (!notePath.isNullOrBlank()) {
                    return FastPathRouteBuilder.notesDocumentHash(
                        vaultId = target.vaultId,
                        notePath = notePath,
                        hostId = target.hostId,
                    )
                }
                return FastPathRouteBuilder.notesVaultHash(
                    vaultId = target.vaultId,
                    hostId = target.hostId,
                )
            }
            return target.fullWebHashRoute
        }

    companion object {
        fun defaultScrollStateFor(target: FastPathTargetSelection): TabScrollState =
            if (target is FastPathTargetSelection.NotesVault) {
                TabScrollState(
                    isPinnedToBottom = false,
                    activeNotePath = target.initialNotePath?.trim()?.takeIf { it.isNotEmpty() },
                )
            } else {
                TabScrollState.DEFAULT
            }
    }
}

/** Side-effect plan emitted by every [SessionTabState] mutation for the live store pool. */
data class SessionTabMutationResult(
    val activeTabId: String?,
    val connectedTabIds: List<String>,
    val evictedTabIds: List<String> = emptyList(),
    val closedTabIds: List<String> = emptyList(),
) {
    companion object {
        val EMPTY = SessionTabMutationResult(
            activeTabId = null,
            connectedTabIds = emptyList(),
        )
    }
}

/**
 * Pure-JVM state machine governing one window's session tabs, preview-tab replacement,
 * drag reordering, bounded LRU live-connection eviction, and fail-closed security wipes.
 */
data class SessionTabState(
    val tabs: List<SessionTab> = emptyList(),
    val activeTabId: String? = null,
    /** Least-recently-used (index 0) to most-recently-used (last). Always includes [activeTabId]. */
    val connectedTabIds: List<String> = emptyList(),
    val maxConnectedTabs: Int = SessionTabLimits.DEFAULT_MAX_CONNECTED_TABS,
    val isLocked: Boolean = false,
    private val activationClock: Long = 0L,
) {
    val effectiveMaxConnectedTabs: Int
        get() = max(SessionTabLimits.MIN_CONNECTED_TABS, maxConnectedTabs)

    /** Quiet single-view rule: tab strip is hidden whenever < 2 tabs are open or while locked. */
    val shouldShowTabBar: Boolean
        get() = !isLocked && tabs.size >= 2

    val activeTab: SessionTab?
        get() {
            if (isLocked || activeTabId == null) return null
            return tabs.firstOrNull { it.id == activeTabId }
        }

    val activeTarget: FastPathTargetSelection?
        get() = activeTab?.target

    /** True strictly when open tabs span more than one Hub host (so host labels only disambiguate). */
    val spansMultipleHosts: Boolean
        get() {
            if (tabs.size < 2) return false
            val hosts = HashSet<String>(tabs.size)
            for (tab in tabs) {
                hosts.add(tab.hostId ?: "local")
            }
            return hosts.size > 1
        }

    fun isConnected(id: String): Boolean = id in connectedTabIds

    fun tab(id: String): SessionTab? = tabs.firstOrNull { it.id == id }

    fun indexOf(id: String): Int = tabs.indexOfFirst { it.id == id }

    fun closeableOtherTabIds(keepingId: String): List<String> {
        if (isLocked || tabs.none { it.id == keepingId }) return emptyList()
        return tabs.mapNotNull { if (it.id == keepingId) null else it.id }
    }

    /**
     * Single-tap in sidebar:
     * - Deduplicates & focuses if `target.id` is already open (preserving preview/pinned state).
     * - Otherwise reuses the single existing preview tab slot in place, UNLESS that preview tab
     *   is in [protectedPreviewIds] or [evictionProtectedIds] (dirty note / draft / running turn /
     *   in-flight resume), in which case the protected preview tab is promoted to permanent and
     *   the new preview tab is appended.
     */
    fun openPreview(
        target: FastPathTargetSelection,
        protectedPreviewIds: Set<String> = emptySet(),
        evictionProtectedIds: Set<String> = emptySet(),
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked) return this to SessionTabMutationResult.EMPTY

        val existingIdx = tabs.indexOfFirst { it.id == target.id }
        if (existingIdx >= 0) {
            val updatedTabs = tabs.toMutableList()
            updatedTabs[existingIdx] = mergeTargetUpdate(updatedTabs[existingIdx], target)
            return activateAndTouchLRU(
                tabs = updatedTabs,
                connected = connectedTabIds.toMutableList(),
                id = target.id,
                atIndex = existingIdx,
                evictionProtectedIds = evictionProtectedIds,
                closedIds = emptyList(),
            )
        }

        val updatedTabs = tabs.toMutableList()
        val updatedConnected = connectedTabIds.toMutableList()
        val closedIds = mutableListOf<String>()
        val protectedFromReplace = protectedPreviewIds + evictionProtectedIds
        val previewIdx = updatedTabs.indexOfFirst { it.isPreview }
        val insertedIdx: Int
        if (previewIdx >= 0) {
            val existingPreview = updatedTabs[previewIdx]
            if (existingPreview.id in protectedFromReplace) {
                updatedTabs[previewIdx] = existingPreview.copy(isPreview = false)
                updatedTabs.add(SessionTab(target = target, isPreview = true))
                insertedIdx = updatedTabs.lastIndex
            } else {
                closedIds.add(existingPreview.id)
                updatedConnected.removeAll { it == existingPreview.id }
                updatedTabs[previewIdx] = SessionTab(target = target, isPreview = true)
                insertedIdx = previewIdx
            }
        } else {
            updatedTabs.add(SessionTab(target = target, isPreview = true))
            insertedIdx = updatedTabs.lastIndex
        }

        return activateAndTouchLRU(
            tabs = updatedTabs,
            connected = updatedConnected,
            id = target.id,
            atIndex = insertedIdx,
            evictionProtectedIds = evictionProtectedIds,
            closedIds = closedIds,
        )
    }

    /**
     * Double-tap / explicit open (New Session, Mission Control, Global Search, Open in New Tab):
     * - Promotes an existing preview tab to permanent in place.
     * - Deduplicates & focuses an existing permanent tab.
     * - Otherwise appends a new permanent tab and focuses it.
     */
    fun openPermanent(
        target: FastPathTargetSelection,
        initialScrollState: TabScrollState? = null,
        evictionProtectedIds: Set<String> = emptySet(),
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked) return this to SessionTabMutationResult.EMPTY

        val existingIdx = tabs.indexOfFirst { it.id == target.id }
        if (existingIdx >= 0) {
            val updatedTabs = tabs.toMutableList()
            var merged = mergeTargetUpdate(updatedTabs[existingIdx], target).copy(isPreview = false)
            if (initialScrollState != null) {
                merged = merged.copy(scrollState = initialScrollState)
            }
            updatedTabs[existingIdx] = merged
            return activateAndTouchLRU(
                tabs = updatedTabs,
                connected = connectedTabIds.toMutableList(),
                id = target.id,
                atIndex = existingIdx,
                evictionProtectedIds = evictionProtectedIds,
                closedIds = emptyList(),
            )
        }

        val updatedTabs = tabs.toMutableList()
        updatedTabs.add(
            SessionTab(
                target = target,
                isPreview = false,
                scrollState = initialScrollState ?: SessionTab.defaultScrollStateFor(target),
            ),
        )
        return activateAndTouchLRU(
            tabs = updatedTabs,
            connected = connectedTabIds.toMutableList(),
            id = target.id,
            atIndex = updatedTabs.lastIndex,
            evictionProtectedIds = evictionProtectedIds,
            closedIds = emptyList(),
        )
    }

    /** Promotes an open preview tab to permanent in place. */
    fun pinPreviewTab(id: String): Pair<SessionTabState, Boolean> {
        if (isLocked) return this to false
        val idx = tabs.indexOfFirst { it.id == id }
        if (idx < 0 || !tabs[idx].isPreview) return this to false
        val updatedTabs = tabs.toMutableList()
        updatedTabs[idx] = updatedTabs[idx].copy(isPreview = false)
        return copy(tabs = updatedTabs) to true
    }

    /**
     * Navigates to Home (`activeTabId = null`) while keeping open tabs and live pooled
     * connections intact so Back on a protected tab never silently drops drafts, attachments,
     * queued prompts, active turns, or in-flight resume/launch state (`PA-454`).
     */
    fun clearActiveSelection(
        promoteActivePreviewToPermanent: Boolean = true,
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked || activeTabId == null) {
            return this to SessionTabMutationResult(activeTabId, connectedTabIds)
        }
        val updatedTabs = if (promoteActivePreviewToPermanent) {
            tabs.map { tab ->
                if (tab.id == activeTabId && tab.isPreview) tab.copy(isPreview = false) else tab
            }
        } else {
            tabs
        }
        val nextState = copy(
            tabs = updatedTabs,
            activeTabId = null,
        )
        return nextState to SessionTabMutationResult(
            activeTabId = null,
            connectedTabIds = nextState.connectedTabIds,
        )
    }

    /**
     * Replaces an existing tab in place with [newTarget] (when continuing an ended coding
     * session or saved conversation spawns a live session).
     */
    fun replaceTab(
        oldId: String,
        newTarget: FastPathTargetSelection,
        evictionProtectedIds: Set<String> = emptySet(),
        preserveActiveIfInactive: Boolean = false,
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked) return this to SessionTabMutationResult.EMPTY
        if (oldId == newTarget.id) {
            val existingIdx = tabs.indexOfFirst { it.id == oldId }
            if (preserveActiveIfInactive && existingIdx >= 0 && activeTabId != oldId) {
                val updatedTabs = tabs.toMutableList()
                updatedTabs[existingIdx] = mergeTargetUpdate(updatedTabs[existingIdx], newTarget)
                    .copy(isPreview = false)
                val updatedConnected = connectedTabIds.toMutableList()
                if (oldId !in updatedConnected) {
                    val activeIdx = activeTabId?.let { updatedConnected.indexOf(it) } ?: -1
                    if (activeIdx >= 0) updatedConnected.add(activeIdx, oldId) else updatedConnected.add(oldId)
                }
                val evicted = trimConnectedToCap(
                    connected = updatedConnected,
                    activeId = activeTabId,
                    evictionProtectedIds = evictionProtectedIds + oldId,
                )
                val nextState = copy(tabs = updatedTabs, connectedTabIds = updatedConnected)
                return nextState to SessionTabMutationResult(
                    activeTabId = nextState.activeTabId,
                    connectedTabIds = nextState.connectedTabIds,
                    evictedTabIds = evicted,
                )
            }
            return openPermanent(newTarget, evictionProtectedIds = evictionProtectedIds)
        }

        val oldIdx = tabs.indexOfFirst { it.id == oldId }
        if (oldIdx < 0) {
            if (preserveActiveIfInactive && activeTabId != null) {
                return this to SessionTabMutationResult(activeTabId, connectedTabIds)
            }
            return openPermanent(newTarget, evictionProtectedIds = evictionProtectedIds)
        }

        val wasOldActive = activeTabId == oldId
        val existingNewIdx = tabs.indexOfFirst { it.id == newTarget.id }
        val updatedTabs = tabs.toMutableList()
        val updatedConnected = connectedTabIds.toMutableList()

        if (existingNewIdx >= 0) {
            updatedTabs[existingNewIdx] = mergeTargetUpdate(updatedTabs[existingNewIdx], newTarget)
                .copy(isPreview = false)
            updatedTabs.removeAt(oldIdx)
            updatedConnected.removeAll { it == oldId }
            val adjustedIdx = updatedTabs.indexOfFirst { it.id == newTarget.id }.coerceAtLeast(0)
            if (preserveActiveIfInactive && !wasOldActive && activeTabId != null) {
                if (newTarget.id !in updatedConnected) {
                    val activeIdx = updatedConnected.indexOf(activeTabId)
                    if (activeIdx >= 0) updatedConnected.add(activeIdx, newTarget.id)
                    else updatedConnected.add(newTarget.id)
                }
                val evicted = trimConnectedToCap(
                    connected = updatedConnected,
                    activeId = activeTabId,
                    evictionProtectedIds = evictionProtectedIds + newTarget.id,
                )
                val nextState = copy(tabs = updatedTabs, connectedTabIds = updatedConnected)
                return nextState to SessionTabMutationResult(
                    activeTabId = nextState.activeTabId,
                    connectedTabIds = nextState.connectedTabIds,
                    evictedTabIds = evicted,
                    closedTabIds = listOf(oldId),
                )
            }
            return activateAndTouchLRU(
                tabs = updatedTabs,
                connected = updatedConnected,
                id = newTarget.id,
                atIndex = adjustedIdx,
                evictionProtectedIds = evictionProtectedIds,
                closedIds = listOf(oldId),
            )
        }

        val oldConnectedIdx = updatedConnected.indexOf(oldId)
        updatedConnected.removeAll { it == oldId }
        updatedTabs[oldIdx] = SessionTab(target = newTarget, isPreview = false)
        if (preserveActiveIfInactive && !wasOldActive && activeTabId != null) {
            when {
                oldConnectedIdx in 0..updatedConnected.size -> updatedConnected.add(oldConnectedIdx, newTarget.id)
                else -> {
                    val activeIdx = updatedConnected.indexOf(activeTabId)
                    if (activeIdx >= 0) updatedConnected.add(activeIdx, newTarget.id)
                    else updatedConnected.add(newTarget.id)
                }
            }
            val evicted = trimConnectedToCap(
                connected = updatedConnected,
                activeId = activeTabId,
                evictionProtectedIds = evictionProtectedIds + newTarget.id,
            )
            val nextState = copy(tabs = updatedTabs, connectedTabIds = updatedConnected)
            return nextState to SessionTabMutationResult(
                activeTabId = nextState.activeTabId,
                connectedTabIds = nextState.connectedTabIds,
                evictedTabIds = evicted,
                closedTabIds = listOf(oldId),
            )
        }

        return activateAndTouchLRU(
            tabs = updatedTabs,
            connected = updatedConnected,
            id = newTarget.id,
            atIndex = oldIdx,
            evictionProtectedIds = evictionProtectedIds,
            closedIds = listOf(oldId),
        )
    }

    /** Trims [connectedTabIds] back down to [effectiveMaxConnectedTabs] once protected tabs go idle. */
    fun evictExcessConnectedTabs(
        evictionProtectedIds: Set<String> = emptySet(),
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked) return this to SessionTabMutationResult.EMPTY
        val updatedConnected = connectedTabIds.toMutableList()
        val evicted = trimConnectedToCap(
            connected = updatedConnected,
            activeId = activeTabId,
            evictionProtectedIds = evictionProtectedIds,
        )
        val nextState = copy(connectedTabIds = updatedConnected)
        return nextState to SessionTabMutationResult(
            activeTabId = nextState.activeTabId,
            connectedTabIds = nextState.connectedTabIds,
            evictedTabIds = evicted,
        )
    }

    fun selectTab(
        id: String,
        evictionProtectedIds: Set<String> = emptySet(),
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked) return this to SessionTabMutationResult(activeTabId, connectedTabIds)
        val idx = tabs.indexOfFirst { it.id == id }
        if (idx < 0) return this to SessionTabMutationResult(activeTabId, connectedTabIds)
        return activateAndTouchLRU(
            tabs = tabs.toMutableList(),
            connected = connectedTabIds.toMutableList(),
            id = id,
            atIndex = idx,
            evictionProtectedIds = evictionProtectedIds,
            closedIds = emptyList(),
        )
    }

    fun selectNextTab(
        evictionProtectedIds: Set<String> = emptySet(),
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked || tabs.size < 2) return this to SessionTabMutationResult(activeTabId, connectedTabIds)
        val currentIdx = activeTabId?.let { id -> tabs.indexOfFirst { it.id == id } }?.takeIf { it >= 0 } ?: 0
        val nextIdx = (currentIdx + 1) % tabs.size
        return selectTab(tabs[nextIdx].id, evictionProtectedIds)
    }

    fun selectPreviousTab(
        evictionProtectedIds: Set<String> = emptySet(),
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked || tabs.size < 2) return this to SessionTabMutationResult(activeTabId, connectedTabIds)
        val currentIdx = activeTabId?.let { id -> tabs.indexOfFirst { it.id == id } }?.takeIf { it >= 0 } ?: 0
        val prevIdx = (currentIdx - 1 + tabs.size) % tabs.size
        return selectTab(tabs[prevIdx].id, evictionProtectedIds)
    }

    /**
     * Closes one tab without stopping its underlying server session.
     * When closing the active tab, focuses the neighbor that slides into its slot
     * (else the preceding tab, else `null`).
     */
    fun closeTab(
        id: String,
        evictionProtectedIds: Set<String> = emptySet(),
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked) return this to SessionTabMutationResult(activeTabId, connectedTabIds)
        val idx = tabs.indexOfFirst { it.id == id }
        if (idx < 0) return this to SessionTabMutationResult(activeTabId, connectedTabIds)

        val wasActive = activeTabId == id
        val updatedTabs = tabs.toMutableList()
        updatedTabs.removeAt(idx)
        val updatedConnected = connectedTabIds.toMutableList()
        updatedConnected.removeAll { it == id }

        if (wasActive) {
            if (updatedTabs.isEmpty()) {
                val nextState = copy(tabs = emptyList(), activeTabId = null, connectedTabIds = emptyList())
                return nextState to SessionTabMutationResult(
                    activeTabId = null,
                    connectedTabIds = emptyList(),
                    closedTabIds = listOf(id),
                )
            }
            val fallbackIdx = min(idx, updatedTabs.lastIndex)
            return activateAndTouchLRU(
                tabs = updatedTabs,
                connected = updatedConnected,
                id = updatedTabs[fallbackIdx].id,
                atIndex = fallbackIdx,
                evictionProtectedIds = evictionProtectedIds,
                closedIds = listOf(id),
            )
        }

        val nextState = copy(tabs = updatedTabs, connectedTabIds = updatedConnected)
        return nextState to SessionTabMutationResult(
            activeTabId = nextState.activeTabId,
            connectedTabIds = nextState.connectedTabIds,
            closedTabIds = listOf(id),
        )
    }

    /** Closes every tab except [keepingId] (and any [protectedIds]), focusing [keepingId]. */
    fun closeOtherTabs(
        keepingId: String,
        protectedIds: Set<String> = emptySet(),
        evictionProtectedIds: Set<String> = emptySet(),
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked || tabs.none { it.id == keepingId }) {
            return this to SessionTabMutationResult(activeTabId, connectedTabIds)
        }
        val closedIds = mutableListOf<String>()
        val keptTabs = mutableListOf<SessionTab>()
        for (tab in tabs) {
            if (tab.id == keepingId || tab.id in protectedIds) {
                keptTabs.add(tab)
            } else {
                closedIds.add(tab.id)
            }
        }
        val closedSet = closedIds.toSet()
        val updatedConnected = connectedTabIds.filterNot { it in closedSet }.toMutableList()
        val keepIdx = keptTabs.indexOfFirst { it.id == keepingId }
        return if (keepIdx >= 0) {
            activateAndTouchLRU(
                tabs = keptTabs,
                connected = updatedConnected,
                id = keepingId,
                atIndex = keepIdx,
                evictionProtectedIds = evictionProtectedIds,
                closedIds = closedIds,
            )
        } else {
            val nextState = copy(tabs = keptTabs, connectedTabIds = updatedConnected)
            nextState to SessionTabMutationResult(
                activeTabId = nextState.activeTabId,
                connectedTabIds = nextState.connectedTabIds,
                closedTabIds = closedIds,
            )
        }
    }

    /** Closes every open `.TERMINAL_SESSION` tab (e.g. when Native PTY Terminal is toggled OFF). */
    fun closeTerminalTabs(
        evictionProtectedIds: Set<String> = emptySet(),
    ): Pair<SessionTabState, SessionTabMutationResult> {
        if (isLocked) return this to SessionTabMutationResult.EMPTY
        val terminalIds = tabs.filter { it.kind == SessionTabKind.TERMINAL_SESSION }.map { it.id }
        if (terminalIds.isEmpty()) return this to SessionTabMutationResult(activeTabId, connectedTabIds)
        val terminalSet = terminalIds.toSet()
        val activeRemoved = activeTabId != null && activeTabId in terminalSet
        val prevActiveIdx = activeTabId?.let { id -> tabs.indexOfFirst { it.id == id } }?.takeIf { it >= 0 } ?: 0
        val updatedTabs = tabs.filterNot { it.id in terminalSet }.toMutableList()
        val updatedConnected = connectedTabIds.filterNot { it in terminalSet }.toMutableList()

        if (activeRemoved) {
            if (updatedTabs.isEmpty()) {
                val nextState = copy(tabs = emptyList(), activeTabId = null, connectedTabIds = emptyList())
                return nextState to SessionTabMutationResult(
                    activeTabId = null,
                    connectedTabIds = emptyList(),
                    closedTabIds = terminalIds,
                )
            }
            val fallbackIdx = min(prevActiveIdx, updatedTabs.lastIndex)
            return activateAndTouchLRU(
                tabs = updatedTabs,
                connected = updatedConnected,
                id = updatedTabs[fallbackIdx].id,
                atIndex = fallbackIdx,
                evictionProtectedIds = evictionProtectedIds,
                closedIds = terminalIds,
            )
        }
        val nextState = copy(tabs = updatedTabs, connectedTabIds = updatedConnected)
        return nextState to SessionTabMutationResult(
            activeTabId = nextState.activeTabId,
            connectedTabIds = nextState.connectedTabIds,
            closedTabIds = terminalIds,
        )
    }

    fun reorder(orderedIds: List<String>): SessionTabState {
        if (isLocked || tabs.size < 2) return this
        val byId = tabs.associateBy { it.id }
        val seen = HashSet<String>(tabs.size)
        val next = ArrayList<SessionTab>(tabs.size)
        for (id in orderedIds) {
            val tab = byId[id]
            if (tab != null && seen.add(id)) next.add(tab)
        }
        for (tab in tabs) {
            if (tab.id !in seen) next.add(tab)
        }
        return copy(tabs = next)
    }

    fun moveTab(id: String, toIndex: Int): Pair<SessionTabState, Boolean> {
        if (isLocked || tabs.size < 2) return this to false
        val fromIdx = tabs.indexOfFirst { it.id == id }
        if (fromIdx < 0) return this to false
        val clamped = toIndex.coerceIn(0, tabs.lastIndex)
        if (clamped == fromIdx) return this to false
        val updated = tabs.toMutableList()
        val moving = updated.removeAt(fromIdx)
        updated.add(clamped, moving)
        return copy(tabs = updated) to true
    }

    fun moveTab(movingId: String, toTargetId: String): Pair<SessionTabState, Boolean> {
        if (movingId == toTargetId) return this to false
        val destIdx = tabs.indexOfFirst { it.id == toTargetId }
        if (destIdx < 0) return this to false
        return moveTab(movingId, destIdx)
    }

    fun updateScrollState(scrollState: TabScrollState, forId: String): SessionTabState {
        if (isLocked) return this
        val idx = tabs.indexOfFirst { it.id == forId }
        if (idx < 0) return this
        val existing = tabs[idx].scrollState
        val merged = scrollState.copy(
            activeNotePath = scrollState.normalizedActiveNotePath ?: existing.normalizedActiveNotePath,
            showsNotesSidebar = scrollState.showsNotesSidebar ?: existing.showsNotesSidebar,
        )
        val updated = tabs.toMutableList()
        updated[idx] = updated[idx].copy(scrollState = merged)
        return copy(tabs = updated)
    }

    fun updateActiveNotePath(notePath: String?, forId: String): SessionTabState {
        if (isLocked) return this
        val idx = tabs.indexOfFirst { it.id == forId }
        if (idx < 0) return this
        val cleaned = notePath?.trim()?.takeIf { it.isNotEmpty() }
        val updated = tabs.toMutableList()
        updated[idx] = updated[idx].copy(scrollState = updated[idx].scrollState.copy(activeNotePath = cleaned))
        return copy(tabs = updated)
    }

    fun updateNotesSidebarVisible(showsSidebar: Boolean, forId: String): SessionTabState {
        if (isLocked) return this
        val idx = tabs.indexOfFirst { it.id == forId }
        if (idx < 0) return this
        val updated = tabs.toMutableList()
        updated[idx] = updated[idx].copy(
            scrollState = updated[idx].scrollState.copy(showsNotesSidebar = showsSidebar),
        )
        return copy(tabs = updated)
    }

    fun updateTitleOverride(title: String?, forId: String): SessionTabState {
        if (isLocked) return this
        val idx = tabs.indexOfFirst { it.id == forId }
        if (idx < 0) return this
        val cleaned = title?.trim()?.takeIf { it.isNotEmpty() }
        val updated = tabs.toMutableList()
        updated[idx] = updated[idx].copy(titleOverride = cleaned)
        return copy(tabs = updated)
    }

    /** Fail-closed App Lock transition: locking immediately hides and wipes every tab. */
    fun setLocked(locked: Boolean): Pair<SessionTabState, SessionTabMutationResult> {
        if (!locked) {
            return copy(isLocked = false) to SessionTabMutationResult(activeTabId, connectedTabIds)
        }
        val previouslyOpen = tabs.map { it.id }
        val wiped = SessionTabState(
            tabs = emptyList(),
            activeTabId = null,
            connectedTabIds = emptyList(),
            maxConnectedTabs = effectiveMaxConnectedTabs,
            isLocked = true,
            activationClock = activationClock,
        )
        return wiped to SessionTabMutationResult(
            activeTabId = null,
            connectedTabIds = emptyList(),
            closedTabIds = previouslyOpen,
        )
    }

    fun wipeAll(): Pair<SessionTabState, SessionTabMutationResult> {
        val previouslyOpen = tabs.map { it.id }
        val wiped = copy(
            tabs = emptyList(),
            activeTabId = null,
            connectedTabIds = emptyList(),
        )
        return wiped to SessionTabMutationResult(
            activeTabId = null,
            connectedTabIds = emptyList(),
            closedTabIds = previouslyOpen,
        )
    }

    private fun mergeTargetUpdate(existing: SessionTab, incoming: FastPathTargetSelection): SessionTab {
        var nextScroll = existing.scrollState
        if (incoming is FastPathTargetSelection.NotesVault && !incoming.initialNotePath.isNullOrBlank()) {
            nextScroll = nextScroll.copy(activeNotePath = incoming.initialNotePath.trim())
        }
        return existing.copy(target = incoming, scrollState = nextScroll)
    }

    private fun activateAndTouchLRU(
        tabs: MutableList<SessionTab>,
        connected: MutableList<String>,
        id: String,
        atIndex: Int,
        evictionProtectedIds: Set<String>,
        closedIds: List<String>,
    ): Pair<SessionTabState, SessionTabMutationResult> {
        val nextClock = activationClock + 1L
        tabs[atIndex] = tabs[atIndex].copy(lastActivatedTick = nextClock)
        connected.removeAll { it == id }
        connected.add(id)
        val evicted = trimConnectedToCap(
            connected = connected,
            activeId = id,
            evictionProtectedIds = evictionProtectedIds,
        )
        val nextState = SessionTabState(
            tabs = tabs,
            activeTabId = id,
            connectedTabIds = connected,
            maxConnectedTabs = effectiveMaxConnectedTabs,
            isLocked = isLocked,
            activationClock = nextClock,
        )
        return nextState to SessionTabMutationResult(
            activeTabId = id,
            connectedTabIds = connected.toList(),
            evictedTabIds = evicted,
            closedTabIds = closedIds,
        )
    }

    private fun trimConnectedToCap(
        connected: MutableList<String>,
        activeId: String?,
        evictionProtectedIds: Set<String>,
    ): List<String> {
        val evicted = mutableListOf<String>()
        val cap = effectiveMaxConnectedTabs
        while (connected.size > cap) {
            val lruIdx = connected.indexOfFirst { it != activeId && it !in evictionProtectedIds }
            if (lruIdx >= 0) {
                evicted.add(connected.removeAt(lruIdx))
            } else {
                // Every remaining connected tab is active or protected; allow temporary overage until idle.
                break
            }
        }
        return evicted
    }
}

// ---- Status Dot & Title Resolution (Reusing TabletSidebarTrailingDot, Including Evicted Tabs) ----

data class TabConnectedLiveStatus(
    val needsYou: Boolean = false,
    val isRunning: Boolean = false,
    val isUnread: Boolean = false,
)

object SessionTabStatusResolver {
    fun resolveDot(
        tab: SessionTab,
        sessions: List<FleetSessionItem>,
        shells: List<FleetSessionItem>,
        plannerChats: List<FleetPlannerChatItem>,
        projects: List<FleetProjectItem>,
        pendingApprovals: List<FleetPendingApprovalItem> = emptyList(),
        inboxApprovals: List<AttentionApprovalItem> = emptyList(),
        inboxBrowserHelps: List<AttentionBrowserHelpItem> = emptyList(),
        connectedLiveStatus: TabConnectedLiveStatus? = null,
        isLocked: Boolean = false,
    ): TabletSidebarTrailingDot {
        if (isLocked) return TabletSidebarTrailingDot.None

        return when (val t = tab.target) {
            is FastPathTargetSelection.CodingSession -> {
                val matched = sessions.firstOrNull { it.sessionId == t.sessionId && it.hostId == t.hostId }
                    ?: shells.firstOrNull { it.sessionId == t.sessionId && it.hostId == t.hostId }
                val fleetDot = matched?.let(TabletSidebarTrailingDot::forSession) ?: TabletSidebarTrailingDot.None
                val hasPending = pendingApprovals.any {
                    it.agentKind == NativeApprovalAgentKind.CODING && it.sessionId == t.sessionId && it.hostId == t.hostId
                } || inboxApprovals.any {
                    it.agentKind == NativeApprovalAgentKind.CODING && it.sessionId == t.sessionId && it.hostId == t.hostId
                }
                merge(fleetDot, hasPending, connectedLiveStatus)
            }

            is FastPathTargetSelection.TerminalSession -> {
                val matched = shells.firstOrNull { it.sessionId == t.sessionId && it.hostId == t.hostId }
                    ?: sessions.firstOrNull { it.sessionId == t.sessionId && it.hostId == t.hostId }
                val fleetDot = matched?.let(TabletSidebarTrailingDot::forSession) ?: TabletSidebarTrailingDot.None
                val hasPending = pendingApprovals.any {
                    it.agentKind == NativeApprovalAgentKind.CODING && it.sessionId == t.sessionId && it.hostId == t.hostId
                } || inboxApprovals.any {
                    it.agentKind == NativeApprovalAgentKind.CODING && it.sessionId == t.sessionId && it.hostId == t.hostId
                }
                merge(fleetDot, hasPending, connectedLiveStatus)
            }

            is FastPathTargetSelection.PlannerChat -> {
                val matched = plannerChats.firstOrNull { it.chatId == t.chatId && it.hostId == t.hostId }
                val hasPending = pendingApprovals.any {
                    it.agentKind == NativeApprovalAgentKind.POCKET && it.sessionId == t.chatId && it.hostId == t.hostId
                } || inboxApprovals.any {
                    it.agentKind == NativeApprovalAgentKind.POCKET && it.sessionId == t.chatId && it.hostId == t.hostId
                } || inboxBrowserHelps.any {
                    it.chatId == t.chatId && it.hostId == t.hostId
                }
                val fleetDot = matched?.let {
                    TabletSidebarTrailingDot.forPlannerChat(it, hasPendingApprovalOverride = hasPending)
                } ?: TabletSidebarTrailingDot.resolve(needsYou = hasPending, isRunning = false, isUnread = false)
                merge(fleetDot, hasPending, connectedLiveStatus)
            }

            is FastPathTargetSelection.Conversation -> {
                val liveSession = sessions.firstOrNull {
                    it.conversationId == t.conversationId && it.hostId == t.hostId
                }
                if (liveSession != null) {
                    return merge(TabletSidebarTrailingDot.forSession(liveSession), false, connectedLiveStatus)
                }
                val ref = findProjectChatRef(t.conversationId, t.hostId, projects)
                val fleetDot = ref?.let(TabletSidebarTrailingDot::forProjectChat) ?: TabletSidebarTrailingDot.None
                merge(fleetDot, false, connectedLiveStatus)
            }

            is FastPathTargetSelection.NotesVault,
            is FastPathTargetSelection.DocWorkspace,
            -> TabletSidebarTrailingDot.None
        }
    }

    fun resolveTitle(
        tab: SessionTab,
        sessions: List<FleetSessionItem>,
        shells: List<FleetSessionItem>,
        plannerChats: List<FleetPlannerChatItem>,
        vaults: List<FleetVaultItem>,
    ): String {
        tab.normalizedTitleOverride?.let { return it }
        when (val t = tab.target) {
            is FastPathTargetSelection.CodingSession -> {
                sessions.firstOrNull { it.sessionId == t.sessionId && it.hostId == t.hostId }
                    ?.let { return it.displayTitle }
            }
            is FastPathTargetSelection.TerminalSession -> {
                (shells.firstOrNull { it.sessionId == t.sessionId && it.hostId == t.hostId }
                    ?: sessions.firstOrNull { it.sessionId == t.sessionId && it.hostId == t.hostId })
                    ?.let { return it.displayTitle }
            }
            is FastPathTargetSelection.PlannerChat -> {
                plannerChats.firstOrNull { it.chatId == t.chatId && it.hostId == t.hostId }
                    ?.let { return it.displayTitle }
            }
            is FastPathTargetSelection.NotesVault -> {
                tab.scrollState.normalizedActiveNotePath?.let { return NativeNotesPathPolicy.displayTitle(it) }
                vaults.firstOrNull { it.vaultId == t.vaultId && it.hostId == t.hostId }
                    ?.let { return it.name }
            }
            is FastPathTargetSelection.Conversation,
            is FastPathTargetSelection.DocWorkspace,
            -> Unit
        }
        return tab.displayTitle
    }

    fun accessibilityLabel(
        title: String,
        kind: SessionTabKind,
        dot: TabletSidebarTrailingDot,
        isPreview: Boolean,
        hasUnsavedNote: Boolean,
        hostLabel: String? = null,
    ): String {
        val parts = mutableListOf(title, kind.accessibilityKindLabel)
        hostLabel?.trim()?.takeIf { it.isNotEmpty() }?.let(parts::add)
        dot.accessibilityLabel?.let(parts::add)
        if (hasUnsavedNote) parts.add("Unsaved edits")
        if (isPreview) parts.add("Preview tab")
        return parts.joinToString(", ")
    }

    private fun merge(
        fleetDot: TabletSidebarTrailingDot,
        needsYouOverride: Boolean,
        live: TabConnectedLiveStatus?,
    ): TabletSidebarTrailingDot {
        val fleetNeedsYou = fleetDot is TabletSidebarTrailingDot.NeedsYou
        var fleetRunning = false
        var fleetUnread = false
        if (fleetDot is TabletSidebarTrailingDot.Active) {
            when (fleetDot.reason) {
                TabletSidebarActiveDotReason.RUNNING -> fleetRunning = true
                TabletSidebarActiveDotReason.UNREAD -> fleetUnread = true
                TabletSidebarActiveDotReason.RUNNING_AND_UNREAD -> {
                    fleetRunning = true
                    fleetUnread = true
                }
            }
        }
        return TabletSidebarTrailingDot.resolve(
            needsYou = fleetNeedsYou || needsYouOverride || (live?.needsYou == true),
            isRunning = fleetRunning || (live?.isRunning == true),
            isUnread = fleetUnread || (live?.isUnread == true),
        )
    }

    private fun findProjectChatRef(
        conversationId: String,
        hostId: String?,
        projects: List<FleetProjectItem>,
    ): FleetProjectChatRef? {
        for (project in projects) {
            project.chats.firstOrNull { it.conversationId == conversationId && it.hostId == hostId }
                ?.let { return it }
            findProjectChatRef(conversationId, hostId, project.worktrees)?.let { return it }
        }
        return null
    }
}

// ---- Unsaved Note Close Guard Planner ----

data class TabUnsavedNoteSnapshot(
    val vaultId: String,
    val hostId: String?,
    val summary: String,
    val canSave: Boolean,
    val hasConflict: Boolean,
)

sealed class TabCloseActionPlan {
    data class CloseImmediately(val tabIds: List<String>) : TabCloseActionPlan()
    data class CloseCleanThenPrompt(
        val cleanTabIds: List<String>,
        val dirtyTabId: String,
        val remainingAfterDirty: List<String>,
        val unsavedNote: TabUnsavedNoteSnapshot,
    ) : TabCloseActionPlan()
}

data class PendingTabClosePrompt(
    val id: String = UUID.randomUUID().toString(),
    val dirtyTabId: String,
    val unsavedNote: TabUnsavedNoteSnapshot,
    val mode: Mode,
) {
    sealed class Mode {
        data class CloseTabs(
            val remainingAfterDirty: List<String>,
            val keepFocusId: String?,
        ) : Mode()

        data object MoveToNewWindow : Mode()
    }
}

object SessionTabClosePlanner {
    fun tabMatchesUnsavedNote(
        tab: SessionTab,
        unsavedNote: TabUnsavedNoteSnapshot?,
    ): Boolean {
        if (unsavedNote == null) return false
        val vault = tab.target as? FastPathTargetSelection.NotesVault ?: return false
        return vault.vaultId == unsavedNote.vaultId && vault.hostId == unsavedNote.hostId
    }

    fun planClose(
        candidateTabIds: List<String>,
        state: SessionTabState,
        unsavedNote: TabUnsavedNoteSnapshot?,
    ): TabCloseActionPlan {
        if (state.isLocked || candidateTabIds.isEmpty()) {
            return TabCloseActionPlan.CloseImmediately(emptyList())
        }
        if (unsavedNote == null) {
            return TabCloseActionPlan.CloseImmediately(candidateTabIds.filter { state.tab(it) != null })
        }
        val cleanBefore = mutableListOf<String>()
        for ((idx, id) in candidateTabIds.withIndex()) {
            val tab = state.tab(id) ?: continue
            if (tabMatchesUnsavedNote(tab, unsavedNote)) {
                val remaining = candidateTabIds.drop(idx + 1).filter { state.tab(it) != null }
                return TabCloseActionPlan.CloseCleanThenPrompt(
                    cleanTabIds = cleanBefore,
                    dirtyTabId = id,
                    remainingAfterDirty = remaining,
                    unsavedNote = unsavedNote,
                )
            }
            cleanBefore.add(id)
        }
        return TabCloseActionPlan.CloseImmediately(cleanBefore)
    }
}

// ---- Drag-to-Reorder Midpoint Geometry & Drag State ----

data class TabFrameBounds(
    val minX: Double,
    val width: Double,
) {
    val safeWidth: Double get() = max(0.0, width)
    val midX: Double get() = minX + safeWidth / 2.0
}

/** Pure midpoint-crossing target index calculator mirroring `TabBar.tsx` and Swift `MacSessionTabDragLayout`. */
object SessionTabDragLayout {
    fun targetIndex(
        pointerX: Double,
        fromIndex: Int,
        tabFrames: List<TabFrameBounds>,
    ): Int {
        if (tabFrames.isEmpty() || fromIndex !in tabFrames.indices || !pointerX.isFinite()) {
            return fromIndex
        }
        for (i in 0 until fromIndex) {
            if (pointerX < tabFrames[i].midX) return i
        }
        for (i in tabFrames.lastIndex downTo fromIndex + 1) {
            if (pointerX > tabFrames[i].midX) return i
        }
        return fromIndex
    }
}

/** Pure drag-state coordinator ensuring cancelled drags, tab removals, and lock always restore cleanly. */
data class TabReorderDragState(
    val draggingTabId: String? = null,
    val activeSessionToken: String? = null,
    val dragTranslationX: Double = 0.0,
) {
    fun beginDrag(tabId: String, isLocked: Boolean): Pair<TabReorderDragState, String?> {
        if (isLocked) return TabReorderDragState() to null
        val token = UUID.randomUUID().toString()
        return TabReorderDragState(
            draggingTabId = tabId,
            activeSessionToken = token,
            dragTranslationX = 0.0,
        ) to token
    }

    fun updateTranslation(translationX: Double): TabReorderDragState {
        if (draggingTabId == null || !translationX.isFinite()) return this
        return copy(dragTranslationX = translationX)
    }

    fun endDrag(token: String? = null): TabReorderDragState {
        if (token != null && activeSessionToken != token) return this
        return TabReorderDragState()
    }

    fun cancelAll(): TabReorderDragState = TabReorderDragState()

    fun reconcileTabs(validTabIds: Set<String>): TabReorderDragState =
        if (draggingTabId != null && draggingTabId !in validTabIds) TabReorderDragState() else this
}

// ---- Active Server Context Key (Switch & URL Edit Wipe Detector) ----

data class ActiveServerContextKey(
    val profileId: String?,
    val urlString: String?,
) {
    companion object {
        fun requiresServerSwitchWipe(
            previous: ActiveServerContextKey,
            next: ActiveServerContextKey,
        ): Boolean {
            if (previous == next) return false
            if (previous.profileId == null && previous.urlString == null) return false
            return previous.profileId != next.profileId || previous.urlString != next.urlString
        }

        fun requiresUrlEditWipe(
            previous: ActiveServerContextKey,
            next: ActiveServerContextKey,
        ): Boolean = previous.profileId != null &&
            previous.profileId == next.profileId &&
            previous.urlString != next.urlString
    }
}
