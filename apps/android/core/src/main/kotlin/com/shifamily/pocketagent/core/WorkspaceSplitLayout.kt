package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import java.util.Locale
import java.util.UUID
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

// ---- Docked Side-by-Side IDE Workspace Inspector Split Pane (PA-413, mirroring iOS PA-401) ----

/**
 * Tabs hosted inside the docked right-hand inspector pane (or compact modal sheet)
 * alongside `NativeChatScreen`, `NativeTerminalScreen`, and Full Web (`PA-413`, `PA-453`).
 */
enum class WorkspaceInspectorTab(
    val wireValue: String,
    val title: String,
    val wideTitle: String = title,
) {
    INFO("info", "Info", "Info"),
    DIFF("diff", "Diff", "Changes"),
    CODE("code", "Files", "Files"),
    ARTIFACTS("artifacts", "Artifacts", "Artifacts"),
    TERMINAL("terminal", "Terminal", "Terminal");

    companion object {
        /** Ordered 5-tab Mac/iPad/Android wide-tablet inspector tabs (`PA-453`). */
        val WIDE_TABS: List<WorkspaceInspectorTab> = listOf(INFO, DIFF, CODE, ARTIFACTS, TERMINAL)

        fun fromWire(raw: String?): WorkspaceInspectorTab? {
            val normalized = raw?.trim()?.lowercase(Locale.US) ?: return null
            return entries.firstOrNull { it.wireValue == normalized }
        }
    }
}

/**
 * Device form-factor bucket used strictly for non-secret UI layout preferences
 * (last chosen inspector tab and primary split ratio).
 */
enum class WorkspaceDeviceClass(val wireValue: String) {
    PHONE("phone"),
    FOLD_CLOSED("foldClosed"),
    FOLD_OPEN("foldOpen"),
    TABLET_PORTRAIT("tabletPortrait"),
    TABLET_LANDSCAPE("tabletLandscape"),
    DESKTOP("desktop");

    companion object {
        fun resolve(
            layoutProfile: DeviceLayoutProfile,
            isDesktopOrFreeform: Boolean,
            containerWidthDp: Double,
            containerHeightDp: Double,
        ): WorkspaceDeviceClass {
            if (isDesktopOrFreeform) return DESKTOP
            return when (layoutProfile.layoutKind) {
                DeviceLayoutKind.PHONE -> PHONE
                DeviceLayoutKind.FOLD_CLOSED -> FOLD_CLOSED
                DeviceLayoutKind.FOLD_OPEN,
                DeviceLayoutKind.FOLD_HALF_OPENED_BOOK,
                DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP,
                -> FOLD_OPEN

                DeviceLayoutKind.TABLET -> {
                    val w = if (containerWidthDp.isFinite() && containerWidthDp > 0.0) {
                        containerWidthDp
                    } else {
                        layoutProfile.windowWidthDp.toDouble()
                    }
                    val h = if (containerHeightDp.isFinite() && containerHeightDp > 0.0) {
                        containerHeightDp
                    } else {
                        layoutProfile.windowHeightDp.toDouble()
                    }
                    if (w > h) TABLET_LANDSCAPE else TABLET_PORTRAIT
                }
            }
        }
    }
}

/** Adaptive presentation mode for the workspace inspector pane. */
enum class WorkspaceSplitPresentationMode(val wireValue: String) {
    /** Resizable side-by-side split pane (tablet, unfolded/book foldable, DeX / Desktop Mode). */
    DOCKED_SIDE_BY_SIDE("dockedSideBySide"),

    /** Clean modal bottom sheet (compact phone, closed foldable, narrow window, tabletop posture). */
    SHEET("sheet"),
}

/** Resolved dp widths for the primary pane, divider handle (or foldable hinge gap), and inspector pane. */
data class WorkspaceSplitPaneWidths(
    val primaryWidthDp: Double,
    val dividerWidthDp: Double,
    val inspectorWidthDp: Double,
    val hingeAligned: Boolean = false,
) {
    val totalWidthDp: Double
        get() = primaryWidthDp + dividerWidthDp + inspectorWidthDp
}

/**
 * Pure-JVM layout, clamping, and foldable hinge-alignment rules for `NativeWorkspaceSplitScreen`
 * (`PA-413`, mirroring iOS `WorkspaceSplitLayoutCalculator`).
 */
object WorkspaceSplitLayoutCalculator {
    const val DEFAULT_PRIMARY_RATIO: Double = 0.54
    /**
     * Default primary-pane ratio on landscape tablets when sidebar, detail, and inspector
     * are docked together (~62% primary / ~38% inspector within detail area, `PA-453`).
     */
    const val TABLET_LANDSCAPE_DEFAULT_PRIMARY_RATIO: Double = 0.62
    const val MIN_PRIMARY_RATIO: Double = 0.35
    const val MAX_PRIMARY_RATIO: Double = 0.72
    const val DEFAULT_DIVIDER_WIDTH_DP: Double = 10.0
    /** Hairline visual seam width (dp) for the wide tablet docked inspector (`PA-453`). */
    const val WIDE_DIVIDER_WIDTH_DP: Double = 1.0
    /** Centered interactive drag hit target width (dp) for the wide tablet divider (`PA-453`). */
    const val WIDE_DIVIDER_HIT_WIDTH_DP: Double = 48.0
    /** Accessibility width-adjustment step (dp) for TalkBack resize actions (`PA-453`). */
    const val DEFAULT_ACCESSIBILITY_STEP_WIDTH_DP: Double = 40.0

    /** Minimum width (dp) for the primary (Chat / Terminal / Web) pane when docked side-by-side. */
    const val MIN_PRIMARY_PANE_WIDTH_DP: Double = 280.0

    /** Minimum width (dp) for the inspector (Info / Changes / Files / Artifacts / Terminal) pane when docked. */
    const val MIN_INSPECTOR_PANE_WIDTH_DP: Double = 260.0

    /**
     * Minimum container width (dp) required to render a comfortable side-by-side split without
     * toolbar or composer overlap (`minPrimary + divider + minInspector + margin`).
     */
    const val MIN_DOCKED_CONTAINER_WIDTH_DP: Double = 600.0

    /**
     * Minimum detail-area width (dp, excluding docked sidebar) required to dock the 5-tab
     * inspector side-by-side in wide tablet landscape (`PA-453`). Shrinking yields inspector
     * to a sheet first (`< 660 dp` detail) before sidebar collapses to overlay (`< 760 dp` window).
     */
    const val WIDE_TABLET_MIN_DOCKED_DETAIL_WIDTH_DP: Double = 660.0

    /** Direction for discrete inspector-width adjustments (e.g. TalkBack custom actions). */
    enum class InspectorWidthAdjustmentDirection {
        /** Widens the right-hand inspector pane (moves the split divider left). */
        WIDEN_INSPECTOR,

        /** Narrows the right-hand inspector pane (moves the split divider right). */
        NARROW_INSPECTOR,
    }

    /** Default inspector tab per device class (`INFO` on tablet/fold-open/desktop, `DIFF` on compact). */
    fun defaultTab(deviceClass: WorkspaceDeviceClass): WorkspaceInspectorTab = when (deviceClass) {
        WorkspaceDeviceClass.TABLET_LANDSCAPE,
        WorkspaceDeviceClass.TABLET_PORTRAIT,
        WorkspaceDeviceClass.FOLD_OPEN,
        WorkspaceDeviceClass.DESKTOP,
        -> WorkspaceInspectorTab.INFO

        WorkspaceDeviceClass.PHONE,
        WorkspaceDeviceClass.FOLD_CLOSED,
        -> WorkspaceInspectorTab.DIFF
    }

    /** Default primary-pane ratio per device class (`0.62` on `TABLET_LANDSCAPE`, `0.54` otherwise). */
    fun defaultPrimaryRatio(deviceClass: WorkspaceDeviceClass): Double = when (deviceClass) {
        WorkspaceDeviceClass.TABLET_LANDSCAPE -> TABLET_LANDSCAPE_DEFAULT_PRIMARY_RATIO
        WorkspaceDeviceClass.PHONE,
        WorkspaceDeviceClass.FOLD_CLOSED,
        WorkspaceDeviceClass.FOLD_OPEN,
        WorkspaceDeviceClass.TABLET_PORTRAIT,
        WorkspaceDeviceClass.DESKTOP,
        -> DEFAULT_PRIMARY_RATIO
    }

    /**
     * Resolves docked vs. sheet presentation for the wide tablet inspector (`PA-453`):
     * - Portrait ALWAYS presents as [WorkspaceSplitPresentationMode.SHEET].
     * - Landscape docks side-by-side only when `detailWidthDp >= WIDE_TABLET_MIN_DOCKED_DETAIL_WIDTH_DP` (660 dp).
     */
    fun wideTabletPresentationMode(
        isLandscape: Boolean,
        detailWidthDp: Double,
    ): WorkspaceSplitPresentationMode {
        if (!isLandscape || !detailWidthDp.isFinite() || detailWidthDp < WIDE_TABLET_MIN_DOCKED_DETAIL_WIDTH_DP) {
            return WorkspaceSplitPresentationMode.SHEET
        }
        return WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE
    }

    fun resetPrimaryRatio(deviceClass: WorkspaceDeviceClass = WorkspaceDeviceClass.TABLET_LANDSCAPE): Double =
        defaultPrimaryRatio(deviceClass)

    /**
     * Clamps a primary-pane ratio into `[MIN_PRIMARY_RATIO, MAX_PRIMARY_RATIO]`, falling back
     * to [DEFAULT_PRIMARY_RATIO] on `NaN` or infinite values.
     */
    fun clampRatio(ratio: Double): Double {
        if (!ratio.isFinite()) return DEFAULT_PRIMARY_RATIO
        return ratio.coerceIn(MIN_PRIMARY_RATIO, MAX_PRIMARY_RATIO)
    }

    /**
     * Returns whether the layout environment supports docked side-by-side splitting when
     * sufficient horizontal width (`>= MIN_DOCKED_CONTAINER_WIDTH_DP`) is available.
     */
    fun isExpandedSplitEligible(
        layoutProfile: DeviceLayoutProfile,
        isDesktopOrFreeform: Boolean = false,
    ): Boolean {
        if (isDesktopOrFreeform) return true
        if (layoutProfile.isTabletopPosture) return false
        return when (layoutProfile.layoutKind) {
            DeviceLayoutKind.TABLET,
            DeviceLayoutKind.FOLD_OPEN,
            DeviceLayoutKind.FOLD_HALF_OPENED_BOOK,
            -> true

            DeviceLayoutKind.PHONE,
            DeviceLayoutKind.FOLD_CLOSED,
            DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP,
            -> false
        }
    }

    /**
     * Determines whether the inspector should render docked side-by-side or collapse cleanly
     * into a modal sheet.
     *
     * - Compact phones (`PHONE`), closed foldables (`FOLD_CLOSED`), and foldable tabletop
     *   (horizontal hinge) postures ALWAYS collapse to [WorkspaceSplitPresentationMode.SHEET].
     * - Tablets, unfolded/book foldables, and Samsung DeX / Android Desktop Mode dock
     *   side-by-side whenever `containerWidthDp >= MIN_DOCKED_CONTAINER_WIDTH_DP`.
     */
    fun presentationMode(
        layoutProfile: DeviceLayoutProfile,
        containerWidthDp: Double,
        isDesktopOrFreeform: Boolean = false,
    ): WorkspaceSplitPresentationMode {
        if (!containerWidthDp.isFinite() || containerWidthDp < MIN_DOCKED_CONTAINER_WIDTH_DP) {
            return WorkspaceSplitPresentationMode.SHEET
        }
        return if (isExpandedSplitEligible(layoutProfile, isDesktopOrFreeform)) {
            WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE
        } else {
            WorkspaceSplitPresentationMode.SHEET
        }
    }

    /**
     * True when an expanded device (e.g. unfolded foldable or portrait tablet) currently has a
     * detail column narrower than [MIN_DOCKED_CONTAINER_WIDTH_DP] while the full window is wide
     * enough to dock side-by-side — signaling that collapsing `NativeHomeScreen`'s outer left
     * list sidebar will unlock full-width side-by-side docking without overlap.
     */
    fun shouldAutoCollapseOuterSidebarForDocking(
        layoutProfile: DeviceLayoutProfile,
        isDesktopOrFreeform: Boolean,
        currentDetailWidthDp: Double,
    ): Boolean {
        if (!isExpandedSplitEligible(layoutProfile, isDesktopOrFreeform)) return false
        if (!currentDetailWidthDp.isFinite() || currentDetailWidthDp <= 0.0) return false
        if (currentDetailWidthDp >= MIN_DOCKED_CONTAINER_WIDTH_DP) return false
        return layoutProfile.windowWidthDp >= MIN_DOCKED_CONTAINER_WIDTH_DP.toInt()
    }

    /**
     * Resolves exact primary / divider / inspector widths that sum to `totalWidthDp`,
     * honoring ratio bounds, minimum pane widths, and adaptive foldable vertical hinge
     * alignment whenever a separating vertical [FoldingFeatureSnapshot] falls cleanly inside
     * the container.
     */
    fun resolvePaneWidths(
        totalWidthDp: Double,
        primaryRatio: Double,
        dividerWidthDp: Double = DEFAULT_DIVIDER_WIDTH_DP,
        foldingFeature: FoldingFeatureSnapshot? = null,
        containerLeftInWindowDp: Double = 0.0,
        respectVerticalHinge: Boolean = true,
    ): WorkspaceSplitPaneWidths {
        val safeTotal = if (totalWidthDp.isFinite()) max(0.0, totalWidthDp) else 0.0
        val safeDivider = if (dividerWidthDp.isFinite()) {
            dividerWidthDp.coerceIn(0.0, safeTotal)
        } else {
            0.0
        }
        val available = max(0.0, safeTotal - safeDivider)
        if (available <= 0.0) {
            return WorkspaceSplitPaneWidths(
                primaryWidthDp = 0.0,
                dividerWidthDp = safeDivider,
                inspectorWidthDp = 0.0,
                hingeAligned = false,
            )
        }

        if (respectVerticalHinge &&
            foldingFeature != null &&
            foldingFeature.isSeparating &&
            foldingFeature.hasValidVerticalHingeBounds &&
            containerLeftInWindowDp.isFinite()
        ) {
            val relLeft = foldingFeature.hingeLeftDp.toDouble() - containerLeftInWindowDp
            val relRight = foldingFeature.hingeRightDp.toDouble() - containerLeftInWindowDp
            val rawGap = max(0.0, relRight - relLeft)
            val hingeGap = min(safeTotal, max(safeDivider, rawGap))
            val hingeCenter = (relLeft + relRight) / 2.0
            val leftPane = (hingeCenter - hingeGap / 2.0).roundToInt().toDouble()
            val rightPane = safeTotal - hingeGap - leftPane
            if (leftPane >= MIN_PRIMARY_PANE_WIDTH_DP && rightPane >= MIN_INSPECTOR_PANE_WIDTH_DP) {
                return WorkspaceSplitPaneWidths(
                    primaryWidthDp = leftPane,
                    dividerWidthDp = hingeGap,
                    inspectorWidthDp = rightPane,
                    hingeAligned = true,
                )
            }
        }

        val clampedRatio = clampRatio(primaryRatio)
        var primary = (available * clampedRatio).roundToInt().toDouble()
        primary = if (available >= MIN_PRIMARY_PANE_WIDTH_DP + MIN_INSPECTOR_PANE_WIDTH_DP) {
            primary.coerceIn(MIN_PRIMARY_PANE_WIDTH_DP, available - MIN_INSPECTOR_PANE_WIDTH_DP)
        } else {
            primary.coerceIn(0.0, available)
        }
        val inspector = max(0.0, available - primary)
        return WorkspaceSplitPaneWidths(
            primaryWidthDp = primary,
            dividerWidthDp = safeDivider,
            inspectorWidthDp = inspector,
            hingeAligned = false,
        )
    }

    /**
     * Computes a newly clamped primary ratio after dragging the split divider horizontally.
     * Starts from the rendered (min-width-clamped) primary width so dragging away from a
     * minimum-width stop responds immediately without a dead zone (`PA-453`).
     */
    fun updatedRatio(
        startingRatio: Double,
        dragTranslationXDp: Double,
        totalWidthDp: Double,
        dividerWidthDp: Double = DEFAULT_DIVIDER_WIDTH_DP,
    ): Double {
        val base = clampRatio(startingRatio)
        if (!dragTranslationXDp.isFinite() || !totalWidthDp.isFinite()) return base
        val safeDivider = if (dividerWidthDp.isFinite()) max(0.0, dividerWidthDp) else 0.0
        val available = totalWidthDp - safeDivider
        if (available <= 0.0) return base

        var currentPrimary = available * base
        if (available >= MIN_PRIMARY_PANE_WIDTH_DP + MIN_INSPECTOR_PANE_WIDTH_DP) {
            currentPrimary = currentPrimary.coerceIn(
                MIN_PRIMARY_PANE_WIDTH_DP,
                available - MIN_INSPECTOR_PANE_WIDTH_DP,
            )
        }
        var nextPrimary = currentPrimary + dragTranslationXDp
        if (available >= MIN_PRIMARY_PANE_WIDTH_DP + MIN_INSPECTOR_PANE_WIDTH_DP) {
            nextPrimary = nextPrimary.coerceIn(
                MIN_PRIMARY_PANE_WIDTH_DP,
                available - MIN_INSPECTOR_PANE_WIDTH_DP,
            )
        }
        return clampRatio(nextPrimary / available)
    }

    /** Steps the inspector wider or narrower by [stepWidthDp] for TalkBack resize actions (`PA-453`). */
    fun steppedRatio(
        currentRatio: Double,
        direction: InspectorWidthAdjustmentDirection,
        stepWidthDp: Double = DEFAULT_ACCESSIBILITY_STEP_WIDTH_DP,
        totalWidthDp: Double,
        dividerWidthDp: Double = DEFAULT_DIVIDER_WIDTH_DP,
    ): Double {
        if (!stepWidthDp.isFinite() || stepWidthDp <= 0.0) return clampRatio(currentRatio)
        val deltaX = when (direction) {
            InspectorWidthAdjustmentDirection.WIDEN_INSPECTOR -> -stepWidthDp
            InspectorWidthAdjustmentDirection.NARROW_INSPECTOR -> stepWidthDp
        }
        return updatedRatio(
            startingRatio = currentRatio,
            dragTranslationXDp = deltaX,
            totalWidthDp = totalWidthDp,
            dividerWidthDp = dividerWidthDp,
        )
    }

    /** Returns the ordered inspector tabs supported for a given primary view context. */
    fun availableTabs(
        hasGitDiff: Boolean,
        hasWorkspaceFiles: Boolean,
        hasPairedTerminalCwd: Boolean,
        hasArtifacts: Boolean,
        hasInfo: Boolean = false,
    ): List<WorkspaceInspectorTab> {
        val tabs = ArrayList<WorkspaceInspectorTab>(5)
        if (hasInfo) tabs.add(WorkspaceInspectorTab.INFO)
        if (hasGitDiff) tabs.add(WorkspaceInspectorTab.DIFF)
        if (hasWorkspaceFiles) tabs.add(WorkspaceInspectorTab.CODE)
        if (hasPairedTerminalCwd) tabs.add(WorkspaceInspectorTab.TERMINAL)
        if (hasArtifacts) tabs.add(WorkspaceInspectorTab.ARTIFACTS)
        return tabs.ifEmpty { listOf(WorkspaceInspectorTab.ARTIFACTS) }
    }

    /** Resolves a valid active tab from a preferred tab against the current context's available tabs. */
    fun resolveTab(
        preferred: WorkspaceInspectorTab,
        available: List<WorkspaceInspectorTab>,
    ): WorkspaceInspectorTab =
        if (preferred in available) preferred else (available.firstOrNull() ?: WorkspaceInspectorTab.DIFF)
}

// ---- Non-Secret UI Layout Preferences Seam ----

/**
 * Persists **strictly non-secret UI layout preferences** (last chosen [WorkspaceInspectorTab]
 * and primary split ratio per [WorkspaceDeviceClass]).
 *
 * Never persists session IDs, host IDs, server URLs, file paths, branch names, diffs, or prompts.
 */
interface WorkspaceSplitPreferenceStore {
    fun loadTab(deviceClass: WorkspaceDeviceClass): WorkspaceInspectorTab
    fun saveTab(tab: WorkspaceInspectorTab, deviceClass: WorkspaceDeviceClass)
    fun loadPrimaryRatio(deviceClass: WorkspaceDeviceClass): Double
    fun savePrimaryRatio(ratio: Double, deviceClass: WorkspaceDeviceClass)
    fun resetAllPreferences()

    companion object {
        const val KEY_PREFIX: String = "workspace_split_v1_"

        fun tabKey(deviceClass: WorkspaceDeviceClass): String =
            "${KEY_PREFIX}tab_${deviceClass.wireValue}"

        fun ratioKey(deviceClass: WorkspaceDeviceClass): String =
            "${KEY_PREFIX}ratio_${deviceClass.wireValue}"
    }
}

/** Pure-JVM in-memory implementation of [WorkspaceSplitPreferenceStore] for tests and defaults. */
class InMemoryWorkspaceSplitPreferenceStore : WorkspaceSplitPreferenceStore {
    private val lock = Any()
    private val tabs = HashMap<WorkspaceDeviceClass, WorkspaceInspectorTab>()
    private val ratios = HashMap<WorkspaceDeviceClass, Double>()

    override fun loadTab(deviceClass: WorkspaceDeviceClass): WorkspaceInspectorTab =
        synchronized(lock) { tabs[deviceClass] ?: WorkspaceSplitLayoutCalculator.defaultTab(deviceClass) }

    override fun saveTab(tab: WorkspaceInspectorTab, deviceClass: WorkspaceDeviceClass) {
        synchronized(lock) { tabs[deviceClass] = tab }
    }

    override fun loadPrimaryRatio(deviceClass: WorkspaceDeviceClass): Double =
        synchronized(lock) {
            ratios[deviceClass]?.let { WorkspaceSplitLayoutCalculator.clampRatio(it) }
                ?: WorkspaceSplitLayoutCalculator.defaultPrimaryRatio(deviceClass)
        }

    override fun savePrimaryRatio(ratio: Double, deviceClass: WorkspaceDeviceClass) {
        synchronized(lock) {
            ratios[deviceClass] = WorkspaceSplitLayoutCalculator.clampRatio(ratio)
        }
    }

    override fun resetAllPreferences() {
        synchronized(lock) {
            tabs.clear()
            ratios.clear()
        }
    }
}

// ---- Strictly In-Memory Inspector State & Per-Window Registry ----

/** Strictly in-memory paired PTY terminal binding inside the inspector Terminal tab. */
data class WorkspacePairedTerminalBinding(
    val sessionId: String,
    val hostId: String?,
    val cwd: String,
    val title: String,
    val adopted: Boolean = false,
    val skipPermissionsEnabled: Boolean = false,
)

/** Identity of the server/host/session currently tracked by a [WorkspaceInspectorStore]. */
data class WorkspaceInspectorScope(
    val profileId: String? = null,
    val hostId: String? = null,
    val sessionId: String? = null,
    val sessionKind: DiffViewerTargetKind? = null,
    val cwd: String? = null,
) {
    /** True when the `(profile, host, session, kind)` identity matches (ignoring late `cwd` hydration). */
    fun hasSameSessionIdentity(other: WorkspaceInspectorScope): Boolean =
        profileId == other.profileId &&
            hostId == other.hostId &&
            sessionId == other.sessionId &&
            sessionKind == other.sessionKind

    companion object {
        val EMPTY = WorkspaceInspectorScope()
    }
}

/**
 * Snapshot token captured at the start of any async inspector operation (e.g. launching a
 * paired PTY shell) so late responses arriving after a server switch, host switch, session
 * switch, logout, or App Lock are strictly discarded.
 */
data class WorkspaceInspectorGenerationToken(
    val generation: Long,
    val scope: WorkspaceInspectorScope,
)

// ---- Full Web Route Parsing for Inspector Context (PA-453, mirrors MacInspectorRouteParser) ----

data class WorkspaceInspectorRouteTarget(
    val hostId: String? = null,
    val sessionId: String? = null,
    val kind: DiffViewerTargetKind? = null,
) {
    val diffRequest: DiffViewerOpenRequest?
        get() {
            val sid = sessionId ?: return null
            val k = kind ?: return null
            if (!NativeChromeValidator.isValidOpaqueId(sid)) return null
            val safeHost = hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
            return DiffViewerOpenRequest(
                sessionId = sid,
                hostId = safeHost,
                kind = k,
                initialTab = if (k == DiffViewerTargetKind.PLANNER_CHAT) DiffViewerTab.ARTIFACTS else DiffViewerTab.DIFF,
            )
        }
}

object WorkspaceInspectorRouteParser {
    /**
     * Parses `#/s/<sessionId>`, `#/h/<hostId>/s/<sessionId>`, `#/planner/<chatId>`,
     * `#/h/<hostId>/planner/<chatId>`, or `#/h/<hostId>/...` from a same-origin URL.
     */
    fun parseUrl(url: String?, allowedOrigin: Origin? = null): WorkspaceInspectorRouteTarget {
        if (url.isNullOrBlank()) return WorkspaceInspectorRouteTarget()
        val hash = if (allowedOrigin != null) {
            DeepLinkRouter.extractHashRoute(url, allowedOrigin = allowedOrigin)
        } else {
            val idx = url.indexOf('#')
            if (idx >= 0) url.substring(idx) else null
        } ?: return WorkspaceInspectorRouteTarget()
        return parseHashRoute(hash)
    }

    fun parseHashRoute(hashRoute: String): WorkspaceInspectorRouteTarget {
        val trimmed = hashRoute.trim()
        val stripped = if (trimmed.startsWith("#")) trimmed.substring(1) else trimmed
        val pathOnly = stripped.substringBefore('?')
        val parts = pathOnly.split('/').filter { it.isNotEmpty() }.map { segment ->
            try {
                java.net.URLDecoder.decode(segment, "UTF-8")
            } catch (_: Exception) {
                segment
            }
        }
        if (parts.isEmpty()) return WorkspaceInspectorRouteTarget()
        var idx = 0
        var hostId: String? = null
        if (parts.size >= 2 && parts[0] == "h") {
            hostId = parts[1].takeIf { NativeChromeValidator.isValidOpaqueId(it) }
            idx = 2
        }
        if (idx + 1 < parts.size) {
            val kindSegment = parts[idx]
            val targetId = parts[idx + 1]
            if (NativeChromeValidator.isValidOpaqueId(targetId)) {
                when (kindSegment) {
                    "s", "session" -> return WorkspaceInspectorRouteTarget(
                        hostId = hostId,
                        sessionId = targetId,
                        kind = DiffViewerTargetKind.SESSION,
                    )

                    "planner", "p" -> return WorkspaceInspectorRouteTarget(
                        hostId = hostId,
                        sessionId = targetId,
                        kind = DiffViewerTargetKind.PLANNER_CHAT,
                    )
                }
            }
        }
        return WorkspaceInspectorRouteTarget(hostId = hostId)
    }
}

// ---- Deferred Sheet Actions & Strictly In-RAM Per-Tab Scroll Preservation (PA-453) ----

/**
 * Actions triggered from inside the Workspace Inspector that open a sibling modal/sheet
 * or navigate the underlying shell. When the inspector is presented as a `ModalBottomSheet`
 * (portrait / narrow window), these queue through [WorkspaceInspectorPendingActionQueue] and
 * execute cleanly in `onDismiss` after the sheet closes. Strictly memory-only.
 */
sealed class WorkspaceInspectorDeferredAction {
    data class OpenWorktreeManager(val hostId: String?, val cwd: String? = null) : WorkspaceInspectorDeferredAction()
    data class OpenFullDiffViewer(val request: DiffViewerOpenRequest) : WorkspaceInspectorDeferredAction()
    data class OpenFullFileBrowser(val request: FileBrowserOpenRequest) : WorkspaceInspectorDeferredAction()
    data class OpenRouteInWindow(val hashRoute: String) : WorkspaceInspectorDeferredAction()
    data class SelectTarget(val target: FastPathTargetSelection) : WorkspaceInspectorDeferredAction()
    data class OpenDocWorkspace(
        val workspaceId: String,
        val workspaceName: String,
        val hostId: String?,
    ) : WorkspaceInspectorDeferredAction()

    data object OpenVoiceMode : WorkspaceInspectorDeferredAction()
    data class OpenBrowser(val request: NativeBrowserOpenRequest) : WorkspaceInspectorDeferredAction()
    data object OpenMacroEditor : WorkspaceInspectorDeferredAction()
}

data class WorkspaceInspectorPendingActionTicket<Action>(
    val action: Action,
    val profileId: String,
    val generation: Long,
)

/**
 * Pure-JVM single-slot queue sequencing sheet-triggered inspector actions to run cleanly
 * on dismiss while invalidating immediately on App Lock, logout, server switch, or reopen.
 */
class WorkspaceInspectorPendingActionQueue<Action> {
    private val lock = Any()
    private var pending: WorkspaceInspectorPendingActionTicket<Action>? = null
    private var generation: Long = 0L

    val hasPendingAction: Boolean
        get() = synchronized(lock) { pending != null }

    val currentGeneration: Long
        get() = synchronized(lock) { generation }

    fun enqueue(
        action: Action,
        profileId: String,
        isLocked: Boolean,
        isAuthenticated: Boolean,
    ): Boolean = synchronized(lock) {
        if (!AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = isLocked) ||
            !isAuthenticated ||
            profileId.isBlank()
        ) {
            wipeLocked()
            return@synchronized false
        }
        generation += 1L
        pending = WorkspaceInspectorPendingActionTicket(
            action = action,
            profileId = profileId,
            generation = generation,
        )
        true
    }

    fun takeOnDismiss(
        isLocked: Boolean,
        isAuthenticated: Boolean,
        activeProfileId: String?,
    ): WorkspaceInspectorPendingActionTicket<Action>? = synchronized(lock) {
        val candidate = pending ?: return@synchronized null
        pending = null
        if (!AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = isLocked) ||
            !isAuthenticated ||
            activeProfileId == null ||
            activeProfileId != candidate.profileId ||
            candidate.generation != generation
        ) {
            generation += 1L
            return@synchronized null
        }
        candidate
    }

    fun shouldExecute(
        ticket: WorkspaceInspectorPendingActionTicket<Action>,
        isLocked: Boolean,
        isAuthenticated: Boolean,
        activeProfileId: String?,
    ): Boolean = synchronized(lock) {
        AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = isLocked) &&
            isAuthenticated &&
            activeProfileId != null &&
            activeProfileId == ticket.profileId &&
            ticket.generation == generation
    }

    fun wipe() = synchronized(lock) { wipeLocked() }

    private fun wipeLocked() {
        pending = null
        generation += 1L
    }
}

/** Strictly RAM-only per-tab scroll position preserved across docked <-> sheet rotations (`PA-453`). */
data class WorkspaceInspectorScrollPosition(
    val firstVisibleItemIndex: Int = 0,
    val firstVisibleItemScrollOffset: Int = 0,
    val scrollValuePx: Int = 0,
) {
    val safeIndex: Int get() = firstVisibleItemIndex.coerceAtLeast(0)
    val safeOffset: Int get() = firstVisibleItemScrollOffset.coerceAtLeast(0)
    val safeScrollValuePx: Int get() = scrollValuePx.coerceAtLeast(0)
}

/** Immutable UI state published by [WorkspaceInspectorStore]. */
data class WorkspaceInspectorUiState(
    val isInspectorOpen: Boolean = false,
    val selectedTab: WorkspaceInspectorTab = WorkspaceInspectorTab.INFO,
    val primaryRatio: Double = WorkspaceSplitLayoutCalculator.TABLET_LANDSCAPE_DEFAULT_PRIMARY_RATIO,
    val activeDeviceClass: WorkspaceDeviceClass = WorkspaceDeviceClass.TABLET_LANDSCAPE,
    /** Incremented when an adjacent chat turn completes (`isStreaming`: true -> false) while open. */
    val diffAutoRefreshToken: Int = 0,
    /** Strictly memory-only requested relative file path to focus in the Changes (Diff) tab (`PA-453`). */
    val pendingDiffFilePath: String? = null,
    val pendingDiffFileSelectionToken: Long = 0L,
    /** Strictly memory-only requested relative file path to open in the Files (Code Reader) tab (`PA-453`). */
    val pendingCodeFilePath: String? = null,
    val pendingCodeFileSelectionToken: Long = 0L,
    /** Strictly memory-only paired shell attachment for the Terminal inspector tab. */
    val pairedTerminal: WorkspacePairedTerminalBinding? = null,
    val isStartingPairedTerminal: Boolean = false,
    val pairedTerminalError: String? = null,
    val isPairedTerminalFocused: Boolean = false,
    val isInspectorTextInputFocused: Boolean = false,
    val activeScope: WorkspaceInspectorScope = WorkspaceInspectorScope.EMPTY,
    val generation: Long = 0L,
    val isLocked: Boolean = false,
    val isAuthenticated: Boolean = true,
    val wipedBySecurityBoundary: Boolean = false,
)

/**
 * Thread-safe, strictly memory-only per-window coordinator managing inspector visibility,
 * active tab, clamped split ratio, turn-completion auto-refresh triggers, generation/scope
 * wipe guards, and paired PTY terminal attachment (`PA-413`, mirroring iOS PA-401).
 *
 * Privacy & security invariants:
 * - Persists ONLY non-secret [WorkspaceInspectorTab] and `primaryRatio` per [WorkspaceDeviceClass].
 * - All scope, paired terminal, error, and refresh states live strictly in RAM and are wiped
 *   immediately on App Lock, logout, server switch, or server deletion.
 * - Monotonic [generation] increments on every scope/server change, wipe, lock, logout, or clear
 *   so in-flight async responses can never leak across sessions, hosts, or servers.
 */
class WorkspaceInspectorStore(
    private val preferences: WorkspaceSplitPreferenceStore = InMemoryWorkspaceSplitPreferenceStore(),
    initialDeviceClass: WorkspaceDeviceClass = WorkspaceDeviceClass.TABLET_LANDSCAPE,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private var generation: Long = 0L
    private var isLocked: Boolean = initialLocked
    private var isAuthenticated: Boolean = true
    private val pendingActionQueue = WorkspaceInspectorPendingActionQueue<WorkspaceInspectorDeferredAction>()
    private val scrollPositionsByTab = HashMap<WorkspaceInspectorTab, WorkspaceInspectorScrollPosition>()
    private var scrollScopeId: String? = null

    val hasPendingSheetAction: Boolean
        get() = pendingActionQueue.hasPendingAction

    /** Invoked (outside [lock]) whenever paired terminal binding or session scope is wiped. */
    @Volatile
    var onPairedTerminalWiped: (() -> Unit)? = null

    /** Invoked (outside [lock]) whenever a server/host/session scope reset or security wipe runs. */
    @Volatile
    var onSessionScopeWiped: (() -> Unit)? = null

    private val _state = MutableStateFlow(
        WorkspaceInspectorUiState(
            isInspectorOpen = false,
            selectedTab = preferences.loadTab(initialDeviceClass),
            primaryRatio = preferences.loadPrimaryRatio(initialDeviceClass),
            activeDeviceClass = initialDeviceClass,
            generation = 0L,
            isLocked = initialLocked,
            isAuthenticated = true,
        ),
    )
    val state: StateFlow<WorkspaceInspectorUiState> = _state.asStateFlow()

    val currentState: WorkspaceInspectorUiState
        get() = _state.value

    fun updateDeviceClass(deviceClass: WorkspaceDeviceClass) {
        synchronized(lock) {
            val cur = _state.value
            if (cur.activeDeviceClass == deviceClass) return
            // Rotating with the inspector open preserves the active tab (`PA-453`);
            // only reload per-device-class preferred tab when the inspector is closed.
            _state.value = cur.copy(
                activeDeviceClass = deviceClass,
                selectedTab = if (cur.isInspectorOpen) cur.selectedTab else preferences.loadTab(deviceClass),
                primaryRatio = preferences.loadPrimaryRatio(deviceClass),
            )
        }
    }

    /**
     * Synchronizes the active `(profileId, hostId, sessionId, sessionKind, cwd)` scope.
     *
     * - Switching `profileId` (server switch) performs a full wipe (closing the inspector,
     *   clearing paired terminal & errors, bumping `generation`, resetting refresh counter).
     * - Switching `hostId`, `sessionId`, or `sessionKind` bumps `generation`, resets paired
     *   terminal, clears errors & refresh counter, and notifies [onSessionScopeWiped].
     * - Updating only `cwd` for the same session keeps the session open, clearing the paired
     *   terminal only if it points at a different non-empty `cwd`.
     *
     * Returns `true` if a server/host/session reset occurred.
     */
    fun updateScope(
        profileId: String?,
        hostId: String?,
        sessionId: String?,
        sessionKind: DiffViewerTargetKind?,
        cwd: String?,
    ): Boolean {
        val nextScope = WorkspaceInspectorScope(
            profileId = profileId?.trim()?.ifEmpty { null },
            hostId = hostId?.trim()?.ifEmpty { null },
            sessionId = sessionId?.trim()?.ifEmpty { null },
            sessionKind = sessionKind,
            cwd = cwd?.trim()?.ifEmpty { null },
        )
        var didWipeSession = false
        var didWipeTerminal = false

        synchronized(lock) {
            val cur = _state.value
            val prevScope = cur.activeScope
            if (prevScope == nextScope) return false

            val hadProfile = prevScope.profileId != null
            val profileChanged = prevScope.profileId != nextScope.profileId
            val sessionChanged = !prevScope.hasSameSessionIdentity(nextScope)

            if (profileChanged && hadProfile) {
                generation += 1L
                didWipeSession = true
                didWipeTerminal = true
                pendingActionQueue.wipe()
                scrollPositionsByTab.clear()
                scrollScopeId = null
                _state.value = cur.copy(
                    isInspectorOpen = false,
                    diffAutoRefreshToken = 0,
                    pendingDiffFilePath = null,
                    pendingCodeFilePath = null,
                    pairedTerminal = null,
                    isStartingPairedTerminal = false,
                    pairedTerminalError = null,
                    isPairedTerminalFocused = false,
                    isInspectorTextInputFocused = false,
                    activeScope = nextScope,
                    generation = generation,
                    wipedBySecurityBoundary = false,
                )
            } else if (sessionChanged) {
                val hadSession = prevScope.sessionId != null || prevScope.hostId != null || hadProfile
                if (hadSession) {
                    generation += 1L
                    didWipeSession = true
                    didWipeTerminal = true
                    scrollPositionsByTab.clear()
                    scrollScopeId = null
                }
                _state.value = cur.copy(
                    diffAutoRefreshToken = 0,
                    pendingDiffFilePath = null,
                    pendingCodeFilePath = null,
                    pairedTerminal = null,
                    isStartingPairedTerminal = false,
                    pairedTerminalError = null,
                    isPairedTerminalFocused = false,
                    isInspectorTextInputFocused = false,
                    activeScope = nextScope,
                    generation = generation,
                    wipedBySecurityBoundary = false,
                )
            } else {
                // Only cwd hydrated/changed for the same session.
                val bound = cur.pairedTerminal
                val keepBound = bound != null &&
                    (nextScope.cwd == null || bound.cwd == nextScope.cwd)
                if (bound != null && !keepBound) {
                    didWipeTerminal = true
                }
                _state.value = cur.copy(
                    pairedTerminal = if (keepBound) bound else null,
                    pairedTerminalError = if (keepBound) cur.pairedTerminalError else null,
                    isPairedTerminalFocused = if (keepBound) cur.isPairedTerminalFocused else false,
                    activeScope = nextScope,
                )
            }
        }

        if (didWipeTerminal) {
            onPairedTerminalWiped?.invoke()
        }
        if (didWipeSession) {
            onSessionScopeWiped?.invoke()
        }
        return didWipeSession
    }

    /** Captures a fresh generation token bound to the current scope for an async inspector task. */
    fun beginAsyncToken(
        profileId: String?,
        hostId: String?,
        sessionId: String?,
        sessionKind: DiffViewerTargetKind?,
    ): WorkspaceInspectorGenerationToken? = synchronized(lock) {
        if (isLocked || !isAuthenticated) return null
        val cur = _state.value
        val scope = cur.activeScope
        val normProfile = profileId?.trim()?.ifEmpty { null }
        val normHost = hostId?.trim()?.ifEmpty { null }
        val normSession = sessionId?.trim()?.ifEmpty { null }
        if (scope.profileId != normProfile ||
            scope.hostId != normHost ||
            scope.sessionId != normSession ||
            scope.sessionKind != sessionKind
        ) {
            return null
        }
        generation += 1L
        _state.value = cur.copy(generation = generation)
        WorkspaceInspectorGenerationToken(generation = generation, scope = scope)
    }

    /** Returns `true` strictly when [token] still matches generation, scope, and unlocked/auth state. */
    fun isTokenCurrent(token: WorkspaceInspectorGenerationToken): Boolean = synchronized(lock) {
        !isLocked &&
            isAuthenticated &&
            generation == token.generation &&
            _state.value.activeScope.hasSameSessionIdentity(token.scope)
    }

    fun setLocked(locked: Boolean) {
        val shouldNotify = synchronized(lock) {
            val changed = isLocked != locked
            isLocked = locked
            if (locked) {
                clearTransientLocked(wipedBySecurityBoundary = true, resetScope = true)
                true
            } else {
                if (changed || _state.value.isLocked) {
                    _state.value = _state.value.copy(
                        isLocked = false,
                        wipedBySecurityBoundary = false,
                    )
                }
                false
            }
        }
        if (shouldNotify) {
            onPairedTerminalWiped?.invoke()
            onSessionScopeWiped?.invoke()
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        val shouldNotify = synchronized(lock) {
            isAuthenticated = authenticated
            if (!authenticated) {
                clearTransientLocked(wipedBySecurityBoundary = true, resetScope = true)
                true
            } else {
                _state.value = _state.value.copy(
                    isAuthenticated = true,
                    wipedBySecurityBoundary = false,
                )
                false
            }
        }
        if (shouldNotify) {
            onPairedTerminalWiped?.invoke()
            onSessionScopeWiped?.invoke()
        }
    }

    fun handleServerSwitched() {
        clearTransientState(wipedBySecurityBoundary = true, resetScope = true)
    }

    fun handleServerDeleted() {
        clearTransientState(wipedBySecurityBoundary = true, resetScope = true)
    }

    fun toggleInspector(isLockedOverride: Boolean? = null): Boolean {
        var didWipe = false
        val opened = synchronized(lock) {
            val lockedNow = isLockedOverride ?: isLocked
            if (!AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = lockedNow) ||
                !isAuthenticated
            ) {
                clearTransientLocked(wipedBySecurityBoundary = true, resetScope = true)
                didWipe = true
                false
            } else {
                val cur = _state.value
                val next = !cur.isInspectorOpen
                pendingActionQueue.wipe()
                _state.value = cur.copy(
                    isInspectorOpen = next,
                    isPairedTerminalFocused = if (next) cur.isPairedTerminalFocused else false,
                    isInspectorTextInputFocused = if (next) cur.isInspectorTextInputFocused else false,
                    wipedBySecurityBoundary = false,
                )
                next
            }
        }
        if (didWipe) {
            onPairedTerminalWiped?.invoke()
            onSessionScopeWiped?.invoke()
        }
        return opened
    }

    fun openInspector(tab: WorkspaceInspectorTab? = null, isLockedOverride: Boolean? = null) {
        var didWipe = false
        synchronized(lock) {
            val lockedNow = isLockedOverride ?: isLocked
            if (!AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = lockedNow) ||
                !isAuthenticated
            ) {
                clearTransientLocked(wipedBySecurityBoundary = true, resetScope = true)
                didWipe = true
                return@synchronized
            }
            val cur = _state.value
            val nextTab = tab ?: cur.selectedTab
            pendingActionQueue.wipe()
            if (tab != null) {
                preferences.saveTab(tab, cur.activeDeviceClass)
            }
            _state.value = cur.copy(
                isInspectorOpen = true,
                selectedTab = nextTab,
                wipedBySecurityBoundary = false,
            )
        }
        if (didWipe) {
            onPairedTerminalWiped?.invoke()
            onSessionScopeWiped?.invoke()
        }
    }

    /** Opens the inspector directly to Changes (`DIFF`) focused on [relativePath] (`PA-453`). */
    fun openDiffFile(relativePath: String, isLockedOverride: Boolean? = null) {
        val cleaned = relativePath.trim().replace('\\', '/')
        if (cleaned.isEmpty()) {
            openInspector(tab = WorkspaceInspectorTab.DIFF, isLockedOverride = isLockedOverride)
            return
        }
        var didWipe = false
        synchronized(lock) {
            val lockedNow = isLockedOverride ?: isLocked
            if (!AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = lockedNow) ||
                !isAuthenticated
            ) {
                clearTransientLocked(wipedBySecurityBoundary = true, resetScope = true)
                didWipe = true
                return@synchronized
            }
            val cur = _state.value
            pendingActionQueue.wipe()
            preferences.saveTab(WorkspaceInspectorTab.DIFF, cur.activeDeviceClass)
            _state.value = cur.copy(
                isInspectorOpen = true,
                selectedTab = WorkspaceInspectorTab.DIFF,
                pendingDiffFilePath = cleaned,
                pendingDiffFileSelectionToken = cur.pendingDiffFileSelectionToken + 1L,
                diffAutoRefreshToken = cur.diffAutoRefreshToken + 1,
                wipedBySecurityBoundary = false,
            )
        }
        if (didWipe) {
            onPairedTerminalWiped?.invoke()
            onSessionScopeWiped?.invoke()
        }
    }

    /** Opens the inspector directly to Files (`CODE`) focused on [relativePath] (`PA-453`). */
    fun openCodeFile(relativePath: String, isLockedOverride: Boolean? = null) {
        val cleaned = relativePath.trim().replace('\\', '/')
        if (cleaned.isEmpty()) {
            openInspector(tab = WorkspaceInspectorTab.CODE, isLockedOverride = isLockedOverride)
            return
        }
        var didWipe = false
        synchronized(lock) {
            val lockedNow = isLockedOverride ?: isLocked
            if (!AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = lockedNow) ||
                !isAuthenticated
            ) {
                clearTransientLocked(wipedBySecurityBoundary = true, resetScope = true)
                didWipe = true
                return@synchronized
            }
            val cur = _state.value
            pendingActionQueue.wipe()
            preferences.saveTab(WorkspaceInspectorTab.CODE, cur.activeDeviceClass)
            _state.value = cur.copy(
                isInspectorOpen = true,
                selectedTab = WorkspaceInspectorTab.CODE,
                pendingCodeFilePath = cleaned,
                pendingCodeFileSelectionToken = cur.pendingCodeFileSelectionToken + 1L,
                wipedBySecurityBoundary = false,
            )
        }
        if (didWipe) {
            onPairedTerminalWiped?.invoke()
            onSessionScopeWiped?.invoke()
        }
    }

    fun closeInspector() {
        synchronized(lock) {
            pendingActionQueue.wipe()
            val cur = _state.value
            if (!cur.isInspectorOpen && !cur.isPairedTerminalFocused && !cur.isInspectorTextInputFocused) return
            _state.value = cur.copy(
                isInspectorOpen = false,
                isPairedTerminalFocused = false,
                isInspectorTextInputFocused = false,
            )
        }
    }

    /** Queues a sheet-triggered inspector action and dismisses the sheet cleanly (`PA-453`). */
    fun requestDeferredActionFromSheet(
        action: WorkspaceInspectorDeferredAction,
        profileId: String,
        isLockedOverride: Boolean? = null,
        isAuthenticatedOverride: Boolean? = null,
    ): Boolean {
        var didWipe = false
        val queued = synchronized(lock) {
            val lockedNow = isLockedOverride ?: isLocked
            val authNow = isAuthenticatedOverride ?: isAuthenticated
            if (!AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = lockedNow) || !authNow) {
                clearTransientLocked(wipedBySecurityBoundary = true, resetScope = true)
                didWipe = true
                return@synchronized false
            }
            val cur = _state.value
            if (!cur.isInspectorOpen) return@synchronized false
            val ok = pendingActionQueue.enqueue(
                action = action,
                profileId = profileId,
                isLocked = lockedNow,
                isAuthenticated = authNow,
            )
            if (!ok) {
                clearTransientLocked(wipedBySecurityBoundary = true, resetScope = true)
                didWipe = true
                return@synchronized false
            }
            _state.value = cur.copy(
                isInspectorOpen = false,
                isPairedTerminalFocused = false,
                isInspectorTextInputFocused = false,
            )
            true
        }
        if (didWipe) {
            onPairedTerminalWiped?.invoke()
            onSessionScopeWiped?.invoke()
        }
        return queued
    }

    fun takePendingActionOnSheetDismiss(
        activeProfileId: String?,
        isLockedOverride: Boolean? = null,
        isAuthenticatedOverride: Boolean? = null,
    ): WorkspaceInspectorPendingActionTicket<WorkspaceInspectorDeferredAction>? = synchronized(lock) {
        pendingActionQueue.takeOnDismiss(
            isLocked = isLockedOverride ?: isLocked,
            isAuthenticated = isAuthenticatedOverride ?: isAuthenticated,
            activeProfileId = activeProfileId,
        )
    }

    fun shouldExecuteDeferredAction(
        ticket: WorkspaceInspectorPendingActionTicket<WorkspaceInspectorDeferredAction>,
        activeProfileId: String?,
        isLockedOverride: Boolean? = null,
        isAuthenticatedOverride: Boolean? = null,
    ): Boolean = synchronized(lock) {
        pendingActionQueue.shouldExecute(
            ticket = ticket,
            isLocked = isLockedOverride ?: isLocked,
            isAuthenticated = isAuthenticatedOverride ?: isAuthenticated,
            activeProfileId = activeProfileId,
        )
    }

    fun clearPendingAction() {
        pendingActionQueue.wipe()
    }

    /** Saves a tab's scroll position strictly in RAM for docked <-> sheet rotations (`PA-453`). */
    fun saveScrollPosition(
        tab: WorkspaceInspectorTab,
        scopeId: String,
        position: WorkspaceInspectorScrollPosition,
    ) = synchronized(lock) {
        if (isLocked || !isAuthenticated || scopeId.isBlank()) return@synchronized
        if (scrollScopeId != scopeId) {
            scrollPositionsByTab.clear()
            scrollScopeId = scopeId
        }
        scrollPositionsByTab[tab] = WorkspaceInspectorScrollPosition(
            firstVisibleItemIndex = position.safeIndex,
            firstVisibleItemScrollOffset = position.safeOffset,
            scrollValuePx = position.safeScrollValuePx,
        )
    }

    fun scrollPosition(
        tab: WorkspaceInspectorTab,
        scopeId: String,
    ): WorkspaceInspectorScrollPosition? = synchronized(lock) {
        if (isLocked || !isAuthenticated || scrollScopeId != scopeId) null else scrollPositionsByTab[tab]
    }

    fun clearScrollPositions() = synchronized(lock) {
        scrollPositionsByTab.clear()
        scrollScopeId = null
    }

    fun resetPrimaryRatio(persist: Boolean = true) {
        val defaultRatio = synchronized(lock) {
            WorkspaceSplitLayoutCalculator.defaultPrimaryRatio(_state.value.activeDeviceClass)
        }
        setPrimaryRatio(defaultRatio, persist = persist)
    }

    fun adjustInspectorWidth(
        direction: WorkspaceSplitLayoutCalculator.InspectorWidthAdjustmentDirection,
        totalWidthDp: Double,
        stepWidthDp: Double = WorkspaceSplitLayoutCalculator.DEFAULT_ACCESSIBILITY_STEP_WIDTH_DP,
        dividerWidthDp: Double = WorkspaceSplitLayoutCalculator.DEFAULT_DIVIDER_WIDTH_DP,
        persist: Boolean = true,
    ) {
        val next = WorkspaceSplitLayoutCalculator.steppedRatio(
            currentRatio = currentState.primaryRatio,
            direction = direction,
            stepWidthDp = stepWidthDp,
            totalWidthDp = totalWidthDp,
            dividerWidthDp = dividerWidthDp,
        )
        setPrimaryRatio(next, persist = persist)
    }

    fun selectTab(tab: WorkspaceInspectorTab) {
        synchronized(lock) {
            val cur = _state.value
            preferences.saveTab(tab, cur.activeDeviceClass)
            _state.value = cur.copy(
                selectedTab = tab,
                isPairedTerminalFocused = if (tab == WorkspaceInspectorTab.TERMINAL) cur.isPairedTerminalFocused else false,
                isInspectorTextInputFocused = if (tab == WorkspaceInspectorTab.CODE) cur.isInspectorTextInputFocused else false,
            )
        }
    }

    fun setPairedTerminalFocused(focused: Boolean) {
        synchronized(lock) {
            val cur = _state.value
            val effective = focused && !isLocked && isAuthenticated && cur.isInspectorOpen && cur.pairedTerminal != null
            if (cur.isPairedTerminalFocused == effective) return
            _state.value = cur.copy(
                isPairedTerminalFocused = effective,
                isInspectorTextInputFocused = if (effective) false else cur.isInspectorTextInputFocused,
            )
        }
    }

    fun setInspectorTextInputFocused(focused: Boolean) {
        synchronized(lock) {
            val cur = _state.value
            val effective = focused && !isLocked && isAuthenticated && cur.isInspectorOpen
            if (cur.isInspectorTextInputFocused == effective) return
            _state.value = cur.copy(
                isInspectorTextInputFocused = effective,
                isPairedTerminalFocused = if (effective) false else cur.isPairedTerminalFocused,
            )
        }
    }

    fun setPrimaryRatio(ratio: Double, persist: Boolean = true) {
        val clamped = WorkspaceSplitLayoutCalculator.clampRatio(ratio)
        synchronized(lock) {
            val cur = _state.value
            if (persist) {
                preferences.savePrimaryRatio(clamped, cur.activeDeviceClass)
            }
            if (abs(cur.primaryRatio - clamped) < 0.0001 && !persist) return
            _state.value = cur.copy(primaryRatio = clamped)
        }
    }

    /**
     * Called when the adjacent `NativeChatScreen` completes a streaming turn (`true -> false`).
     * Bumps `diffAutoRefreshToken` so the embedded Git Diff pane automatically refreshes when open.
     */
    fun notifyAdjacentTurnCompleted(isLockedOverride: Boolean? = null) {
        synchronized(lock) {
            val lockedNow = isLockedOverride ?: isLocked
            val cur = _state.value
            if (lockedNow || !isAuthenticated || !cur.isInspectorOpen) return
            _state.value = cur.copy(diffAutoRefreshToken = cur.diffAutoRefreshToken + 1)
        }
    }

    fun bindPairedTerminal(binding: WorkspacePairedTerminalBinding?) {
        var didWipe = false
        synchronized(lock) {
            val cur = _state.value
            if (isLocked || !isAuthenticated) {
                if (cur.pairedTerminal != null) didWipe = true
                _state.value = cur.copy(pairedTerminal = null, pairedTerminalError = null)
                return@synchronized
            }
            if (binding == null && cur.pairedTerminal != null) {
                didWipe = true
            }
            _state.value = cur.copy(
                pairedTerminal = binding,
                pairedTerminalError = if (binding != null) null else cur.pairedTerminalError,
                isPairedTerminalFocused = if (binding == null) false else cur.isPairedTerminalFocused,
            )
        }
        if (didWipe) {
            onPairedTerminalWiped?.invoke()
        }
    }

    fun clearPairedTerminal() {
        var didWipe = false
        synchronized(lock) {
            val cur = _state.value
            if (cur.pairedTerminal != null || cur.isStartingPairedTerminal) {
                generation += 1L
                didWipe = true
            }
            _state.value = cur.copy(
                pairedTerminal = null,
                isStartingPairedTerminal = false,
                pairedTerminalError = null,
                isPairedTerminalFocused = false,
                generation = generation,
            )
        }
        if (didWipe) {
            onPairedTerminalWiped?.invoke()
        }
    }

    /**
     * Launches a fresh PTY shell in [cwd] (strictly `skipPermissions = false`) via the existing
     * [NativeSessionLauncherService] and binds it to the Terminal inspector tab.
     *
     * Guarded by a monotonic generation + scope snapshot so late responses arriving after a
     * server switch, host switch, session switch, logout, or App Lock are strictly discarded.
     */
    suspend fun launchPairedShell(
        profile: ServerProfile,
        hostId: String?,
        cwd: String,
        launcher: NativeSessionLauncherService,
        onCancelOrphanedSession: (suspend (profile: ServerProfile, hostId: String?, sessionId: String) -> Unit)? = null,
    ): WorkspacePairedTerminalBinding? {
        val trimmedCwd = cwd.trim()
        val capturedGen: Long
        val capturedScope: WorkspaceInspectorScope
        var wipedOnEntry = false

        val canProceed = synchronized(lock) {
            if (!AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = isLocked) ||
                !AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked = isLocked) ||
                !isAuthenticated
            ) {
                clearTransientLocked(wipedBySecurityBoundary = true, resetScope = true)
                wipedOnEntry = true
                capturedGen = generation
                capturedScope = WorkspaceInspectorScope.EMPTY
                false
            } else if (trimmedCwd.isEmpty()) {
                _state.value = _state.value.copy(
                    pairedTerminalError = "Workspace directory is unavailable for this session.",
                    isStartingPairedTerminal = false,
                )
                capturedGen = generation
                capturedScope = _state.value.activeScope
                false
            } else {
                val cur = _state.value
                val normalizedHost = hostId?.trim()?.ifEmpty { null }
                val effectiveScope = if (cur.activeScope.profileId == null) {
                    cur.activeScope.copy(
                        profileId = profile.id,
                        hostId = normalizedHost,
                        cwd = trimmedCwd,
                    )
                } else {
                    cur.activeScope
                }
                if (effectiveScope.profileId != profile.id || effectiveScope.hostId != normalizedHost) {
                    capturedGen = generation
                    capturedScope = effectiveScope
                    false
                } else {
                    generation += 1L
                    capturedGen = generation
                    capturedScope = effectiveScope
                    _state.value = cur.copy(
                        activeScope = effectiveScope,
                        isStartingPairedTerminal = true,
                        pairedTerminalError = null,
                        generation = generation,
                    )
                    true
                }
            }
        }
        if (wipedOnEntry) {
            onPairedTerminalWiped?.invoke()
            onSessionScopeWiped?.invoke()
        }
        if (!canProceed) return null

        val draft = NativeCodingSessionLaunchDraft(
            hostId = capturedScope.hostId,
            agent = "shell",
            cwd = trimmedCwd,
            transport = FleetSessionTransport.TERMINAL,
            skipPermissions = false,
            worktreeMode = NativeLaunchWorktreeMode.MAIN,
        )
        val shellOption = NativeLaunchAgentOption(
            id = "shell",
            displayName = "Shell",
            description = "Interactive PTY shell",
            available = true,
            transports = listOf(FleetSessionTransport.TERMINAL),
            defaultTransport = FleetSessionTransport.TERMINAL,
            supportsSkipPermissions = false,
            forcesSkipPermissions = false,
        )

        return try {
            val created = launcher.launchCodingSession(
                profile = profile,
                draft = draft,
                agentOption = shellOption,
            )
            var shouldCancelOrphaned = false
            val bound: WorkspacePairedTerminalBinding? = synchronized(lock) {
                val cur = _state.value
                if (generation != capturedGen ||
                    isLocked ||
                    !isAuthenticated ||
                    !cur.activeScope.hasSameSessionIdentity(capturedScope)
                ) {
                    // Only attempt best-effort server cleanup if still unlocked & authenticated
                    // (App Lock & logout strictly forbid initiating follow-up network traffic).
                    shouldCancelOrphaned = !isLocked && isAuthenticated
                    null
                } else {
                    val binding = WorkspacePairedTerminalBinding(
                        sessionId = created.id,
                        hostId = created.hostId,
                        cwd = created.cwd?.ifBlank { null } ?: trimmedCwd,
                        title = created.title.ifBlank { "Shell" },
                        adopted = created.adopted,
                        skipPermissionsEnabled = created.skipPermissionsEnabled,
                    )
                    _state.value = cur.copy(
                        pairedTerminal = binding,
                        isStartingPairedTerminal = false,
                        pairedTerminalError = null,
                    )
                    binding
                }
            }
            if (bound == null && shouldCancelOrphaned && onCancelOrphanedSession != null) {
                withContext(NonCancellable) {
                    try {
                        onCancelOrphanedSession(
                            profile,
                            created.hostId ?: capturedScope.hostId,
                            created.id,
                        )
                    } catch (_: Exception) {
                        // Best-effort cleanup of orphaned paired shell.
                    }
                }
            }
            bound
        } catch (ce: CancellationException) {
            synchronized(lock) {
                val cur = _state.value
                if (generation == capturedGen) {
                    _state.value = cur.copy(isStartingPairedTerminal = false)
                }
            }
            throw ce
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (generation != capturedGen ||
                    isLocked ||
                    !isAuthenticated ||
                    !cur.activeScope.hasSameSessionIdentity(capturedScope)
                ) {
                    return null
                }
                val msg = (err as? NativeSessionLauncherError)?.userMessage
                    ?: err.message?.ifBlank { null }
                    ?: "Could not start paired shell."
                _state.value = cur.copy(
                    isStartingPairedTerminal = false,
                    pairedTerminalError = msg,
                )
            }
            null
        }
    }

    /**
     * Immediately closes the inspector and wipes all session-scoped transient state
     * (paired terminal binding, errors, refresh counters, and optionally active scope).
     * Preserves non-secret UI layout preferences only.
     */
    fun clearTransientState(
        wipedBySecurityBoundary: Boolean = false,
        resetScope: Boolean = false,
    ) {
        synchronized(lock) {
            clearTransientLocked(
                wipedBySecurityBoundary = wipedBySecurityBoundary,
                resetScope = resetScope,
            )
        }
        onPairedTerminalWiped?.invoke()
        onSessionScopeWiped?.invoke()
    }

    private fun clearTransientLocked(
        wipedBySecurityBoundary: Boolean,
        resetScope: Boolean,
    ) {
        generation += 1L
        pendingActionQueue.wipe()
        scrollPositionsByTab.clear()
        scrollScopeId = null
        val cur = _state.value
        _state.value = cur.copy(
            isInspectorOpen = false,
            diffAutoRefreshToken = 0,
            pendingDiffFilePath = null,
            pendingCodeFilePath = null,
            pairedTerminal = null,
            isStartingPairedTerminal = false,
            pairedTerminalError = null,
            isPairedTerminalFocused = false,
            isInspectorTextInputFocused = false,
            activeScope = if (resetScope) WorkspaceInspectorScope.EMPTY else cur.activeScope,
            generation = generation,
            isLocked = isLocked,
            isAuthenticated = isAuthenticated,
            wipedBySecurityBoundary = wipedBySecurityBoundary,
        )
    }
}

/**
 * Isolated per-window bundle of workspace inspector stores issued by
 * [WorkspaceInspectorStoreRegistry] so sibling multi-window instances (and a primary
 * `NativeTerminalScreen` beside an embedded paired PTY shell) never collide or leak state.
 */
class WorkspaceInspectorWindowHandle(
    val ownerId: String,
    val inspectorStore: WorkspaceInspectorStore,
    val fileBrowserStore: NativeFileBrowserStore,
    val pairedTerminalStore: NativeTerminalStore,
) {
    init {
        inspectorStore.onPairedTerminalWiped = {
            pairedTerminalStore.disconnectAndWipe()
        }
        inspectorStore.onSessionScopeWiped = {
            fileBrowserStore.clearAll()
        }
    }

    fun wipeAll() {
        inspectorStore.clearTransientState(wipedBySecurityBoundary = true, resetScope = true)
        pairedTerminalStore.disconnectAndWipe()
        fileBrowserStore.clearAll()
    }
}

/**
 * Process-scoped registry (mirroring [DiffViewerStoreRegistry]) issuing isolated per-window
 * [WorkspaceInspectorWindowHandle]s and fanning out security-boundary wipes (App Lock, logout,
 * server switch, server deletion) to every open window simultaneously (`PA-413`).
 */
class WorkspaceInspectorStoreRegistry(
    private val preferences: WorkspaceSplitPreferenceStore = InMemoryWorkspaceSplitPreferenceStore(),
    private val fileBrowserStoreFactory: (initialLocked: Boolean) -> NativeFileBrowserStore,
    private val pairedTerminalStoreFactory: (initialLocked: Boolean) -> NativeTerminalStore,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val handles = LinkedHashMap<String, WorkspaceInspectorWindowHandle>()

    @Volatile
    private var isLocked: Boolean = initialLocked

    @Volatile
    private var isAuthenticated: Boolean = true

    val activeWindowCount: Int
        get() = synchronized(lock) { handles.size }

    val locked: Boolean
        get() = isLocked

    fun acquireHandle(ownerId: String = "inspector-${UUID.randomUUID()}"): WorkspaceInspectorWindowHandle {
        val replaced: WorkspaceInspectorWindowHandle?
        val created = synchronized(lock) {
            val fresh = WorkspaceInspectorWindowHandle(
                ownerId = ownerId,
                inspectorStore = WorkspaceInspectorStore(
                    preferences = preferences,
                    initialLocked = isLocked,
                ).also { it.setAuthenticated(isAuthenticated) },
                fileBrowserStore = fileBrowserStoreFactory(isLocked).also {
                    it.setAuthenticated(isAuthenticated)
                },
                pairedTerminalStore = pairedTerminalStoreFactory(isLocked).also {
                    it.setAuthenticated(isAuthenticated)
                },
            )
            replaced = handles.put(ownerId, fresh)
            fresh
        }
        replaced?.wipeAll()
        return created
    }

    fun getHandle(ownerId: String): WorkspaceInspectorWindowHandle? =
        synchronized(lock) { handles[ownerId] }

    fun releaseHandle(ownerId: String) {
        val removed = synchronized(lock) { handles.remove(ownerId) }
        removed?.wipeAll()
    }

    fun setLocked(locked: Boolean) {
        val snapshot = synchronized(lock) {
            isLocked = locked
            handles.values.toList()
        }
        for (handle in snapshot) {
            handle.inspectorStore.setLocked(locked)
            handle.fileBrowserStore.setLocked(locked)
            handle.pairedTerminalStore.setLocked(locked)
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        val snapshot = synchronized(lock) {
            isAuthenticated = authenticated
            handles.values.toList()
        }
        for (handle in snapshot) {
            handle.inspectorStore.setAuthenticated(authenticated)
            handle.fileBrowserStore.setAuthenticated(authenticated)
            handle.pairedTerminalStore.setAuthenticated(authenticated)
        }
    }

    fun handleLogout() {
        setAuthenticated(false)
    }

    fun handleServerSwitched() {
        val snapshot = synchronized(lock) { handles.values.toList() }
        for (handle in snapshot) {
            handle.inspectorStore.handleServerSwitched()
            handle.fileBrowserStore.handleServerSwitched()
            handle.pairedTerminalStore.handleServerSwitched()
        }
    }

    fun handleServerDeleted() {
        val snapshot = synchronized(lock) { handles.values.toList() }
        for (handle in snapshot) {
            handle.inspectorStore.handleServerDeleted()
            handle.fileBrowserStore.handleServerDeleted()
            handle.pairedTerminalStore.handleServerDeleted()
        }
    }

    fun recordNetworkReachability(isOnline: Boolean) {
        val snapshot = synchronized(lock) { handles.values.toList() }
        for (handle in snapshot) {
            handle.pairedTerminalStore.recordNetworkReachability(isOnline)
        }
    }
}
