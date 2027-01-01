package com.shifamily.pocketagent.core

import kotlin.math.roundToInt

/**
 * Pure-JVM layout, gesture, and activation rules for the redesigned Mac-style wide
 * Android tablet / unfolded foldable / DeX shell (`PA-452`, mirroring iOS `IPadWideLayoutPolicy`).
 *
 * Activation invariants:
 * - Activates ONLY when Native Fast-Path is enabled, a server profile is active, App Lock
 *   is inactive, the shell is not showing WebView auth login or disabled Fast-Path, and the
 *   window is wide (`>= 600 dp`) on `TABLET`, `FOLD_OPEN`, `FOLD_HALF_OPENED_BOOK`, or
 *   `DESKTOP_FULL` / freeform desktop windows.
 * - Keeps `FOLD_HALF_OPENED_TABLETOP` strictly prioritized for `TabletopControlDeck`.
 * - Keeps phones (including landscape phones whose short display edge is `< 480 dp`),
 *   `FOLD_CLOSED`, and narrow windows (`< 600 dp`) on compact `NativeHomeScreen`.
 * - Landscape windows `>= 760 dp` dock the sidebar (`252–288 dp`, hideable).
 * - Portrait windows and narrow landscape windows (`< 760 dp`) overlay the sidebar over a
 *   dimmed scrim and auto-close on navigation selection.
 */
object TabletWideLayoutPolicy {
    /** Unified single-row toolbar height (dp) accommodating >= 48x48 dp touch targets. */
    const val TOOLBAR_HEIGHT_DP: Int = 56
    /** Quiet session tab bar height (dp) accommodating >= 48x48 dp tap & close targets (`PA-453`). */
    const val TAB_BAR_HEIGHT_DP: Int = 52
    const val SIDEBAR_LEADING_PADDING_DP: Int = 10
    const val SIDEBAR_TOP_PADDING_DP: Int = 6
    const val SIDEBAR_BOTTOM_PADDING_DP: Int = 10
    const val SIDEBAR_DETAIL_GAP_DP: Int = 6
    const val SIDEBAR_CORNER_RADIUS_DP: Int = 18
    const val SIDEBAR_MIN_WIDTH_DP: Int = 252
    const val SIDEBAR_MAX_WIDTH_DP: Int = 288
    const val SIDEBAR_IDEAL_WIDTH_DP: Int = 280

    /** Material 3 accessible touch target floor (48x48 dp). */
    const val MIN_TAP_TARGET_DP: Int = 48

    /** Interactive horizontal drag target width (dp) centered on the 1 dp inspector seam (`PA-453`). */
    const val INSPECTOR_DIVIDER_HIT_WIDTH_DP: Int = 48
    const val INSPECTOR_DIVIDER_VISUAL_WIDTH_DP: Int = 1

    /** Minimum window width (dp) to activate the wide tablet shell. */
    const val MIN_WIDE_WINDOW_WIDTH_DP: Int = DeviceLayoutProfile.EXPANDED_WIDTH_DP

    /** Minimum short display edge (dp) to distinguish handheld phones in landscape from tablets. */
    const val MIN_TABLET_SHORT_EDGE_DP: Int = 480

    /** Minimum landscape window width (dp) for docking the sidebar beside detail content. */
    const val MIN_SIDEBAR_DOCKED_WINDOW_WIDTH_DP: Int = 760

    const val EDGE_SWIPE_ACTIVATION_WIDTH_DP: Int = 24
    const val EDGE_SWIPE_COMMIT_DISTANCE_DP: Int = 60

    /**
     * Returns true when the physical/window environment qualifies as a wide tablet,
     * unfolded/book foldable, or desktop/DeX/freeform window (`>= 600 dp`) without
     * preempting Foldable Tabletop (`FOLD_HALF_OPENED_TABLETOP`) or compact phones.
     */
    fun isWideWindowEligible(
        layoutProfile: DeviceLayoutProfile,
        desktopChromeMode: DesktopChromeMode = DesktopChromeMode.COMPACT,
        isDesktopOrFreeform: Boolean = false,
    ): Boolean {
        if (layoutProfile.isTabletopPosture) return false
        if (layoutProfile.windowWidthDp < MIN_WIDE_WINDOW_WIDTH_DP) return false
        if (isDesktopOrFreeform) return true
        if (layoutProfile.layoutKind == DeviceLayoutKind.PHONE ||
            layoutProfile.layoutKind == DeviceLayoutKind.FOLD_CLOSED
        ) {
            return false
        }
        val shortDisplayEdgeDp = minOf(layoutProfile.maxDisplayWidthDp, layoutProfile.maxDisplayHeightDp)
        if (shortDisplayEdgeDp < MIN_TABLET_SHORT_EDGE_DP) return false
        return when (layoutProfile.layoutKind) {
            DeviceLayoutKind.TABLET,
            DeviceLayoutKind.FOLD_OPEN,
            DeviceLayoutKind.FOLD_HALF_OPENED_BOOK,
            -> true

            DeviceLayoutKind.PHONE,
            DeviceLayoutKind.FOLD_CLOSED,
            DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP,
            -> false
        } || desktopChromeMode == DesktopChromeMode.DESKTOP_FULL
    }

    /**
     * True when the wide Mac-style tablet shell frame should be active for the current window.
     */
    fun usesWideTabletLayout(
        layoutProfile: DeviceLayoutProfile,
        desktopChromeMode: DesktopChromeMode = DesktopChromeMode.COMPACT,
        isDesktopOrFreeform: Boolean = false,
        isFastPathEnabled: Boolean,
        hasActiveProfile: Boolean,
        isLocked: Boolean,
        activeSurface: FastPathSurface,
    ): Boolean {
        if (!isFastPathEnabled || !hasActiveProfile || isLocked) return false
        if (!isWideWindowEligible(layoutProfile, desktopChromeMode, isDesktopOrFreeform)) return false
        return when (activeSurface) {
            FastPathSurface.Native -> true
            is FastPathSurface.WebView -> {
                activeSurface.reason != WebViewHandoffReason.FAST_PATH_DISABLED &&
                    activeSurface.reason != WebViewHandoffReason.AUTH_REQUIRED
            }
        }
    }

    /**
     * True when this window should keep a per-window [SessionTabStore] pool alive even while
     * temporarily resized into compact width (`< 600 dp`, `FOLD_CLOSED`, or `FOLD_HALF_OPENED_TABLETOP`)
     * so live streams, drafts, scroll positions, and terminal scrollback survive fold/unfold
     * and Android split-screen transitions (`PA-454`).
     *
     * Handheld phones (`PHONE` with short display edge `< 480 dp` and no desktop mode) stay on
     * single non-pooled fallback stores and return `false`.
     */
    fun usesSessionTabPool(
        layoutProfile: DeviceLayoutProfile,
        desktopChromeMode: DesktopChromeMode = DesktopChromeMode.COMPACT,
        isDesktopOrFreeform: Boolean = false,
    ): Boolean {
        if (isDesktopOrFreeform || desktopChromeMode == DesktopChromeMode.DESKTOP_FULL) return true
        return when (layoutProfile.layoutKind) {
            DeviceLayoutKind.FOLD_OPEN,
            DeviceLayoutKind.FOLD_CLOSED,
            DeviceLayoutKind.FOLD_HALF_OPENED_BOOK,
            DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP,
            -> true

            DeviceLayoutKind.TABLET,
            DeviceLayoutKind.PHONE,
            -> {
                val shortDisplayEdgeDp = minOf(
                    layoutProfile.maxDisplayWidthDp,
                    layoutProfile.maxDisplayHeightDp,
                )
                val longDisplayEdgeDp = maxOf(
                    layoutProfile.maxDisplayWidthDp,
                    layoutProfile.maxDisplayHeightDp,
                )
                shortDisplayEdgeDp >= MIN_TABLET_SHORT_EDGE_DP &&
                    longDisplayEdgeDp >= MIN_WIDE_WINDOW_WIDTH_DP
            }
        }
    }

    /**
     * True when adaptive Material 3 Dark Mode (`isSystemInDarkTheme()`) should apply.
     * Wide tablet, unfolded/book foldable, and DeX/freeform windows follow system dark mode;
     * compact phone and closed foldable layouts remain light-only for visual consistency.
     */
    fun supportsAdaptiveDarkTheme(
        layoutProfile: DeviceLayoutProfile,
        desktopChromeMode: DesktopChromeMode = DesktopChromeMode.COMPACT,
        isDesktopOrFreeform: Boolean = false,
    ): Boolean = isWideWindowEligible(
        layoutProfile = layoutProfile,
        desktopChromeMode = desktopChromeMode,
        isDesktopOrFreeform = isDesktopOrFreeform,
    )

    fun isLandscape(widthDp: Int, heightDp: Int): Boolean = widthDp > heightDp

    /**
     * True when the container is in landscape and wide enough (`>= 760 dp`) to dock the
     * sidebar beside detail content without squeezing chat below a readable column.
     */
    fun canDockSidebar(widthDp: Int, heightDp: Int): Boolean =
        isLandscape(widthDp, heightDp) && widthDp >= MIN_SIDEBAR_DOCKED_WINDOW_WIDTH_DP

    /**
     * Adaptive sidebar width clamped to `252..288 dp` (ideal `280 dp`).
     */
    fun sidebarWidthDp(containerWidthDp: Int): Int {
        if (containerWidthDp <= 0) return SIDEBAR_IDEAL_WIDTH_DP
        val proportional = (containerWidthDp * 0.28f).roundToInt()
        return proportional.coerceIn(SIDEBAR_MIN_WIDTH_DP, SIDEBAR_MAX_WIDTH_DP)
    }

    /**
     * Horizontal inset reserved for the docked sidebar when open in landscape (`>= 760 dp`).
     * In portrait, narrow windows (`< 760 dp`), or when hidden, returns `0`.
     */
    fun dockedLeadingInsetDp(
        widthDp: Int,
        heightDp: Int,
        isSidebarOpen: Boolean,
    ): Int {
        if (!canDockSidebar(widthDp, heightDp) || !isSidebarOpen) return 0
        return SIDEBAR_LEADING_PADDING_DP + sidebarWidthDp(widthDp) + SIDEBAR_DETAIL_GAP_DP
    }

    /**
     * Resolves docked vs. sheet presentation for the 5-tab Workspace Inspector inside
     * the wide tablet shell (`PA-453`, mirroring iOS `IPadWideLayoutPolicy.inspectorPresentationMode`).
     *
     * Responsive shrinking priority:
     * 1. Landscape wide tablet (e.g. 1280 dp total - 304 dp sidebar = 976 dp detail >= 660 dp):
     *    sidebar, chat/terminal/web, and inspector all dock cleanly side-by-side.
     * 2. Shrinking landscape window (detail < 660 dp while window >= 760 dp):
     *    **inspector yields to a sheet first** while sidebar remains docked.
     * 3. Narrow landscape (< 760 dp) or portrait:
     *    **sidebar yields to overlay** and portrait ALWAYS presents inspector as a sheet.
     */
    fun inspectorPresentationMode(
        widthDp: Int,
        heightDp: Int,
        isSidebarOpen: Boolean,
    ): WorkspaceSplitPresentationMode {
        val leadingInset = dockedLeadingInsetDp(
            widthDp = widthDp,
            heightDp = heightDp,
            isSidebarOpen = isSidebarOpen,
        )
        val detailWidthDp = maxOf(0, widthDp - leadingInset).toDouble()
        return WorkspaceSplitLayoutCalculator.wideTabletPresentationMode(
            isLandscape = isLandscape(widthDp, heightDp),
            detailWidthDp = detailWidthDp,
        )
    }

    /**
     * Overlay mode (portrait or narrow `< 760 dp` windows) closes the sidebar automatically
     * after picking a destination row; docked landscape keeps it open.
     */
    fun shouldCloseSidebarAfterSelection(canDockSidebar: Boolean): Boolean = !canDockSidebar

    fun shouldCloseSidebarAfterSelection(widthDp: Int, heightDp: Int): Boolean =
        !canDockSidebar(widthDp, heightDp)

    /**
     * Left-edge swipe to reveal a hidden sidebar is enabled only on safe native views when
     * unlocked, closed, and without modal overlays. Strictly disabled on Terminal (PTY
     * trackpad/selection), Full Web (web Ink, PDF.js, xterm.js, `/code/`), and Notes
     * (internal vault tree sidebar & PDF/Ink workflows).
     */
    fun allowsSidebarEdgeSwipe(
        surface: TabletToolbarSurfaceKind,
        isLocked: Boolean,
        isSidebarOpen: Boolean,
        hasModalOverlay: Boolean,
    ): Boolean {
        if (isLocked || isSidebarOpen || hasModalOverlay) return false
        return when (surface) {
            TabletToolbarSurfaceKind.TERMINAL,
            TabletToolbarSurfaceKind.FULL_WEB,
            TabletToolbarSurfaceKind.NOTES,
            -> false

            TabletToolbarSurfaceKind.CODING_SESSION,
            TabletToolbarSurfaceKind.PLANNER_CHAT,
            TabletToolbarSurfaceKind.CONVERSATION,
            TabletToolbarSurfaceKind.DOC_WORKSPACE,
            TabletToolbarSurfaceKind.MISSION_CONTROL,
            TabletToolbarSurfaceKind.HOME,
            TabletToolbarSurfaceKind.ONBOARDING,
            -> true
        }
    }

    /**
     * Surfaces that expose the Workspace Inspector toggle in the unified toolbar.
     */
    fun supportsInspector(surface: TabletToolbarSurfaceKind): Boolean = when (surface) {
        TabletToolbarSurfaceKind.CODING_SESSION,
        TabletToolbarSurfaceKind.PLANNER_CHAT,
        TabletToolbarSurfaceKind.CONVERSATION,
        TabletToolbarSurfaceKind.TERMINAL,
        TabletToolbarSurfaceKind.FULL_WEB,
        -> true

        TabletToolbarSurfaceKind.NOTES,
        TabletToolbarSurfaceKind.DOC_WORKSPACE,
        TabletToolbarSurfaceKind.MISSION_CONTROL,
        TabletToolbarSurfaceKind.HOME,
        TabletToolbarSurfaceKind.ONBOARDING,
        -> false
    }
}

/**
 * Immutable per-window sidebar visibility state machine for `TabletWideShellScreen`.
 *
 * - Docked-capable landscape (`>= 760 dp`) starts open and can be toggled closed.
 * - Overlay mode (portrait or `< 760 dp`) starts hidden and auto-closes after picking a row.
 * - Transitions between docked-capable and overlay modes update `isOpen` cleanly while
 *   same-mode resizes preserve the user's current open/closed preference.
 */
data class TabletSidebarVisibilityState(
    val isOpen: Boolean = false,
    val lastCanDockSidebar: Boolean? = null,
) {
    fun applyDockCapability(canDockSidebar: Boolean): TabletSidebarVisibilityState {
        if (lastCanDockSidebar != null && lastCanDockSidebar == canDockSidebar) {
            return this
        }
        return TabletSidebarVisibilityState(
            isOpen = canDockSidebar,
            lastCanDockSidebar = canDockSidebar,
        )
    }

    fun applyContainerSize(widthDp: Int, heightDp: Int): TabletSidebarVisibilityState =
        applyDockCapability(TabletWideLayoutPolicy.canDockSidebar(widthDp, heightDp))

    fun toggle(): TabletSidebarVisibilityState = copy(isOpen = !isOpen)

    fun open(): TabletSidebarVisibilityState = copy(isOpen = true)

    fun close(): TabletSidebarVisibilityState = copy(isOpen = false)

    fun handleNavigationSelection(canDockSidebar: Boolean): TabletSidebarVisibilityState =
        if (TabletWideLayoutPolicy.shouldCloseSidebarAfterSelection(canDockSidebar)) {
            copy(isOpen = false)
        } else {
            this
        }

    fun reset(canDockSidebar: Boolean): TabletSidebarVisibilityState =
        TabletSidebarVisibilityState(
            isOpen = canDockSidebar,
            lastCanDockSidebar = canDockSidebar,
        )

    companion object {
        fun initial(canDockSidebar: Boolean): TabletSidebarVisibilityState =
            TabletSidebarVisibilityState(
                isOpen = canDockSidebar,
                lastCanDockSidebar = canDockSidebar,
            )
    }
}

/** Strictly in-memory scroll position snapshot for an open chat target across rotations. */
data class TabletChatScrollPosition(
    val firstVisibleItemIndex: Int,
    val firstVisibleItemScrollOffset: Int,
)

/**
 * Strictly RAM-only per-window chat scroll position memory (`PA-452`).
 * Never written to disk; cleared immediately on App Lock, logout, server switch, or delete.
 */
class TabletChatScrollMemory {
    private val lock = Any()
    private val positions = HashMap<String, TabletChatScrollPosition>()

    fun save(targetId: String, firstVisibleItemIndex: Int, firstVisibleItemScrollOffset: Int) {
        if (targetId.isBlank()) return
        synchronized(lock) {
            positions[targetId] = TabletChatScrollPosition(
                firstVisibleItemIndex = firstVisibleItemIndex.coerceAtLeast(0),
                firstVisibleItemScrollOffset = firstVisibleItemScrollOffset.coerceAtLeast(0),
            )
        }
    }

    fun position(targetId: String): TabletChatScrollPosition? = synchronized(lock) {
        positions[targetId]
    }

    val count: Int
        get() = synchronized(lock) { positions.size }

    fun clear(targetId: String) {
        synchronized(lock) {
            positions.remove(targetId)
        }
    }

    fun clearAll() {
        synchronized(lock) {
            positions.clear()
        }
    }
}
