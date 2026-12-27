package com.shifamily.pocketagent.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Semantic workspace role of an independent PocketAgent multi-instance window (`PA-390`). */
enum class DesktopWindowRole(val wireValue: String, val displayLabel: String) {
    MAIN("main", "Workspace"),
    NOTES("notes", "Notes"),
    TERMINAL("terminal", "Terminal"),
    AGENTS("agents", "Agents"),
    HUB("hub", "Hub"),
    CUSTOM("custom", "Window");

    companion object {
        fun fromWire(raw: String?): DesktopWindowRole =
            entries.firstOrNull { it.wireValue == raw } ?: CUSTOM
    }
}

/** Target preset when opening an independent multi-instance PocketAgent window (`Ctrl+N` / menu / context menu). */
enum class DesktopWindowLaunchTarget(
    val role: DesktopWindowRole,
    val label: String,
) {
    CURRENT_PAGE(DesktopWindowRole.CUSTOM, "New Window (Current Page)"),
    AGENTS(DesktopWindowRole.AGENTS, "New Agents Window"),
    NOTES(DesktopWindowRole.NOTES, "New Notes Window"),
    TERMINAL(DesktopWindowRole.TERMINAL, "New Terminal Window"),
    HUB(DesktopWindowRole.HUB, "New Hub Window"),
}

/** Adaptive desktop/tablet chrome density resolved from window bounds, posture, and DeX/Desktop environment. */
enum class DesktopChromeMode {
    /** Compact phone / closed foldable cover screen — uses floating Bottom Dock, no desktop header. */
    COMPACT,

    /** Tablet / unfolded foldable (`600..839dp`) — collapsible rail + compact window header bar. */
    EXPANDED_RAIL,

    /** Android Desktop Mode, Samsung DeX, ChromeOS, external monitor, or wide tablet (`>= 840dp`). */
    DESKTOP_FULL,
}

/** Quick actions surfaced in the compact desktop window header bar (`PA-390`). */
enum class DesktopHeaderAction(val id: String) {
    TOGGLE_SIDEBAR("toggle-sidebar"),
    QUICK_CAPTURE("quick-capture"),
    COMMAND_PALETTE("command-palette"),
    DIFF("diff"),
    RELOAD("reload"),
    NEW_WINDOW("new-window"),
    PIN_BUBBLE("pin-bubble"),
    SERVER_SWITCHER("server-switcher"),
}

/** Renderable metadata for a compact desktop window header action with hover tooltip & shortcut hint. */
data class DesktopHeaderActionSpec(
    val action: DesktopHeaderAction,
    val label: String,
    val tooltip: String,
    val shortcutHint: String? = null,
    val enabled: Boolean = true,
)

/** Right-click / secondary-button context menu actions on desktop & tablet surfaces (`PA-390`). */
enum class DesktopContextMenuActionKind {
    OPEN_HERE,
    OPEN_IN_NEW_WINDOW,
    NEW_NOTES_WINDOW,
    NEW_AGENTS_WINDOW,
    NEW_TERMINAL_WINDOW,
    PIN_CHAT_BUBBLE,
    RELOAD,
    COMMAND_PALETTE,
    KEYBOARD_SHORTCUTS,
    SWITCH_SERVER,
    CLOSE_WINDOW,
}

/** Renderable right-click context menu entry. */
data class DesktopContextMenuItem(
    val kind: DesktopContextMenuActionKind,
    val label: String,
    val shortcutHint: String? = null,
)

/**
 * Isolated per-window state entry tracked in [DesktopWindowRegistry].
 *
 * Each independent PocketAgent window (`MainActivity`, secondary `BreakoutActivity` instances,
 * or `BubbleActivity`) owns its own route, sidebar collapse preference, title, and server binding
 * so mutating one window never leaks into or clobbers another window.
 */
data class DesktopWindowInstanceState(
    val windowId: String,
    val profileId: String?,
    val originSerialized: String?,
    val currentRoute: String = "#/",
    val role: DesktopWindowRole = DesktopWindowRole.MAIN,
    val sidebarCollapsed: Boolean = false,
    val isFocused: Boolean = false,
    val isBreakout: Boolean = false,
    val isBubble: Boolean = false,
    val title: String = WindowTitlePayload.DEFAULT.title,
)

/**
 * Thread-safe, strictly memory-only pure-JVM registry enforcing multi-window state isolation (`PA-390`).
 *
 * Invariants:
 * - Zero disk persistence (memory-only).
 * - Per-window mutations (`updateRoute`, `setSidebarCollapsed`, `setWindowTitle`, `bindWindowToServer`)
 *   affect strictly the addressed `windowId` and never alter sibling windows.
 * - Security transitions (`redactAllForAppLock`, `detachWindowsForDeletedProfile`, `detachWindowsOnLogout`)
 *   enforce App Lock redaction and server-deletion containment cleanly across all windows.
 */
class DesktopWindowRegistry {
    private val lock = Any()
    private val windowsById = LinkedHashMap<String, DesktopWindowInstanceState>()
    private val _windows = MutableStateFlow<List<DesktopWindowInstanceState>>(emptyList())
    val windows: StateFlow<List<DesktopWindowInstanceState>> = _windows.asStateFlow()

    val windowCount: Int
        get() = synchronized(lock) { windowsById.size }

    fun snapshot(): List<DesktopWindowInstanceState> = synchronized(lock) {
        windowsById.values.toList()
    }

    fun window(windowId: String): DesktopWindowInstanceState? = synchronized(lock) {
        windowsById[windowId]
    }

    fun registerWindow(state: DesktopWindowInstanceState): DesktopWindowInstanceState {
        synchronized(lock) {
            if (state.isFocused) {
                for ((id, existing) in windowsById) {
                    if (id != state.windowId && existing.isFocused) {
                        windowsById[id] = existing.copy(isFocused = false)
                    }
                }
            }
            windowsById[state.windowId] = state
            publishLocked()
            return state
        }
    }

    fun unregisterWindow(windowId: String): Boolean {
        synchronized(lock) {
            val removed = windowsById.remove(windowId) != null
            if (removed) {
                publishLocked()
            }
            return removed
        }
    }

    fun updateRoute(windowId: String, rawRoute: String): DesktopWindowInstanceState? {
        val safeRoute = DeepLinkRouter.normalizeHashRoute(rawRoute) ?: return null
        synchronized(lock) {
            val existing = windowsById[windowId] ?: return null
            val updated = existing.copy(currentRoute = safeRoute)
            windowsById[windowId] = updated
            publishLocked()
            return updated
        }
    }

    fun setSidebarCollapsed(windowId: String, collapsed: Boolean): DesktopWindowInstanceState? {
        synchronized(lock) {
            val existing = windowsById[windowId] ?: return null
            val updated = existing.copy(sidebarCollapsed = collapsed)
            windowsById[windowId] = updated
            publishLocked()
            return updated
        }
    }

    fun setWindowTitle(windowId: String, title: String, isLocked: Boolean): DesktopWindowInstanceState? {
        synchronized(lock) {
            val existing = windowsById[windowId] ?: return null
            val effectiveTitle = if (isLocked) {
                WindowTitlePayload.DEFAULT.title
            } else {
                title.trim().ifEmpty { WindowTitlePayload.DEFAULT.title }
            }
            val updated = existing.copy(title = effectiveTitle)
            windowsById[windowId] = updated
            publishLocked()
            return updated
        }
    }

    fun setFocusedWindow(windowId: String) {
        synchronized(lock) {
            if (windowId !in windowsById) return
            for ((id, existing) in windowsById) {
                val focused = id == windowId
                if (existing.isFocused != focused) {
                    windowsById[id] = existing.copy(isFocused = focused)
                }
            }
            publishLocked()
        }
    }

    fun bindWindowToServer(
        windowId: String,
        profileId: String?,
        originSerialized: String?,
        initialRoute: String = "#/",
    ): DesktopWindowInstanceState? {
        val safeRoute = DeepLinkRouter.normalizeHashRoute(initialRoute) ?: "#/"
        synchronized(lock) {
            val existing = windowsById[windowId] ?: return null
            val updated = existing.copy(
                profileId = profileId,
                originSerialized = originSerialized,
                currentRoute = safeRoute,
                title = WindowTitlePayload.DEFAULT.title,
            )
            windowsById[windowId] = updated
            publishLocked()
            return updated
        }
    }

    fun windowsForProfile(profileId: String): List<DesktopWindowInstanceState> = synchronized(lock) {
        windowsById.values.filter { it.profileId == profileId }
    }

    /** Redacts all window titles immediately when App Lock engages while keeping window layout isolated. */
    fun redactAllForAppLock() {
        synchronized(lock) {
            for ((id, existing) in windowsById) {
                if (existing.title != WindowTitlePayload.DEFAULT.title) {
                    windowsById[id] = existing.copy(title = WindowTitlePayload.DEFAULT.title)
                }
            }
            publishLocked()
        }
    }

    /**
     * Detaches windows bound to a deleted server profile without affecting sibling windows
     * connected to other saved servers. Returns the IDs of secondary/bubble windows that should close.
     */
    fun detachWindowsForDeletedProfile(deletedProfileId: String): List<String> {
        synchronized(lock) {
            val toClose = ArrayList<String>()
            for ((id, existing) in windowsById.entries.toList()) {
                if (existing.profileId == deletedProfileId) {
                    if (existing.role == DesktopWindowRole.MAIN && !existing.isBreakout && !existing.isBubble) {
                        windowsById[id] = existing.copy(
                            profileId = null,
                            originSerialized = null,
                            currentRoute = "#/",
                            title = WindowTitlePayload.DEFAULT.title,
                        )
                    } else {
                        toClose.add(id)
                        windowsById.remove(id)
                    }
                }
            }
            publishLocked()
            return toClose
        }
    }

    /** Resets sensitive route/title state on windows bound to a logged-out profile. */
    fun detachWindowsOnLogout(profileId: String) {
        synchronized(lock) {
            for ((id, existing) in windowsById) {
                if (existing.profileId == profileId) {
                    windowsById[id] = existing.copy(
                        currentRoute = "#/",
                        title = WindowTitlePayload.DEFAULT.title,
                    )
                }
            }
            publishLocked()
        }
    }

    fun clearAll() {
        synchronized(lock) {
            windowsById.clear()
            publishLocked()
        }
    }

    private fun publishLocked() {
        _windows.value = windowsById.values.toList()
    }
}

/**
 * Pure-JVM layout, header action, right-click context menu, and multi-window launch policy
 * for Android Desktop Mode, Samsung DeX, ChromeOS, and tablets (`PA-390`).
 */
object DesktopChromePolicy {
    const val EXPANDED_RAIL_MIN_WIDTH_DP: Int = 600
    const val DESKTOP_FULL_MIN_WIDTH_DP: Int = 840
    const val SIDEBAR_AUTO_EXPAND_WIDTH_DP: Int = 960
    const val SIDEBAR_COLLAPSED_WIDTH_DP: Int = 76
    const val SIDEBAR_EXPANDED_WIDTH_DP: Int = 216
    const val HEADER_HEIGHT_DP: Int = 40

    fun resolveChromeMode(
        layoutProfile: DeviceLayoutProfile,
        externalDisplayMetrics: ExternalDisplayScalingMetrics,
    ): DesktopChromeMode {
        if (externalDisplayMetrics.environment == DisplayEnvironmentKind.EXTERNAL_OR_DESKTOP_DISPLAY &&
            layoutProfile.windowWidthDp >= EXPANDED_RAIL_MIN_WIDTH_DP
        ) {
            return DesktopChromeMode.DESKTOP_FULL
        }
        return when {
            layoutProfile.windowWidthDp >= DESKTOP_FULL_MIN_WIDTH_DP -> DesktopChromeMode.DESKTOP_FULL
            layoutProfile.windowWidthDp >= EXPANDED_RAIL_MIN_WIDTH_DP -> DesktopChromeMode.EXPANDED_RAIL
            else -> DesktopChromeMode.COMPACT
        }
    }

    fun defaultSidebarCollapsed(
        layoutProfile: DeviceLayoutProfile,
        externalDisplayMetrics: ExternalDisplayScalingMetrics,
    ): Boolean {
        val mode = resolveChromeMode(layoutProfile, externalDisplayMetrics)
        return when (mode) {
            DesktopChromeMode.DESKTOP_FULL -> layoutProfile.windowWidthDp < SIDEBAR_AUTO_EXPAND_WIDTH_DP
            DesktopChromeMode.EXPANDED_RAIL -> true
            DesktopChromeMode.COMPACT -> true
        }
    }

    /**
     * Builds compact desktop window header bar actions with hover tooltips and shortcut hints.
     * Strictly empty on compact phone layouts or whenever App Lock is active.
     */
    fun headerActions(
        chromeMode: DesktopChromeMode,
        isLocked: Boolean,
        hasActiveServer: Boolean,
        supportsMultiWindow: Boolean,
        isBubblesEnabled: Boolean,
        isSidebarCollapsed: Boolean,
        isSecondaryWindow: Boolean = false,
        hasDiffTarget: Boolean = true,
    ): List<DesktopHeaderActionSpec> {
        if (chromeMode == DesktopChromeMode.COMPACT || isLocked || !hasActiveServer) {
            return emptyList()
        }
        return buildList {
            if (!isSecondaryWindow) {
                add(
                    DesktopHeaderActionSpec(
                        action = DesktopHeaderAction.TOGGLE_SIDEBAR,
                        label = if (isSidebarCollapsed) "Expand Sidebar" else "Collapse Sidebar",
                        tooltip = if (isSidebarCollapsed) "Expand sidebar" else "Collapse sidebar",
                    ),
                )
            }
            add(
                DesktopHeaderActionSpec(
                    action = DesktopHeaderAction.QUICK_CAPTURE,
                    label = "Quick Capture",
                    tooltip = "Quick Capture to Notes",
                ),
            )
            add(
                DesktopHeaderActionSpec(
                    action = DesktopHeaderAction.COMMAND_PALETTE,
                    label = "Command Palette",
                    tooltip = "Command Palette (Ctrl+K)",
                    shortcutHint = "Ctrl+K",
                ),
            )
            add(
                DesktopHeaderActionSpec(
                    action = DesktopHeaderAction.DIFF,
                    label = "Diff",
                    tooltip = if (hasDiffTarget) {
                        "Review Git Diff & Changes"
                    } else {
                        "Open a session or chat to view diff"
                    },
                    enabled = hasDiffTarget,
                ),
            )
            add(
                DesktopHeaderActionSpec(
                    action = DesktopHeaderAction.RELOAD,
                    label = "Reload",
                    tooltip = "Reload Page (Ctrl+R)",
                    shortcutHint = "Ctrl+R",
                ),
            )
            if (supportsMultiWindow) {
                add(
                    DesktopHeaderActionSpec(
                        action = DesktopHeaderAction.NEW_WINDOW,
                        label = "New Window",
                        tooltip = "Open Independent Window (Ctrl+N)",
                        shortcutHint = "Ctrl+N",
                    ),
                )
            }
            if (isBubblesEnabled) {
                add(
                    DesktopHeaderActionSpec(
                        action = DesktopHeaderAction.PIN_BUBBLE,
                        label = "Floating Bubble",
                        tooltip = "Open Floating Approval & Chat Bubble",
                    ),
                )
            }
        }
    }

    /** Right-click / long-press context menu for a sidebar navigation tab. Empty while locked. */
    fun buildTabContextMenu(
        tab: NativeDockTab,
        isLocked: Boolean,
        supportsMultiWindow: Boolean,
        isBubblesEnabled: Boolean,
    ): List<DesktopContextMenuItem> {
        if (isLocked) return emptyList()
        return buildList {
            add(
                DesktopContextMenuItem(
                    kind = DesktopContextMenuActionKind.OPEN_HERE,
                    label = "Open ${tab.title}",
                    shortcutHint = shortcutHintForTab(tab),
                ),
            )
            if (supportsMultiWindow) {
                add(
                    DesktopContextMenuItem(
                        kind = DesktopContextMenuActionKind.OPEN_IN_NEW_WINDOW,
                        label = "Open ${tab.title} in New Window",
                    ),
                )
            }
            if (isBubblesEnabled && (tab == NativeDockTab.AGENTS || tab == NativeDockTab.HOME)) {
                add(
                    DesktopContextMenuItem(
                        kind = DesktopContextMenuActionKind.PIN_CHAT_BUBBLE,
                        label = "Pin as Floating Bubble",
                    ),
                )
            }
        }
    }

    /** Right-click / long-press context menu for the desktop window header bar. Empty while locked. */
    fun buildHeaderContextMenu(
        isLocked: Boolean,
        supportsMultiWindow: Boolean,
        isBubblesEnabled: Boolean,
        isSecondaryWindow: Boolean = false,
    ): List<DesktopContextMenuItem> {
        if (isLocked) return emptyList()
        return buildList {
            add(
                DesktopContextMenuItem(
                    kind = DesktopContextMenuActionKind.COMMAND_PALETTE,
                    label = "Command Palette",
                    shortcutHint = "Ctrl+K",
                ),
            )
            add(
                DesktopContextMenuItem(
                    kind = DesktopContextMenuActionKind.RELOAD,
                    label = "Reload",
                    shortcutHint = "Ctrl+R",
                ),
            )
            if (supportsMultiWindow) {
                add(
                    DesktopContextMenuItem(
                        kind = DesktopContextMenuActionKind.NEW_NOTES_WINDOW,
                        label = "New Notes Window",
                    ),
                )
                add(
                    DesktopContextMenuItem(
                        kind = DesktopContextMenuActionKind.NEW_AGENTS_WINDOW,
                        label = "New Agents Window",
                    ),
                )
                add(
                    DesktopContextMenuItem(
                        kind = DesktopContextMenuActionKind.NEW_TERMINAL_WINDOW,
                        label = "New Terminal Window",
                    ),
                )
            }
            if (isBubblesEnabled) {
                add(
                    DesktopContextMenuItem(
                        kind = DesktopContextMenuActionKind.PIN_CHAT_BUBBLE,
                        label = "Open Floating Bubble",
                    ),
                )
            }
            add(
                DesktopContextMenuItem(
                    kind = DesktopContextMenuActionKind.KEYBOARD_SHORTCUTS,
                    label = "Keyboard Shortcuts",
                    shortcutHint = "Ctrl+/",
                ),
            )
            if (!isSecondaryWindow) {
                add(
                    DesktopContextMenuItem(
                        kind = DesktopContextMenuActionKind.SWITCH_SERVER,
                        label = "Servers & Security",
                        shortcutHint = "Ctrl+Shift+S",
                    ),
                )
            } else {
                add(
                    DesktopContextMenuItem(
                        kind = DesktopContextMenuActionKind.CLOSE_WINDOW,
                        label = "Close Window",
                    ),
                )
            }
        }
    }

    fun shortcutHintForTab(tab: NativeDockTab): String = when (tab) {
        NativeDockTab.HOME -> "Ctrl+1"
        NativeDockTab.AGENTS -> "Ctrl+2"
        NativeDockTab.NOTES -> "Ctrl+3"
        NativeDockTab.HUB -> "Ctrl+4"
    }

    fun hashRouteForTab(tab: NativeDockTab, isHub: Boolean): String = when (tab) {
        NativeDockTab.HOME -> if (isHub) "#/hub" else "#/"
        NativeDockTab.AGENTS -> if (isHub) "#/hub/agents" else "#/agents"
        NativeDockTab.NOTES -> "#/notes"
        NativeDockTab.HUB -> "#/hub"
    }

    /**
     * Resolves a validated, same-origin [WindowLaunchRequest] for opening a side-by-side
     * independent window (`Notes`, `Terminal`, `Agents`, `Hub`, or `Current Page`).
     *
     * Refuses launch whenever App Lock is active or the resolved URL violates [OriginGuard].
     */
    fun resolveLaunchRequest(
        target: DesktopWindowLaunchTarget,
        profile: ServerProfile,
        currentUrl: String?,
        originGuard: OriginGuard?,
        isLocked: Boolean,
    ): WindowLaunchRequest? {
        if (!AppLockPolicy.allowsDesktopWindowCreation(isLocked = isLocked)) return null
        val guard = originGuard ?: OriginGuard.fromUrlString(profile.urlString) ?: return null
        val isHub = profile.kind == ServerKind.HUB
        val targetUrl = when (target) {
            DesktopWindowLaunchTarget.CURRENT_PAGE -> {
                currentUrl?.takeIf { guard.isSameOriginNavigation(it) } ?: profile.urlString
            }

            DesktopWindowLaunchTarget.AGENTS -> {
                DeepLinkRouter.buildUrl(profile.urlString, if (isHub) "#/hub/agents" else "#/agents")
            }

            DesktopWindowLaunchTarget.NOTES -> {
                DeepLinkRouter.buildUrl(profile.urlString, "#/notes")
            }

            DesktopWindowLaunchTarget.TERMINAL -> {
                DeepLinkRouter.buildUrl(profile.urlString, if (isHub) "#/hub/agents" else "#/agents")
            }

            DesktopWindowLaunchTarget.HUB -> {
                DeepLinkRouter.buildUrl(profile.urlString, "#/hub")
            }
        } ?: return null

        if (!guard.isSameOriginNavigation(targetUrl)) return null
        return WindowLaunchRequest(
            profileId = profile.id,
            urlString = targetUrl,
            isBreakout = target == DesktopWindowLaunchTarget.NOTES ||
                URLRoutingPolicy.isBreakoutOrMultiWindowUrl(targetUrl),
        )
    }
}
