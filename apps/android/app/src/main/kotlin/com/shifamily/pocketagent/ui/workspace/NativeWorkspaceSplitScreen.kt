package com.shifamily.pocketagent.ui.workspace

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowForward
import androidx.compose.material.icons.automirrored.rounded.ViewSidebar
import androidx.compose.material.icons.rounded.AccountTree
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerAskAgentDeliveryOutcome
import com.shifamily.pocketagent.core.DiffViewerAskAgentPayload
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerStore
import com.shifamily.pocketagent.core.DiffViewerTab
import com.shifamily.pocketagent.core.DiffViewerTargetKind
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.FleetSessionItem
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeSessionLauncherService
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.core.WorkspaceDeviceClass
import com.shifamily.pocketagent.core.WorkspaceInspectorDeferredAction
import com.shifamily.pocketagent.core.WorkspaceInspectorScrollPosition
import com.shifamily.pocketagent.core.WorkspaceInspectorTab
import com.shifamily.pocketagent.core.WorkspaceInspectorWindowHandle
import com.shifamily.pocketagent.core.WorkspacePairedTerminalBinding
import com.shifamily.pocketagent.core.WorkspaceSplitLayoutCalculator
import com.shifamily.pocketagent.core.WorkspaceSplitLayoutCalculator.InspectorWidthAdjustmentDirection
import com.shifamily.pocketagent.core.WorkspaceSplitPresentationMode
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.ui.code.NativeCodeReaderScreen
import com.shifamily.pocketagent.ui.diff.NativeDiffViewerScreen
import com.shifamily.pocketagent.ui.terminal.NativeTerminalScreen
import com.shifamily.pocketagent.ui.terminal.NativeTerminalTheme
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.yield
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Presentation style for [NativeWorkspaceSplitScreen]:
 * - [LEGACY_COMPACT]: Original PA-413 split behavior used by phones and narrow layouts.
 * - [WIDE_TABLET]: Redesigned 5-tab Mac/iPad-parity wide tablet inspector (`PA-453`) with
 *   `Info`, `Changes`, `Files`, `Artifacts`, `Terminal`, `1 dp` hairline seam + `48 dp`
 *   drag hit target, full-bounds drag shield over WebView/Terminal/Chat, double-tap width
 *   reset, TalkBack width actions, sheet-action queuing, and in-RAM scroll preservation.
 */
enum class WorkspaceSplitStyle {
    LEGACY_COMPACT,
    WIDE_TABLET,
}

/**
 * Context describing the primary coding session / planner chat / terminal / Full Web route
 * wrapped by [NativeWorkspaceSplitScreen] (`PA-413`, extended in `PA-453`).
 */
data class WorkspaceSplitContext(
    val primaryKind: PrimaryKind,
    val sessionId: String?,
    val hostId: String?,
    val title: String,
    val cwd: String?,
    val diffRequest: DiffViewerOpenRequest?,
    val fileBrowserRequest: FileBrowserOpenRequest?,
    val supportsArtifacts: Boolean,
) {
    enum class PrimaryKind {
        CHAT,
        TERMINAL,
        WEB,
    }

    val availableTabs: List<WorkspaceInspectorTab>
        get() = WorkspaceSplitLayoutCalculator.availableTabs(
            hasInfo = false,
            hasGitDiff = diffRequest?.kind == DiffViewerTargetKind.SESSION,
            hasWorkspaceFiles = fileBrowserRequest != null,
            hasPairedTerminalCwd = !cwd.isNullOrBlank(),
            hasArtifacts = supportsArtifacts && diffRequest != null,
        )

    /** Stable in-memory scope identifier for per-tab scroll restoration across rotation. */
    val scrollScopeId: String
        get() {
            val kindTag = when (primaryKind) {
                PrimaryKind.CHAT -> "chat"
                PrimaryKind.TERMINAL -> "term"
                PrimaryKind.WEB -> "web"
            }
            return "$kindTag:${hostId ?: "local"}:${sessionId ?: title}"
        }
}

/**
 * Docked side-by-side IDE Workspace Split Pane (`PA-413`, mirroring iOS PA-401).
 *
 * - Expanded widths (tablet, unfolded/book foldable, Samsung DeX / Android Desktop Mode)
 *   render a resizable side-by-side split pane with `primaryContent` (`NativeChatScreen` or
 *   `NativeTerminalScreen`) on the left and a tabbed Inspector (`Diff`, `Files`, `Terminal`,
 *   `Artifacts`) on the right. On foldables with a separating vertical hinge, the divider
 *   automatically aligns to the hinge bounds when both panes satisfy minimum widths.
 * - Compact phones, closed foldables, tabletop posture, and narrow windows cleanly collapse
 *   the inspector into a `ModalBottomSheet` with zero chrome overlap.
 * - Strictly memory-only; uses an isolated per-window [WorkspaceInspectorWindowHandle] and
 *   [diffStore], and is hidden and wiped immediately on App Lock.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NativeWorkspaceSplitScreen(
    windowHandle: WorkspaceInspectorWindowHandle,
    diffStore: DiffViewerStore,
    homeStore: NativeHomeStore,
    macroStore: TerminalMacroStore,
    keepAwakeManager: KeepAwakeManager,
    quickLookTempStaging: QuickLookTempStaging,
    cookieHeaderProvider: (Origin) -> String?,
    launcherService: NativeSessionLauncherService,
    profile: ServerProfile,
    context: WorkspaceSplitContext,
    layoutProfile: DeviceLayoutProfile,
    isDesktopOrFreeform: Boolean,
    isLocked: Boolean,
    style: WorkspaceSplitStyle = WorkspaceSplitStyle.LEGACY_COMPACT,
    isWideTabletLandscape: Boolean = false,
    widePresentationModeOverride: WorkspaceSplitPresentationMode? = null,
    isInspectorSupported: Boolean = true,
    reducedMotion: Boolean = false,
    infoTabContent: (@Composable (isSheet: Boolean, initialScrollPx: Int, onScrollPxChanged: (Int) -> Unit) -> Unit)? = null,
    onDockedInspectorInsetChanged: ((Int) -> Unit)? = null,
    onDockedPresentationChanged: ((Boolean) -> Unit)? = null,
    onPerformDeferredInspectorAction: ((WorkspaceInspectorDeferredAction) -> Unit)? = null,
    onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
    onOpenWorktreeManager: (hostId: String?, focusedCwd: String?) -> Unit,
    onOpenWebRoute: (hashRoute: String, reason: WebViewHandoffReason) -> Unit,
    onOpenMacroEditor: () -> Unit,
    onShowToast: (NativeToastPayload) -> Unit,
    onRequestCollapseOuterSidebar: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
    primaryContent: @Composable () -> Unit,
) {
    val inspectorStore = windowHandle.inspectorStore
    val fileBrowserStore = windowHandle.fileBrowserStore
    val pairedTerminalStore = windowHandle.pairedTerminalStore

    val inspectorState by inspectorStore.state.collectAsState()
    val homeState by homeStore.state.collectAsState()
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current

    val isWideStyle = style == WorkspaceSplitStyle.WIDE_TABLET
    val dividerLayoutWidthDp = if (isWideStyle) {
        WorkspaceSplitLayoutCalculator.WIDE_DIVIDER_WIDTH_DP
    } else {
        WorkspaceSplitLayoutCalculator.DEFAULT_DIVIDER_WIDTH_DP
    }

    var containerLeftInWindowDp by remember { mutableDoubleStateOf(0.0) }
    var lastContainerWidthDp by remember { mutableDoubleStateOf(0.0) }
    var awaitingSidebarCollapseForDock by remember { mutableStateOf(false) }
    var isDraggingDivider by remember { mutableStateOf(false) }
    var pairedTerminalFocusRequestToken by remember { mutableIntStateOf(0) }

    val availableTabs = remember(context, isWideStyle, infoTabContent != null) {
        if (isWideStyle) {
            WorkspaceInspectorTab.WIDE_TABS
        } else {
            val base = context.availableTabs
            if (infoTabContent != null && WorkspaceInspectorTab.INFO !in base) {
                listOf(WorkspaceInspectorTab.INFO) + base
            } else {
                base
            }
        }
    }
    val effectiveTab = remember(inspectorState.selectedTab, availableTabs) {
        WorkspaceSplitLayoutCalculator.resolveTab(
            preferred = inspectorState.selectedTab,
            available = availableTabs,
        )
    }

    fun executeInspectorAction(action: WorkspaceInspectorDeferredAction) {
        if (isLocked) return
        if (onPerformDeferredInspectorAction != null) {
            onPerformDeferredInspectorAction(action)
            return
        }
        when (action) {
            is WorkspaceInspectorDeferredAction.OpenWorktreeManager -> {
                if (AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = isLocked)) {
                    onOpenWorktreeManager(action.hostId, action.cwd)
                }
            }

            is WorkspaceInspectorDeferredAction.OpenRouteInWindow -> {
                val reason = FastPathRouteBuilder.classifyWebHandoffReason(action.hashRoute)
                onOpenWebRoute(action.hashRoute, reason)
            }

            WorkspaceInspectorDeferredAction.OpenMacroEditor -> onOpenMacroEditor()
            else -> Unit
        }
    }

    fun performOrQueueInspectorAction(action: WorkspaceInspectorDeferredAction, fromSheet: Boolean) {
        if (isLocked || !AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = isLocked)) {
            inspectorStore.clearPendingAction()
            return
        }
        if (fromSheet) {
            inspectorStore.requestDeferredActionFromSheet(
                action = action,
                profileId = profile.id,
                isLockedOverride = isLocked,
                isAuthenticatedOverride = inspectorState.isAuthenticated,
            )
        } else {
            executeInspectorAction(action)
        }
    }

    fun consumeAndRunDeferredActionIfNeeded() {
        val ticket = inspectorStore.takePendingActionOnSheetDismiss(
            activeProfileId = profile.id,
            isLockedOverride = isLocked,
            isAuthenticatedOverride = inspectorState.isAuthenticated,
        ) ?: return
        val expectedProfileId = profile.id
        scope.launch {
            yield()
            if (profile.id == expectedProfileId &&
                inspectorStore.shouldExecuteDeferredAction(
                    ticket = ticket,
                    activeProfileId = expectedProfileId,
                    isLockedOverride = isLocked,
                    isAuthenticatedOverride = inspectorStore.currentState.isAuthenticated,
                )
            ) {
                executeInspectorAction(ticket.action)
            }
        }
    }

    val matchingWorkspaceShells = remember(homeState.shells, context.cwd, context.hostId, context.sessionId) {
        val cwd = context.cwd?.trim().orEmpty()
        if (cwd.isEmpty()) {
            emptyList()
        } else {
            homeState.shells.filter { shell ->
                shell.isLive &&
                    shell.hostId == context.hostId &&
                    shell.cwd == cwd &&
                    shell.sessionId != context.sessionId
            }
        }
    }

    fun bindShell(shell: FleetSessionItem) {
        inspectorStore.bindPairedTerminal(
            WorkspacePairedTerminalBinding(
                sessionId = shell.sessionId,
                hostId = shell.hostId,
                cwd = shell.cwd,
                title = shell.displayTitle,
                adopted = shell.adopted,
                skipPermissionsEnabled = shell.skipPermissionsEnabled,
            ),
        )
    }

    fun autoBindExistingShellIfNeeded() {
        if (inspectorStore.currentState.pairedTerminal == null) {
            matchingWorkspaceShells.firstOrNull()?.let(::bindShell)
        }
    }

    // Keep inspector scope synchronized with server/host/session; wipe on switch so stale
    // responses or paired terminals never leak across sessions or servers.
    LaunchedEffect(
        profile.id,
        context.hostId,
        context.sessionId,
        context.diffRequest?.kind,
        context.cwd,
    ) {
        val didReset = inspectorStore.updateScope(
            profileId = profile.id,
            hostId = context.hostId,
            sessionId = context.sessionId,
            sessionKind = context.diffRequest?.kind,
            cwd = context.cwd,
        )
        if (didReset) {
            diffStore.clearAll()
            fileBrowserStore.clearAll()
        }
        if (inspectorStore.currentState.isInspectorOpen && effectiveTab == WorkspaceInspectorTab.TERMINAL) {
            autoBindExistingShellIfNeeded()
        }
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            awaitingSidebarCollapseForDock = false
            isDraggingDivider = false
            pairedTerminalStore.disconnectAndWipe()
            diffStore.clearAll()
            fileBrowserStore.clearAll()
            inspectorStore.setLocked(true)
        } else {
            inspectorStore.setLocked(false)
        }
    }

    LaunchedEffect(inspectorState.isInspectorOpen, isLocked, layoutProfile, isDesktopOrFreeform, isWideStyle) {
        val allowed = isInspectorSupported &&
            AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = isLocked)
        if (!inspectorState.isInspectorOpen || !allowed) {
            awaitingSidebarCollapseForDock = false
            return@LaunchedEffect
        }
        // In wide tablet mode, shrinking yields inspector to sheet first (< 660 dp detail)
        // before the outer sidebar collapses (< 760 dp window). Only legacy mode auto-collapses.
        if (!isWideStyle &&
            WorkspaceSplitLayoutCalculator.shouldAutoCollapseOuterSidebarForDocking(
                layoutProfile = layoutProfile,
                isDesktopOrFreeform = isDesktopOrFreeform,
                currentDetailWidthDp = lastContainerWidthDp,
            ) && onRequestCollapseOuterSidebar != null
        ) {
            awaitingSidebarCollapseForDock = true
            onRequestCollapseOuterSidebar()
            delay(360L)
            awaitingSidebarCollapseForDock = false
        }
        autoBindExistingShellIfNeeded()
    }

    LaunchedEffect(effectiveTab, inspectorState.isInspectorOpen) {
        if (!inspectorState.isInspectorOpen || effectiveTab != WorkspaceInspectorTab.TERMINAL) {
            inspectorStore.setPairedTerminalFocused(false)
        }
        if (!inspectorState.isInspectorOpen || effectiveTab != WorkspaceInspectorTab.CODE) {
            inspectorStore.setInspectorTextInputFocused(false)
        }
        if (inspectorState.isInspectorOpen && effectiveTab == WorkspaceInspectorTab.TERMINAL) {
            autoBindExistingShellIfNeeded()
        }
    }

    val isInspectorAllowed = isInspectorSupported &&
        AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = isLocked) &&
        inspectorState.isAuthenticated

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .onGloballyPositioned { coords ->
                containerLeftInWindowDp = (coords.positionInWindow().x / density.density).toDouble()
            }
            .semantics { testTagsAsResourceId = true }
            .testTag("workspaceSplit.container"),
    ) {
        val containerWidthDp = maxWidth.value.toDouble()
        val containerHeightDp = maxHeight.value.toDouble()

        LaunchedEffect(containerWidthDp, containerHeightDp, layoutProfile, isDesktopOrFreeform, isWideTabletLandscape) {
            lastContainerWidthDp = containerWidthDp
            if (awaitingSidebarCollapseForDock &&
                containerWidthDp >= WorkspaceSplitLayoutCalculator.MIN_DOCKED_CONTAINER_WIDTH_DP
            ) {
                awaitingSidebarCollapseForDock = false
            }
            val deviceClass = WorkspaceDeviceClass.resolve(
                layoutProfile = layoutProfile,
                isDesktopOrFreeform = isDesktopOrFreeform,
                containerWidthDp = containerWidthDp,
                containerHeightDp = containerHeightDp,
            )
            inspectorStore.updateDeviceClass(deviceClass)
        }

        val hasSeparatingVerticalHinge = layoutProfile.foldingFeature?.let {
            it.isSeparating && it.hasValidVerticalHingeBounds
        } == true
        val presentationMode = if (isWideStyle) {
            widePresentationModeOverride
                ?: if (hasSeparatingVerticalHinge &&
                    containerWidthDp >= WorkspaceSplitLayoutCalculator.MIN_DOCKED_CONTAINER_WIDTH_DP
                ) {
                    WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE
                } else {
                    WorkspaceSplitLayoutCalculator.wideTabletPresentationMode(
                        isLandscape = isWideTabletLandscape,
                        detailWidthDp = containerWidthDp,
                    )
                }
        } else {
            WorkspaceSplitLayoutCalculator.presentationMode(
                layoutProfile = layoutProfile,
                containerWidthDp = containerWidthDp,
                isDesktopOrFreeform = isDesktopOrFreeform,
            )
        }
        val isDockedVisible = isInspectorAllowed &&
            inspectorState.isInspectorOpen &&
            presentationMode == WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE
        val showSheet = isInspectorAllowed &&
            inspectorState.isInspectorOpen &&
            presentationMode == WorkspaceSplitPresentationMode.SHEET &&
            !awaitingSidebarCollapseForDock

        val widths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidthDp = containerWidthDp,
            primaryRatio = inspectorState.primaryRatio,
            dividerWidthDp = dividerLayoutWidthDp,
            foldingFeature = layoutProfile.foldingFeature,
            containerLeftInWindowDp = containerLeftInWindowDp,
        )
        val dockedInsetDp = if (isDockedVisible) {
            (widths.dividerWidthDp + widths.inspectorWidthDp).roundToInt()
        } else {
            0
        }

        LaunchedEffect(isDockedVisible, dockedInsetDp) {
            if (!isDockedVisible) {
                isDraggingDivider = false
            }
            onDockedPresentationChanged?.invoke(isDockedVisible)
            onDockedInspectorInsetChanged?.invoke(dockedInsetDp)
        }
        DisposableEffect(Unit) {
            onDispose {
                isDraggingDivider = false
                onDockedPresentationChanged?.invoke(false)
                onDockedInspectorInsetChanged?.invoke(0)
            }
        }

        Box(modifier = Modifier.fillMaxSize()) {
            Row(modifier = Modifier.fillMaxSize()) {
                Box(
                    modifier = Modifier
                        .then(
                            if (isDockedVisible) {
                                Modifier.width(widths.primaryWidthDp.dp)
                            } else {
                                Modifier.fillMaxWidth()
                            },
                        )
                        .fillMaxHeight()
                        .clipToBounds()
                        .testTag("workspaceSplit.primaryPane"),
                ) {
                    primaryContent()
                }

                if (isDockedVisible) {
                    if (isWideStyle) {
                        val wideColors = LocalPocketColors.current
                        val wideSeamColor = when {
                            widths.hingeAligned -> wideColors.Border
                            isDraggingDivider -> wideColors.Accent.copy(alpha = 0.8f)
                            else -> wideColors.Border
                        }
                        Box(
                            modifier = Modifier
                                .width(widths.dividerWidthDp.dp)
                                .fillMaxHeight()
                                .background(wideSeamColor),
                        )
                    } else {
                        SplitDividerHandle(
                            totalWidthDp = containerWidthDp,
                            dividerWidthDp = widths.dividerWidthDp,
                            hingeAligned = widths.hingeAligned,
                            currentRatioProvider = { inspectorStore.currentState.primaryRatio },
                            onRatioChanged = { ratio, persist ->
                                inspectorStore.setPrimaryRatio(ratio, persist = persist)
                                if (persist) onHaptic(NativeHapticStyle.SELECTION)
                            },
                        )
                    }

                    Box(
                        modifier = Modifier
                            .width(widths.inspectorWidthDp.dp)
                            .fillMaxHeight()
                            .clipToBounds()
                            .testTag("workspaceSplit.dockedInspector"),
                    ) {
                        WorkspaceInspectorPaneContent(
                            isSheet = false,
                            isWideStyle = isWideStyle,
                            reducedMotion = reducedMotion,
                            inspectorWidthDp = widths.inspectorWidthDp,
                            effectiveTab = effectiveTab,
                            availableTabs = availableTabs,
                            inspectorStore = inspectorStore,
                            inspectorState = inspectorState,
                            context = context,
                            profile = profile,
                            layoutProfile = layoutProfile,
                            isLocked = isLocked,
                            diffStore = diffStore,
                            fileBrowserStore = fileBrowserStore,
                            pairedTerminalStore = pairedTerminalStore,
                            macroStore = macroStore,
                            keepAwakeManager = keepAwakeManager,
                            quickLookTempStaging = quickLookTempStaging,
                            cookieHeaderProvider = cookieHeaderProvider,
                            matchingWorkspaceShells = matchingWorkspaceShells,
                            infoTabContent = infoTabContent,
                            onSelectTab = { tab ->
                                onHaptic(NativeHapticStyle.SELECTION)
                                inspectorStore.selectTab(tab)
                            },
                            onClose = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                inspectorStore.closeInspector()
                            },
                            onOpenWorktrees = {
                                if (AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = isLocked)) {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    performOrQueueInspectorAction(
                                        WorkspaceInspectorDeferredAction.OpenWorktreeManager(
                                            hostId = context.hostId,
                                            cwd = context.cwd,
                                        ),
                                        fromSheet = false,
                                    )
                                }
                            },
                            onAskAgent = onAskAgent,
                            onBindShell = { shell ->
                                bindShell(shell)
                                pairedTerminalFocusRequestToken += 1
                            },
                            onDetachTerminal = {
                                pairedTerminalStore.disconnectAndWipe()
                                inspectorStore.clearPairedTerminal()
                            },
                            onStartPairedShell = { cwd ->
                                onHaptic(NativeHapticStyle.MEDIUM)
                                scope.launch {
                                    val launched = inspectorStore.launchPairedShell(
                                        profile = profile,
                                        hostId = context.hostId,
                                        cwd = cwd,
                                        launcher = launcherService,
                                        onCancelOrphanedSession = { p, hId, sId ->
                                            pairedTerminalStore.stopOrphanedSession(p, hId, sId)
                                        },
                                    )
                                    if (launched != null) {
                                        pairedTerminalFocusRequestToken += 1
                                    }
                                    homeStore.refresh(profile = profile)
                                }
                            },
                            onOpenWebRoute = { hashRoute, reason ->
                                performOrQueueInspectorAction(
                                    WorkspaceInspectorDeferredAction.OpenRouteInWindow(hashRoute),
                                    fromSheet = false,
                                )
                            },
                            onOpenMacroEditor = {
                                performOrQueueInspectorAction(
                                    WorkspaceInspectorDeferredAction.OpenMacroEditor,
                                    fromSheet = false,
                                )
                            },
                            onShowToast = onShowToast,
                            onPairedTerminalStopped = {
                                pairedTerminalStore.disconnectAndWipe()
                                inspectorStore.clearPairedTerminal()
                                scope.launch { homeStore.refresh(profile = profile) }
                            },
                            pairedTerminalFocusRequestToken = pairedTerminalFocusRequestToken,
                            onCodeSearchFocusChanged = { focused ->
                                inspectorStore.setInspectorTextInputFocused(focused)
                            },
                            onPairedTerminalFocusChanged = { focused ->
                                inspectorStore.setPairedTerminalFocused(focused)
                            },
                            onHaptic = onHaptic,
                        )
                    }
                }
            }

            // Full-bounds transparent drag shield while resizing so WebView, terminal, and chat
            // scrollables never steal pointer events mid-drag.
            if (isWideStyle && isDraggingDivider) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .zIndex(35f)
                        .pointerInput(Unit) {
                            awaitPointerEventScope {
                                while (true) {
                                    val event = awaitPointerEvent()
                                    event.changes.forEach { it.consume() }
                                }
                            }
                        },
                )
            }

            if (isWideStyle && isDockedVisible) {
                val overlayOffsetDp = max(
                    0.0,
                    widths.primaryWidthDp +
                        widths.dividerWidthDp / 2.0 -
                        TabletWideLayoutPolicy.INSPECTOR_DIVIDER_HIT_WIDTH_DP / 2.0,
                )
                // Keep the 48 dp horizontal drag hit box strictly inside the scrollable content
                // region so it never intercepts or shrinks adjacent 48 dp buttons in the top
                // toolbar, session tab bar, inspector header, or bottom composer (`PA-454`).
                val dividerTopInsetDp = if (containerHeightDp >= 280.0) {
                    132.0
                } else {
                    ((containerHeightDp - 48.0).coerceAtLeast(0.0) / 2.0)
                }
                val dividerBottomInsetDp = if (containerHeightDp >= 280.0) {
                    88.0
                } else {
                    dividerTopInsetDp
                }
                WideTabletSplitDividerOverlay(
                    totalWidthDp = containerWidthDp,
                    dividerLayoutWidthDp = widths.dividerWidthDp,
                    inspectorWidthDp = widths.inspectorWidthDp,
                    hingeAligned = widths.hingeAligned,
                    isLocked = isLocked,
                    currentRatioProvider = { inspectorStore.currentState.primaryRatio },
                    onDraggingChanged = { dragging -> isDraggingDivider = dragging },
                    onRatioChanged = { ratio, persist ->
                        inspectorStore.setPrimaryRatio(ratio, persist = persist)
                        if (persist) onHaptic(NativeHapticStyle.SELECTION)
                    },
                    onResetRatio = {
                        onHaptic(NativeHapticStyle.SELECTION)
                        inspectorStore.resetPrimaryRatio(persist = true)
                    },
                    onAdjustWidth = { dir: InspectorWidthAdjustmentDirection ->
                        onHaptic(NativeHapticStyle.SELECTION)
                        inspectorStore.adjustInspectorWidth(
                            direction = dir,
                            totalWidthDp = containerWidthDp,
                            dividerWidthDp = widths.dividerWidthDp,
                            persist = true,
                        )
                    },
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .offset(x = overlayOffsetDp.dp)
                        .padding(top = dividerTopInsetDp.dp, bottom = dividerBottomInsetDp.dp)
                        .zIndex(40f),
                )
            }
        }

        if (showSheet) {
            DisposableEffect(Unit) {
                onDispose {
                    consumeAndRunDeferredActionIfNeeded()
                }
            }
            val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
            ModalBottomSheet(
                onDismissRequest = { inspectorStore.closeInspector() },
                sheetState = sheetState,
                containerColor = if (isWideStyle) LocalPocketColors.current.Background else LocalPocketColors.current.Elevated,
                dragHandle = null,
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .fillMaxHeight(0.88f)
                        .windowInsetsPadding(
                            WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Bottom),
                        )
                        .semantics { testTagsAsResourceId = true }
                        .testTag("workspaceSplit.inspectorSheet"),
                ) {
                    WorkspaceInspectorPaneContent(
                        isSheet = true,
                        isWideStyle = isWideStyle,
                        reducedMotion = reducedMotion,
                        inspectorWidthDp = containerWidthDp,
                        effectiveTab = effectiveTab,
                        availableTabs = availableTabs,
                        inspectorStore = inspectorStore,
                        inspectorState = inspectorState,
                        context = context,
                        profile = profile,
                        layoutProfile = layoutProfile,
                        isLocked = isLocked,
                        diffStore = diffStore,
                        fileBrowserStore = fileBrowserStore,
                        pairedTerminalStore = pairedTerminalStore,
                        macroStore = macroStore,
                        keepAwakeManager = keepAwakeManager,
                        quickLookTempStaging = quickLookTempStaging,
                        cookieHeaderProvider = cookieHeaderProvider,
                        matchingWorkspaceShells = matchingWorkspaceShells,
                        infoTabContent = infoTabContent,
                        onSelectTab = { tab ->
                            onHaptic(NativeHapticStyle.SELECTION)
                            inspectorStore.selectTab(tab)
                        },
                        onClose = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            inspectorStore.closeInspector()
                        },
                        onOpenWorktrees = {
                            if (AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = isLocked)) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                performOrQueueInspectorAction(
                                    WorkspaceInspectorDeferredAction.OpenWorktreeManager(
                                        hostId = context.hostId,
                                        cwd = context.cwd,
                                    ),
                                    fromSheet = true,
                                )
                            }
                        },
                        onAskAgent = { payload ->
                            val outcome = onAskAgent(payload)
                            if (outcome == DiffViewerAskAgentDeliveryOutcome.DeliveredToNativeComposer ||
                                outcome == DiffViewerAskAgentDeliveryOutcome.DispatchedToWebView
                            ) {
                                inspectorStore.closeInspector()
                            }
                            outcome
                        },
                        onBindShell = { shell ->
                            bindShell(shell)
                            pairedTerminalFocusRequestToken += 1
                        },
                        onDetachTerminal = {
                            pairedTerminalStore.disconnectAndWipe()
                            inspectorStore.clearPairedTerminal()
                        },
                        onStartPairedShell = { cwd ->
                            onHaptic(NativeHapticStyle.MEDIUM)
                            scope.launch {
                                val launched = inspectorStore.launchPairedShell(
                                    profile = profile,
                                    hostId = context.hostId,
                                    cwd = cwd,
                                    launcher = launcherService,
                                    onCancelOrphanedSession = { p, hId, sId ->
                                        pairedTerminalStore.stopOrphanedSession(p, hId, sId)
                                    },
                                )
                                if (launched != null) {
                                    pairedTerminalFocusRequestToken += 1
                                }
                                homeStore.refresh(profile = profile)
                            }
                        },
                        onOpenWebRoute = { hashRoute, _ ->
                            performOrQueueInspectorAction(
                                WorkspaceInspectorDeferredAction.OpenRouteInWindow(hashRoute),
                                fromSheet = true,
                            )
                        },
                        onOpenMacroEditor = {
                            performOrQueueInspectorAction(
                                WorkspaceInspectorDeferredAction.OpenMacroEditor,
                                fromSheet = true,
                            )
                        },
                        onShowToast = onShowToast,
                        onPairedTerminalStopped = {
                            pairedTerminalStore.disconnectAndWipe()
                            inspectorStore.clearPairedTerminal()
                            scope.launch { homeStore.refresh(profile = profile) }
                        },
                        pairedTerminalFocusRequestToken = pairedTerminalFocusRequestToken,
                        onCodeSearchFocusChanged = { focused ->
                            inspectorStore.setInspectorTextInputFocused(focused)
                        },
                        onPairedTerminalFocusChanged = { focused ->
                            inspectorStore.setPairedTerminalFocused(focused)
                        },
                        onHaptic = onHaptic,
                    )
                }
            }
        }
    }
}

@Composable
private fun SplitDividerHandle(
    totalWidthDp: Double,
    dividerWidthDp: Double,
    hingeAligned: Boolean,
    currentRatioProvider: () -> Double,
    onRatioChanged: (ratio: Double, persist: Boolean) -> Unit,
) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val interactionSource = remember { MutableInteractionSource() }
    val isHovered by interactionSource.collectIsHoveredAsState()
    val horizontalResizeIcon = remember(context) {
        PointerIcon(
            android.view.PointerIcon.getSystemIcon(
                context,
                android.view.PointerIcon.TYPE_HORIZONTAL_DOUBLE_ARROW,
            ),
        )
    }
    var dragStartRatio by remember { mutableStateOf<Double?>(null) }
    var cumulativeDxPx by remember { mutableDoubleStateOf(0.0) }

    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .width(dividerWidthDp.dp)
            .fillMaxHeight()
            .background(if (hingeAligned) LocalPocketColors.current.Text.copy(alpha = 0.08f) else LocalPocketColors.current.Elevated)
            .then(
                if (hingeAligned) {
                    Modifier
                } else {
                    Modifier
                        .hoverable(interactionSource = interactionSource, enabled = true)
                        .pointerHoverIcon(horizontalResizeIcon)
                        .pointerInput(totalWidthDp, dividerWidthDp) {
                            detectHorizontalDragGestures(
                                onDragStart = {
                                    dragStartRatio = currentRatioProvider()
                                    cumulativeDxPx = 0.0
                                },
                                onHorizontalDrag = { change, dragAmount ->
                                    change.consume()
                                    val start = dragStartRatio ?: currentRatioProvider().also { dragStartRatio = it }
                                    cumulativeDxPx += dragAmount
                                    val next = WorkspaceSplitLayoutCalculator.updatedRatio(
                                        startingRatio = start,
                                        dragTranslationXDp = cumulativeDxPx / density.density,
                                        totalWidthDp = totalWidthDp,
                                        dividerWidthDp = dividerWidthDp,
                                    )
                                    onRatioChanged(next, false)
                                },
                                onDragEnd = {
                                    val start = dragStartRatio
                                    if (start != null) {
                                        val finalRatio = WorkspaceSplitLayoutCalculator.updatedRatio(
                                            startingRatio = start,
                                            dragTranslationXDp = cumulativeDxPx / density.density,
                                            totalWidthDp = totalWidthDp,
                                            dividerWidthDp = dividerWidthDp,
                                        )
                                        onRatioChanged(finalRatio, true)
                                    }
                                    dragStartRatio = null
                                    cumulativeDxPx = 0.0
                                },
                                onDragCancel = {
                                    dragStartRatio = null
                                    cumulativeDxPx = 0.0
                                },
                            )
                        }
                },
            )
            .semantics {
                contentDescription = if (hingeAligned) {
                    "Foldable hinge divider"
                } else {
                    "Resize inspector pane"
                }
            }
            .testTag("workspaceSplit.divider"),
    ) {
        Box(
            modifier = Modifier
                .width(1.dp)
                .fillMaxHeight()
                .background(LocalPocketColors.current.Border),
        )
        Box(
            modifier = Modifier
                .width(4.dp)
                .height(if (isHovered && !hingeAligned) 44.dp else 36.dp)
                .clip(CircleShape)
                .background(
                    when {
                        hingeAligned -> LocalPocketColors.current.Accent.copy(alpha = 0.45f)
                        isHovered -> LocalPocketColors.current.TextDim
                        else -> LocalPocketColors.current.BorderStrong
                    },
                ),
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun WorkspaceInspectorPaneContent(
    isSheet: Boolean,
    isWideStyle: Boolean,
    reducedMotion: Boolean,
    inspectorWidthDp: Double,
    effectiveTab: WorkspaceInspectorTab,
    availableTabs: List<WorkspaceInspectorTab>,
    inspectorStore: com.shifamily.pocketagent.core.WorkspaceInspectorStore,
    inspectorState: com.shifamily.pocketagent.core.WorkspaceInspectorUiState,
    context: WorkspaceSplitContext,
    profile: ServerProfile,
    layoutProfile: DeviceLayoutProfile,
    isLocked: Boolean,
    diffStore: DiffViewerStore,
    fileBrowserStore: com.shifamily.pocketagent.core.NativeFileBrowserStore,
    pairedTerminalStore: com.shifamily.pocketagent.core.NativeTerminalStore,
    macroStore: TerminalMacroStore,
    keepAwakeManager: KeepAwakeManager,
    quickLookTempStaging: QuickLookTempStaging,
    cookieHeaderProvider: (Origin) -> String?,
    matchingWorkspaceShells: List<FleetSessionItem>,
    infoTabContent: (@Composable (isSheet: Boolean, initialScrollPx: Int, onScrollPxChanged: (Int) -> Unit) -> Unit)?,
    onSelectTab: (WorkspaceInspectorTab) -> Unit,
    onClose: () -> Unit,
    onOpenWorktrees: () -> Unit,
    onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
    onBindShell: (FleetSessionItem) -> Unit,
    onDetachTerminal: () -> Unit,
    onStartPairedShell: (cwd: String) -> Unit,
    onOpenWebRoute: (hashRoute: String, reason: WebViewHandoffReason) -> Unit,
    onOpenMacroEditor: () -> Unit,
    onShowToast: (NativeToastPayload) -> Unit,
    onPairedTerminalStopped: () -> Unit,
    pairedTerminalFocusRequestToken: Int,
    onCodeSearchFocusChanged: (Boolean) -> Unit,
    onPairedTerminalFocusChanged: (Boolean) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    if (isLocked) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(if (isWideStyle) LocalPocketColors.current.Background else LocalPocketColors.current.Elevated),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Rounded.Lock, contentDescription = null, tint = LocalPocketColors.current.TextDim, modifier = Modifier.size(28.dp))
                Text("Unlock PocketAgent to view the inspector.", style = MaterialTheme.typography.bodySmall, color = LocalPocketColors.current.TextDim)
            }
        }
        return
    }

    val scrollScopeId = context.scrollScopeId

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(if (isWideStyle) LocalPocketColors.current.Background else LocalPocketColors.current.Elevated),
    ) {
        if (isWideStyle) {
            WideTabletInspectorHeaderBar(
                isSheet = isSheet,
                cwd = context.cwd,
                availableTabs = availableTabs,
                effectiveTab = effectiveTab,
                isLocked = isLocked,
                reducedMotion = reducedMotion,
                onSelectTab = onSelectTab,
                onOpenWorktrees = onOpenWorktrees,
                onClose = onClose,
                onHaptic = onHaptic,
            )
        } else {
            // Header Bar + Tab Switcher (legacy PA-413 compact style)
            Surface(color = LocalPocketColors.current.Background) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.weight(1f),
                        ) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.ViewSidebar,
                                contentDescription = null,
                                tint = LocalPocketColors.current.Accent,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = "Inspector",
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }

                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Surface(
                                shape = CircleShape,
                                color = LocalPocketColors.current.Accent.copy(alpha = 0.12f),
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .clickable(enabled = AppLockPolicy.allowsWorktreeManagerPresentation(isLocked)) {
                                        onOpenWorktrees()
                                    }
                                    .testTag("workspaceSplit.worktreesButton")
                                    .semantics { contentDescription = "Manage Git Worktrees" },
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.AccountTree,
                                        contentDescription = null,
                                        tint = LocalPocketColors.current.Accent,
                                        modifier = Modifier.size(13.dp),
                                    )
                                    Text(
                                        text = "Worktrees",
                                        fontSize = 11.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = LocalPocketColors.current.Accent,
                                        maxLines = 1,
                                    )
                                }
                            }

                            IconButton(
                                onClick = onClose,
                                modifier = Modifier
                                    .size(30.dp)
                                    .testTag("workspaceSplit.closeButton")
                                    .semantics { contentDescription = if (isSheet) "Close Inspector sheet" else "Close Inspector" },
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = "Close Inspector",
                                    tint = LocalPocketColors.current.TextDim,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }

                    if (availableTabs.size > 1) {
                        SingleChoiceSegmentedButtonRow(
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("workspaceSplit.tabPicker"),
                        ) {
                            val compactLabels = inspectorWidthDp < 360.0
                            availableTabs.forEachIndexed { idx, tab ->
                                SegmentedButton(
                                    selected = effectiveTab == tab,
                                    onClick = { onSelectTab(tab) },
                                    shape = SegmentedButtonDefaults.itemShape(index = idx, count = availableTabs.size),
                                    colors = SegmentedButtonDefaults.colors(
                                        activeContainerColor = LocalPocketColors.current.Accent.copy(alpha = 0.14f),
                                        activeContentColor = LocalPocketColors.current.Accent,
                                        inactiveContainerColor = LocalPocketColors.current.Elevated,
                                        inactiveContentColor = LocalPocketColors.current.Text,
                                        activeBorderColor = LocalPocketColors.current.Accent.copy(alpha = 0.4f),
                                        inactiveBorderColor = LocalPocketColors.current.Border,
                                    ),
                                    icon = {},
                                    modifier = Modifier.testTag("workspaceSplit.tab.${tab.wireValue}"),
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(3.dp),
                                    ) {
                                        Icon(
                                            imageVector = tab.icon(),
                                            contentDescription = if (compactLabels) tab.title else null,
                                            modifier = Modifier.size(14.dp),
                                        )
                                        if (!compactLabels) {
                                            Text(
                                                text = tab.title,
                                                fontSize = 11.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }

        // Active Tab Body
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            when (effectiveTab) {
                WorkspaceInspectorTab.INFO -> {
                    val savedInfoScroll = inspectorStore.scrollPosition(
                        tab = WorkspaceInspectorTab.INFO,
                        scopeId = scrollScopeId,
                    )?.safeScrollValuePx ?: 0
                    if (infoTabContent != null) {
                        key("inspector-info-${profile.id}-$scrollScopeId") {
                            infoTabContent(
                                isSheet,
                                savedInfoScroll,
                            ) { px ->
                                inspectorStore.saveScrollPosition(
                                    tab = WorkspaceInspectorTab.INFO,
                                    scopeId = scrollScopeId,
                                    position = WorkspaceInspectorScrollPosition(scrollValuePx = px),
                                )
                            }
                        }
                    } else {
                        InspectorEmptyPlaceholder(
                            icon = Icons.Rounded.Info,
                            title = "Session Info",
                            detail = "Session details, usage meters, and changed files appear here.",
                        )
                    }
                }

                WorkspaceInspectorTab.DIFF -> {
                    val diffReq = context.diffRequest
                    if (diffReq != null && diffReq.kind == DiffViewerTargetKind.SESSION) {
                        val savedDiffScroll = inspectorStore.scrollPosition(
                            tab = WorkspaceInspectorTab.DIFF,
                            scopeId = scrollScopeId,
                        )
                        key("inspector-diff-${profile.id}-${diffReq.id}") {
                            NativeDiffViewerScreen(
                                diffStore = diffStore,
                                profile = profile,
                                request = diffReq,
                                isLocked = isLocked,
                                supportsSplitDiff = inspectorWidthDp >= 560.0,
                                quickLookTempStaging = quickLookTempStaging,
                                cookieHeaderProvider = cookieHeaderProvider,
                                onOpenFileBrowser = { req ->
                                    val path = req.initialPath?.trim()
                                    if (!path.isNullOrEmpty()) {
                                        inspectorStore.openCodeFile(path)
                                    } else {
                                        onSelectTab(WorkspaceInspectorTab.CODE)
                                    }
                                },
                                onAskAgent = onAskAgent,
                                onHaptic = onHaptic,
                                isEmbeddedInInspector = true,
                                lockedTab = DiffViewerTab.DIFF,
                                externalRefreshToken = inspectorState.diffAutoRefreshToken,
                                externalSelectedFilePath = inspectorState.pendingDiffFilePath,
                                externalSelectionToken = inspectorState.pendingDiffFileSelectionToken,
                                initialScrollIndex = savedDiffScroll?.safeIndex ?: 0,
                                initialScrollOffset = savedDiffScroll?.safeOffset ?: 0,
                                onScrollPositionChanged = { idx, off ->
                                    inspectorStore.saveScrollPosition(
                                        tab = WorkspaceInspectorTab.DIFF,
                                        scopeId = scrollScopeId,
                                        position = WorkspaceInspectorScrollPosition(
                                            firstVisibleItemIndex = idx,
                                            firstVisibleItemScrollOffset = off,
                                        ),
                                    )
                                },
                                onDismiss = onClose,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    } else {
                        InspectorEmptyPlaceholder(
                            icon = Icons.Rounded.Difference,
                            title = "Git Diff Unavailable",
                            detail = "Open a coding agent session in a git repository to inspect live working-tree diffs.",
                        )
                    }
                }

                WorkspaceInspectorTab.CODE -> {
                    val fileReq = context.fileBrowserRequest
                    if (fileReq != null) {
                        val savedCodeScroll = inspectorStore.scrollPosition(
                            tab = WorkspaceInspectorTab.CODE,
                            scopeId = scrollScopeId,
                        )
                        key("inspector-files-${profile.id}-${fileReq.id}") {
                            NativeCodeReaderScreen(
                                fileBrowserStore = fileBrowserStore,
                                profile = profile,
                                request = fileReq,
                                isLocked = isLocked,
                                supportsDualPane = inspectorWidthDp >= 520.0,
                                onAskAgent = onAskAgent,
                                onHaptic = onHaptic,
                                isEmbeddedInInspector = true,
                                externalSelectedFilePath = inspectorState.pendingCodeFilePath,
                                externalSelectionToken = inspectorState.pendingCodeFileSelectionToken,
                                initialScrollIndex = savedCodeScroll?.safeIndex ?: 0,
                                initialScrollOffset = savedCodeScroll?.safeOffset ?: 0,
                                onScrollPositionChanged = { idx, off ->
                                    inspectorStore.saveScrollPosition(
                                        tab = WorkspaceInspectorTab.CODE,
                                        scopeId = scrollScopeId,
                                        position = WorkspaceInspectorScrollPosition(
                                            firstVisibleItemIndex = idx,
                                            firstVisibleItemScrollOffset = off,
                                        ),
                                    )
                                },
                                onSearchFocusChanged = onCodeSearchFocusChanged,
                                onDismiss = onClose,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    } else {
                        InspectorEmptyPlaceholder(
                            icon = Icons.Rounded.Folder,
                            title = "Workspace Files Unavailable",
                            detail = "This conversation does not have an attached project directory.",
                        )
                    }
                }

                WorkspaceInspectorTab.TERMINAL -> {
                    val binding = inspectorState.pairedTerminal
                    if (binding != null && !isLocked) {
                        var switchMenuOpen by remember { mutableStateOf(false) }
                        Column(
                            modifier = Modifier
                                .fillMaxSize()
                                .testTag("workspaceSplit.pairedTerminal"),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(Color(0xFF151B23))
                                    .padding(horizontal = 10.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Terminal,
                                    contentDescription = null,
                                    tint = NativeTerminalTheme.AccentBlue,
                                    modifier = Modifier.size(14.dp),
                                )
                                Text(
                                    text = binding.title,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = NativeTerminalTheme.Foreground,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                if (matchingWorkspaceShells.size > 1) {
                                    Box {
                                        TextButton(
                                            onClick = { switchMenuOpen = true },
                                            contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                                            modifier = Modifier.height(26.dp),
                                        ) {
                                            Text("Switch", fontSize = 11.sp, color = NativeTerminalTheme.AccentBlue)
                                        }
                                        DropdownMenu(
                                            expanded = switchMenuOpen,
                                            onDismissRequest = { switchMenuOpen = false },
                                        ) {
                                            matchingWorkspaceShells.forEach { shell ->
                                                DropdownMenuItem(
                                                    text = { Text(shell.displayTitle) },
                                                    onClick = {
                                                        switchMenuOpen = false
                                                        onBindShell(shell)
                                                    },
                                                )
                                            }
                                        }
                                    }
                                }
                                TextButton(
                                    onClick = onDetachTerminal,
                                    contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                                    modifier = Modifier
                                        .height(26.dp)
                                        .testTag("workspaceSplit.detachTerminalButton"),
                                ) {
                                    Text("Detach", fontSize = 11.sp, color = NativeTerminalTheme.TextDim)
                                }
                            }
                            key("inspector-pty-${profile.id}-${binding.sessionId}") {
                                NativeTerminalScreen(
                                    terminalStore = pairedTerminalStore,
                                    macroStore = macroStore,
                                    keepAwakeManager = keepAwakeManager,
                                    profile = profile,
                                    sessionId = binding.sessionId,
                                    hostId = binding.hostId,
                                    initialTitle = binding.title,
                                    agentDisplayName = "Shell",
                                    cwd = binding.cwd,
                                    isLive = true,
                                    adopted = binding.adopted,
                                    skipPermissionsEnabled = binding.skipPermissionsEnabled,
                                    layoutProfile = layoutProfile,
                                    isLocked = isLocked,
                                    showBackButton = false,
                                    onBack = null,
                                    onOpenWebFallback = { route ->
                                        onOpenWebRoute(route, WebViewHandoffReason.TERMINAL)
                                    },
                                    onOpenDiffViewer = { onSelectTab(WorkspaceInspectorTab.DIFF) },
                                    onOpenFileBrowser = { onSelectTab(WorkspaceInspectorTab.CODE) },
                                    onOpenMacroEditor = onOpenMacroEditor,
                                    onShowToast = onShowToast,
                                    onSessionStopped = onPairedTerminalStopped,
                                    isEmbeddedInInspector = true,
                                    requestFocusToken = pairedTerminalFocusRequestToken,
                                    onTerminalFocusChanged = onPairedTerminalFocusChanged,
                                    shouldKeepConnectionOnDisappear = {
                                        val cur = inspectorStore.currentState
                                        cur.isInspectorOpen &&
                                            cur.pairedTerminal?.sessionId == binding.sessionId &&
                                            !isLocked
                                    },
                                    onHaptic = onHaptic,
                                    modifier = Modifier
                                        .weight(1f)
                                        .fillMaxWidth(),
                                )
                            }
                        }
                    } else {
                        PairedTerminalLauncherPane(
                            cwd = context.cwd,
                            matchingShells = matchingWorkspaceShells,
                            isStarting = inspectorState.isStartingPairedTerminal,
                            errorMessage = inspectorState.pairedTerminalError,
                            isLocked = isLocked,
                            onAttachShell = { shell ->
                                onHaptic(NativeHapticStyle.SELECTION)
                                onBindShell(shell)
                            },
                            onStartShell = onStartPairedShell,
                        )
                    }
                }

                WorkspaceInspectorTab.ARTIFACTS -> {
                    val diffReq = context.diffRequest
                    if (diffReq != null) {
                        val artifactsReq = remember(diffReq) {
                            DiffViewerOpenRequest(
                                sessionId = diffReq.sessionId,
                                hostId = diffReq.hostId,
                                initialPath = diffReq.initialPath,
                                kind = diffReq.kind,
                                initialTab = DiffViewerTab.ARTIFACTS,
                                transport = diffReq.transport,
                            )
                        }
                        val savedArtifactsScroll = inspectorStore.scrollPosition(
                            tab = WorkspaceInspectorTab.ARTIFACTS,
                            scopeId = scrollScopeId,
                        )
                        key("inspector-artifacts-${profile.id}-${artifactsReq.id}") {
                            NativeDiffViewerScreen(
                                diffStore = diffStore,
                                profile = profile,
                                request = artifactsReq,
                                isLocked = isLocked,
                                supportsSplitDiff = false,
                                quickLookTempStaging = quickLookTempStaging,
                                cookieHeaderProvider = cookieHeaderProvider,
                                onAskAgent = onAskAgent,
                                onHaptic = onHaptic,
                                isEmbeddedInInspector = true,
                                lockedTab = DiffViewerTab.ARTIFACTS,
                                externalRefreshToken = inspectorState.diffAutoRefreshToken,
                                initialScrollIndex = savedArtifactsScroll?.safeIndex ?: 0,
                                initialScrollOffset = savedArtifactsScroll?.safeOffset ?: 0,
                                onScrollPositionChanged = { idx, off ->
                                    inspectorStore.saveScrollPosition(
                                        tab = WorkspaceInspectorTab.ARTIFACTS,
                                        scopeId = scrollScopeId,
                                        position = WorkspaceInspectorScrollPosition(
                                            firstVisibleItemIndex = idx,
                                            firstVisibleItemScrollOffset = off,
                                        ),
                                    )
                                },
                                onDismiss = onClose,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    } else {
                        InspectorEmptyPlaceholder(
                            icon = Icons.Rounded.Description,
                            title = "No Session Artifacts",
                            detail = "Artifacts generated during this session will appear here for native preview.",
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PairedTerminalLauncherPane(
    cwd: String?,
    matchingShells: List<FleetSessionItem>,
    isStarting: Boolean,
    errorMessage: String?,
    isLocked: Boolean,
    onAttachShell: (FleetSessionItem) -> Unit,
    onStartShell: (String) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(20.dp)
            .testTag("workspaceSplit.pairedTerminalLauncher"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
    ) {
        Icon(
            imageVector = Icons.Rounded.Terminal,
            contentDescription = null,
            tint = LocalPocketColors.current.Accent,
            modifier = Modifier.size(34.dp),
        )
        Text(
            text = "Paired PTY Terminal",
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.SemiBold,
            color = LocalPocketColors.current.Text,
        )
        val trimmedCwd = cwd?.trim().orEmpty()
        if (trimmedCwd.isNotEmpty()) {
            Text(
                text = trimmedCwd,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = LocalPocketColors.current.TextDim,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.Center,
            )
        } else {
            Text(
                text = "No workspace directory attached to this session.",
                style = MaterialTheme.typography.bodySmall,
                color = LocalPocketColors.current.TextDim,
                textAlign = TextAlign.Center,
            )
        }

        if (!errorMessage.isNullOrBlank()) {
            Text(
                text = errorMessage,
                style = MaterialTheme.typography.bodySmall,
                color = LocalPocketColors.current.Danger,
                textAlign = TextAlign.Center,
            )
        }

        if (matchingShells.isNotEmpty()) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "Attach Running Shell",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.TextDim,
                )
                matchingShells.take(4).forEach { shell ->
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = LocalPocketColors.current.Background,
                        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .clickable(enabled = !isLocked) { onAttachShell(shell) },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(7.dp)
                                    .background(LocalPocketColors.current.Ok, CircleShape),
                            )
                            Text(
                                text = shell.displayTitle,
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.ArrowForward,
                                contentDescription = "Attach",
                                tint = LocalPocketColors.current.Accent,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                }
            }
        }

        if (trimmedCwd.isNotEmpty()) {
            Button(
                onClick = { onStartShell(trimmedCwd) },
                enabled = !isStarting && !isLocked,
                colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Accent),
                modifier = Modifier.testTag("workspaceSplit.startPairedShellButton"),
            ) {
                if (isStarting) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = Color.White,
                    )
                    Spacer(Modifier.width(8.dp))
                    Text("Starting…", color = Color.White)
                } else {
                    Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Start Shell in Workspace", color = Color.White)
                }
            }
        }
    }
}

@Composable
private fun InspectorEmptyPlaceholder(
    icon: ImageVector,
    title: String,
    detail: String,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
    ) {
        Icon(icon, contentDescription = null, tint = LocalPocketColors.current.TextDim, modifier = Modifier.size(28.dp))
        Text(
            text = title,
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.SemiBold,
            color = LocalPocketColors.current.Text,
            textAlign = TextAlign.Center,
        )
        Text(
            text = detail,
            style = MaterialTheme.typography.bodySmall,
            color = LocalPocketColors.current.TextDim,
            textAlign = TextAlign.Center,
        )
    }
}

private fun WorkspaceInspectorTab.icon(): ImageVector = when (this) {
    WorkspaceInspectorTab.INFO -> Icons.Rounded.Info
    WorkspaceInspectorTab.DIFF -> Icons.Rounded.Difference
    WorkspaceInspectorTab.CODE -> Icons.Rounded.Folder
    WorkspaceInspectorTab.TERMINAL -> Icons.Rounded.Terminal
    WorkspaceInspectorTab.ARTIFACTS -> Icons.Rounded.Description
}
