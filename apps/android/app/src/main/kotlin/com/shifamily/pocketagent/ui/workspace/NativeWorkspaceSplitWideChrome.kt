package com.shifamily.pocketagent.ui.workspace

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ViewSidebar
import androidx.compose.material.icons.rounded.AccountTree
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerIcon
import androidx.compose.ui.input.pointer.pointerHoverIcon
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.core.WorkspaceInspectorTab
import com.shifamily.pocketagent.core.WorkspaceSplitLayoutCalculator
import com.shifamily.pocketagent.core.WorkspaceSplitLayoutCalculator.InspectorWidthAdjustmentDirection
import com.shifamily.pocketagent.ui.chrome.DesktopTooltipBox
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import kotlin.math.roundToInt

/**
 * Wide tablet split divider overlay (`PA-453`, mirroring iOS `wideIPadSplitDividerOverlay`):
 * - `1 dp` hairline visual seam + centered capsule grip inside a `48 dp` drag hit target.
 * - `PointerIcon` horizontal resize on mouse/trackpad hover (disabled while locked or hinge-aligned).
 * - Smooth horizontal drag across chat, terminal, and WebView (paired with full-bounds drag shield).
 * - Double-tap resets inspector ratio to the device class default (`0.62` in tablet landscape).
 * - TalkBack custom actions: **Widen Inspector**, **Narrow Inspector**, **Reset Inspector Width**.
 * - Preserves non-draggable vertical hinge seam on Fold Book posture when [hingeAligned] is true.
 */
@Composable
internal fun WideTabletSplitDividerOverlay(
    totalWidthDp: Double,
    dividerLayoutWidthDp: Double,
    inspectorWidthDp: Double,
    hingeAligned: Boolean,
    isLocked: Boolean,
    currentRatioProvider: () -> Double,
    onDraggingChanged: (Boolean) -> Unit,
    onRatioChanged: (ratio: Double, persist: Boolean) -> Unit,
    onResetRatio: () -> Unit,
    onAdjustWidth: (InspectorWidthAdjustmentDirection) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val context = LocalContext.current
    val density = LocalDensity.current

    val interactionSource = remember { MutableInteractionSource() }
    val isHovered by interactionSource.collectIsHoveredAsState()
    var isDragging by remember { mutableStateOf(false) }
    var dragStartRatio by remember { mutableStateOf<Double?>(null) }
    var cumulativeDxPx by remember { mutableDoubleStateOf(0.0) }

    val horizontalResizeIcon = remember(context) {
        PointerIcon(
            android.view.PointerIcon.getSystemIcon(
                context,
                android.view.PointerIcon.TYPE_HORIZONTAL_DOUBLE_ARROW,
            ),
        )
    }

    val isInteractive = !hingeAligned && !isLocked
    val isActive = isDragging || isHovered
    val seamHighlightColor = when {
        hingeAligned -> Color.Transparent
        isDragging -> colors.Accent.copy(alpha = 0.8f)
        isHovered -> colors.BorderStrong
        else -> Color.Transparent
    }
    val gripColor = when {
        hingeAligned -> colors.Accent.copy(alpha = 0.45f)
        isDragging -> colors.Accent
        isHovered -> colors.TextDim
        else -> colors.BorderStrong
    }

    val dividerBody: @Composable (Modifier) -> Unit = { boxModifier ->
        Box(
            contentAlignment = Alignment.Center,
            modifier = boxModifier
                .width(TabletWideLayoutPolicy.INSPECTOR_DIVIDER_HIT_WIDTH_DP.dp)
                .fillMaxHeight()
                .then(
                    if (isInteractive) {
                        Modifier
                            .hoverable(interactionSource = interactionSource, enabled = true)
                            .pointerHoverIcon(horizontalResizeIcon)
                            .pointerInput(totalWidthDp, dividerLayoutWidthDp, isLocked) {
                                detectTapGestures(
                                    onDoubleTap = {
                                        dragStartRatio = null
                                        isDragging = false
                                        onDraggingChanged(false)
                                        onResetRatio()
                                    },
                                )
                            }
                            .pointerInput(totalWidthDp, dividerLayoutWidthDp, isLocked) {
                                detectHorizontalDragGestures(
                                    onDragStart = {
                                        dragStartRatio = currentRatioProvider()
                                        cumulativeDxPx = 0.0
                                        isDragging = true
                                        onDraggingChanged(true)
                                    },
                                    onHorizontalDrag = { change, dragAmount ->
                                        change.consume()
                                        val start = dragStartRatio ?: currentRatioProvider().also { dragStartRatio = it }
                                        cumulativeDxPx += dragAmount
                                        val next = WorkspaceSplitLayoutCalculator.updatedRatio(
                                            startingRatio = start,
                                            dragTranslationXDp = cumulativeDxPx / density.density,
                                            totalWidthDp = totalWidthDp,
                                            dividerWidthDp = dividerLayoutWidthDp,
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
                                                dividerWidthDp = dividerLayoutWidthDp,
                                            )
                                            onRatioChanged(finalRatio, true)
                                        }
                                        dragStartRatio = null
                                        cumulativeDxPx = 0.0
                                        isDragging = false
                                        onDraggingChanged(false)
                                    },
                                    onDragCancel = {
                                        dragStartRatio = null
                                        cumulativeDxPx = 0.0
                                        isDragging = false
                                        onDraggingChanged(false)
                                    },
                                )
                            }
                    } else {
                        Modifier
                    },
                )
                .semantics {
                    contentDescription = if (hingeAligned) "Foldable hinge divider" else "Inspector width"
                    stateDescription = "${inspectorWidthDp.roundToInt()} dp"
                    if (isInteractive) {
                        customActions = listOf(
                            CustomAccessibilityAction("Widen Inspector") {
                                onAdjustWidth(InspectorWidthAdjustmentDirection.WIDEN_INSPECTOR)
                                true
                            },
                            CustomAccessibilityAction("Narrow Inspector") {
                                onAdjustWidth(InspectorWidthAdjustmentDirection.NARROW_INSPECTOR)
                                true
                            },
                            CustomAccessibilityAction("Reset Inspector Width") {
                                onResetRatio()
                                true
                            },
                        )
                    }
                }
                .testTag("workspaceSplit.divider"),
        ) {
            if (seamHighlightColor != Color.Transparent) {
                Box(
                    modifier = Modifier
                        .width(TabletWideLayoutPolicy.INSPECTOR_DIVIDER_VISUAL_WIDTH_DP.dp)
                        .fillMaxHeight()
                        .background(seamHighlightColor),
                )
            }
            Box(
                modifier = Modifier
                    .width(if (isActive && !hingeAligned) 4.5.dp else 4.dp)
                    .height(if (isActive && !hingeAligned) 44.dp else 36.dp)
                    .clip(CircleShape)
                    .background(gripColor),
            )
        }
    }

    if (isInteractive) {
        DesktopTooltipBox(
            tooltipText = "Drag to resize · Double-tap to reset",
            modifier = modifier,
        ) {
            dividerBody(Modifier)
        }
    } else {
        dividerBody(modifier)
    }
}

/**
 * Quiet wide-tablet 5-tab Inspector header (`Info`, `Changes`, `Files`, `Artifacts`, `Terminal`),
 * matching `IPadWorkspaceInspectorInfoView` / `landscape_inspector.png` with `>= 48 dp` touch
 * targets and adaptive light/dark Material 3 styling (`PA-453`).
 */
@Composable
internal fun WideTabletInspectorHeaderBar(
    isSheet: Boolean,
    cwd: String?,
    availableTabs: List<WorkspaceInspectorTab>,
    effectiveTab: WorkspaceInspectorTab,
    isLocked: Boolean,
    reducedMotion: Boolean,
    onSelectTab: (WorkspaceInspectorTab) -> Unit,
    onOpenWorktrees: () -> Unit,
    onClose: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val colors = LocalPocketColors.current
    val tabScrollState = rememberScrollState()
    val tabOffsets = remember { mutableStateMapOf<WorkspaceInspectorTab, Int>() }

    LaunchedEffect(effectiveTab) {
        val targetX = tabOffsets[effectiveTab] ?: return@LaunchedEffect
        val scrollTarget = (targetX - 48).coerceIn(0, tabScrollState.maxValue)
        if (reducedMotion) {
            tabScrollState.scrollTo(scrollTarget)
        } else {
            tabScrollState.animateScrollTo(scrollTarget)
        }
    }

    val trackBg = if (colors.isDark) colors.SidebarSurface else colors.Elevated

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.Background),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TabletWideLayoutPolicy.TOOLBAR_HEIGHT_DP.dp)
                .padding(horizontal = 12.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (isSheet) {
                Text(
                    text = "Inspector",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            if (!cwd.isNullOrBlank()) {
                val worktreesAllowed = AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = isLocked)
                DesktopTooltipBox(tooltipText = "Manage Git Worktrees") {
                    TextButton(
                        onClick = {
                            if (worktreesAllowed) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onOpenWorktrees()
                            }
                        },
                        enabled = worktreesAllowed,
                        modifier = Modifier
                            .widthIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(10.dp),
                                isDarkSurface = colors.isDark,
                                enabled = worktreesAllowed,
                            )
                            .testTag("workspaceSplit.worktreesButton")
                            .semantics { contentDescription = "Manage Git Worktrees" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.AccountTree,
                            contentDescription = null,
                            tint = colors.TextDim,
                            modifier = Modifier.size(16.dp),
                        )
                        Spacer(Modifier.width(5.dp))
                        Text(
                            text = "Worktrees",
                            style = MaterialTheme.typography.labelLarge,
                            color = colors.TextDim,
                            maxLines = 1,
                        )
                    }
                }
            }

            Spacer(Modifier.weight(1f))

            if (isSheet) {
                DesktopTooltipBox(
                    tooltipText = "Close Inspector",
                    shortcutHint = "Ctrl+Alt+I",
                ) {
                    TextButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onClose()
                        },
                        modifier = Modifier
                            .widthIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(10.dp),
                                isDarkSurface = colors.isDark,
                            )
                            .testTag("workspaceSplit.closeButton")
                            .semantics { contentDescription = "Close Inspector sheet" },
                    ) {
                        Text(
                            text = "Done",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.Accent,
                        )
                    }
                }
            } else {
                DesktopTooltipBox(
                    tooltipText = "Hide Inspector",
                    shortcutHint = "Ctrl+Alt+I",
                ) {
                    IconButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.SELECTION)
                            onClose()
                        },
                        modifier = Modifier
                            .size(TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .pocketHoverAndFocusRing(
                                shape = CircleShape,
                                isDarkSurface = colors.isDark,
                            )
                            .testTag("workspaceSplit.closeButton")
                            .semantics { contentDescription = "Hide Inspector" },
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ViewSidebar,
                            contentDescription = "Hide Inspector",
                            tint = colors.Accent,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }
        }

        // 5-tab Mac-parity pill segmented strip (Info, Changes, Files, Artifacts, Terminal)
        Surface(
            shape = RoundedCornerShape(999.dp),
            color = trackBg,
            border = BorderStroke(0.75.dp, colors.Border),
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 12.dp, end = 12.dp, bottom = 10.dp)
                .testTag("workspaceSplit.tabPicker"),
        ) {
            Row(
                modifier = Modifier
                    .horizontalScroll(tabScrollState)
                    .selectableGroup()
                    .padding(3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                availableTabs.forEach { tab ->
                    val isSelected = tab == effectiveTab
                    val pillShape = RoundedCornerShape(999.dp)
                    val shortcutHint = when (tab) {
                        WorkspaceInspectorTab.DIFF -> "Ctrl+Shift+D"
                        WorkspaceInspectorTab.CODE -> "Ctrl+Shift+O"
                        else -> null
                    }
                    DesktopTooltipBox(
                        tooltipText = tab.wideTitle,
                        shortcutHint = shortcutHint,
                    ) {
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .widthIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                                .clip(pillShape)
                                .background(
                                    color = if (isSelected) colors.Background else Color.Transparent,
                                    shape = pillShape,
                                )
                                .pocketHoverAndFocusRing(
                                    shape = pillShape,
                                    isDarkSurface = colors.isDark,
                                    enabled = !isLocked,
                                )
                                .clickable(enabled = !isLocked, role = Role.Tab) {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    onSelectTab(tab)
                                }
                                .onGloballyPositioned { coords ->
                                    tabOffsets[tab] = coords.positionInParent().x.roundToInt()
                                }
                                .padding(horizontal = 14.dp)
                                .testTag("workspaceSplit.tab.${tab.wireValue}")
                                .semantics(mergeDescendants = true) {
                                    contentDescription = tab.wideTitle
                                    selected = isSelected
                                },
                        ) {
                            Text(
                                text = tab.wideTitle,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (isSelected) colors.Text else colors.TextDim,
                                maxLines = 1,
                            )
                        }
                    }
                }
            }
        }

        HorizontalDivider(color = colors.Border)
    }
}
