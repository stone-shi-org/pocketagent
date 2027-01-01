package com.shifamily.pocketagent.ui.tablet

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.ArrowForward
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.PushPin
import androidx.compose.material.icons.rounded.TabUnselected
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeNoteEditorStore
import com.shifamily.pocketagent.core.SessionTab
import com.shifamily.pocketagent.core.SessionTabClosePlanner
import com.shifamily.pocketagent.core.SessionTabDragLayout
import com.shifamily.pocketagent.core.SessionTabStatusResolver
import com.shifamily.pocketagent.core.SessionTabStore
import com.shifamily.pocketagent.core.TabFrameBounds
import com.shifamily.pocketagent.core.TabReorderDragState
import com.shifamily.pocketagent.core.TabUnsavedNoteSnapshot
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.ui.chrome.DesktopTooltipBox
import com.shifamily.pocketagent.ui.chrome.pocketSecondaryClick
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import kotlin.math.roundToInt

/**
 * Quiet, touch-sized per-window session tab strip for the wide Android tablet shell (`PA-453`,
 * mirroring iOS `IPadSessionTabBarView`).
 *
 * - Hidden completely when fewer than two tabs are open or while App Lock is active.
 * - Observes ONLY `tabStore.state` + filtered `tabStore.chromeRevision` (never raw streaming ticks
 *   or PTY `bufferRevision`), preventing tab-bar recomposition storms during active turns.
 * - Equal-width distribution for 2–3 tabs (`>= 360 dp`); horizontal scroll for 4+ tabs with
 *   automatic scroll-to-active.
 * - Displays orange (`NeedsYou`) and blue (`Active`) status dots including for LRU-evicted tabs.
 * - Host label appears only when open tabs span multiple Hub hosts.
 * - Touch targets `>= 48 dp` for both tab selection and close buttons; zero hover-only actions.
 * - Supports single-tap select, double-tap pin, long-press / right-click menu (`Keep Tab Open`,
 *   `Close`, `Close Others`, `Move Left`, `Move Right`, `Open in Adjacent Window`), drag-to-reorder
 *   with midpoint crossing, and TalkBack `Move Tab Left` / `Move Tab Right` custom actions.
 */
@Composable
fun TabletSessionTabBar(
    tabStore: SessionTabStore,
    homeStore: NativeHomeStore,
    noteEditorStore: NativeNoteEditorStore,
    attentionInboxStore: AttentionInboxStore,
    isLocked: Boolean,
    isMultiWindowSupported: Boolean,
    reducedMotion: Boolean,
    onSelectTab: (String) -> Unit,
    onPinPreviewTab: (String) -> Unit,
    onRequestCloseTab: (String) -> Unit,
    onRequestCloseOtherTabs: (String) -> Unit,
    onRequestOpenTabInNewWindow: (String) -> Unit,
    onMoveTab: (String, Int) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val tabState by tabStore.state.collectAsState()
    // Observe filtered chromeRevision so tab dots update when connected stores start/stop
    // streaming or request approvals, without subscribing to every streaming text delta.
    val chromeRevision by tabStore.chromeRevision.collectAsState()
    val homeState by homeStore.state.collectAsState()
    val noteEditorState by noteEditorStore.state.collectAsState()
    val inboxState by attentionInboxStore.state.collectAsState()

    if (isLocked || !tabState.shouldShowTabBar) {
        return
    }

    val colors = LocalPocketColors.current
    val density = LocalDensity.current
    val tabs = tabState.tabs
    val activeTabId = tabState.activeTabId
    val showHostLabels = tabState.spansMultipleHosts

    val unsavedNote = remember(isLocked, noteEditorState) {
        val vaultId = noteEditorState.vaultId
        if (isLocked || !noteEditorState.hasUnsavedChanges || vaultId.isNullOrBlank()) {
            null
        } else {
            TabUnsavedNoteSnapshot(
                vaultId = vaultId,
                hostId = noteEditorState.hostId,
                summary = noteEditorState.unsavedDraftSummary ?: "unsaved note",
                canSave = noteEditorState.canSave,
                hasConflict = noteEditorState.parkedConflict != null,
            )
        }
    }

    var dragState by remember { mutableStateOf(TabReorderDragState()) }
    val tabFrames = remember { mutableStateMapOf<String, TabFrameBounds>() }
    val scrollState = rememberScrollState()

    LaunchedEffect(isLocked) {
        if (isLocked) {
            dragState = dragState.cancelAll()
        }
    }
    LaunchedEffect(tabs) {
        val validIds = tabs.map { it.id }.toSet()
        dragState = dragState.reconcileTabs(validIds)
        val staleKeys = tabFrames.keys.filter { it !in validIds }
        staleKeys.forEach { tabFrames.remove(it) }
    }
    DisposableEffect(Unit) {
        onDispose {
            dragState = dragState.cancelAll()
        }
    }

    val trackBg = if (colors.isDark) {
        colors.SidebarSurface
    } else {
        colors.Elevated
    }
    val trackBorder = colors.Border

    Column(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = TabletWideLayoutPolicy.TAB_BAR_HEIGHT_DP.dp)
            .background(colors.Background)
            .testTag("tabletWide.sessionTabBar")
            .semantics { contentDescription = "Open tabs" },
    ) {
        BoxWithConstraints(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                .padding(horizontal = 12.dp, vertical = 2.dp),
        ) {
            val useEqualDistribution = tabs.size <= 3 && maxWidth >= 360.dp

            LaunchedEffect(activeTabId, useEqualDistribution, tabs.size) {
                if (!useEqualDistribution && activeTabId != null) {
                    val bounds = tabFrames[activeTabId]
                    if (bounds != null) {
                        val viewportPx = with(density) { maxWidth.toPx() }
                        val targetScroll = (bounds.midX - viewportPx / 2.0)
                            .roundToInt()
                            .coerceIn(0, scrollState.maxValue)
                        if (reducedMotion) {
                            scrollState.scrollTo(targetScroll)
                        } else {
                            scrollState.animateScrollTo(targetScroll)
                        }
                    }
                }
            }

            Surface(
                shape = RoundedCornerShape(999.dp),
                color = trackBg,
                border = BorderStroke(0.75.dp, trackBorder),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
            ) {
                val rowModifier = if (useEqualDistribution) {
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .selectableGroup()
                        .padding(2.dp)
                } else {
                    Modifier
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .horizontalScroll(scrollState)
                        .selectableGroup()
                        .padding(2.dp)
                }

                Row(
                    modifier = rowModifier,
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    tabs.forEachIndexed { index, tab ->
                        val title = SessionTabStatusResolver.resolveTitle(
                            tab = tab,
                            sessions = homeState.sessions,
                            shells = homeState.shells,
                            plannerChats = homeState.plannerChats,
                            vaults = homeState.vaults,
                        )
                        val dot = remember(
                            tab,
                            homeState.sessions,
                            homeState.shells,
                            homeState.plannerChats,
                            homeState.projects,
                            homeState.pendingApprovals,
                            inboxState.approvals,
                            inboxState.browserHelps,
                            chromeRevision,
                            isLocked,
                        ) {
                            SessionTabStatusResolver.resolveDot(
                                tab = tab,
                                sessions = homeState.sessions,
                                shells = homeState.shells,
                                plannerChats = homeState.plannerChats,
                                projects = homeState.projects,
                                pendingApprovals = homeState.pendingApprovals,
                                inboxApprovals = inboxState.approvals,
                                inboxBrowserHelps = inboxState.browserHelps,
                                connectedLiveStatus = tabStore.connectedLiveStatus(tab.id),
                                isLocked = isLocked,
                            )
                        }
                        val hostLabel = if (showHostLabels && !tab.hostId.isNullOrBlank()) {
                            homeState.hosts.firstOrNull { it.id == tab.hostId }?.label ?: tab.hostId
                        } else {
                            null
                        }
                        val isDirty = SessionTabClosePlanner.tabMatchesUnsavedNote(tab, unsavedNote)
                        val isActive = tab.id == activeTabId
                        val isDragging = dragState.draggingTabId == tab.id

                        val pillModifier = Modifier
                            .then(
                                if (useEqualDistribution) {
                                    Modifier.weight(1f)
                                } else {
                                    Modifier.widthIn(min = 136.dp, max = 248.dp)
                                },
                            )
                            .onGloballyPositioned { coords ->
                                tabFrames[tab.id] = TabFrameBounds(
                                    minX = coords.positionInParent().x.toDouble(),
                                    width = coords.size.width.toDouble(),
                                )
                            }
                            .then(
                                if (isDragging) {
                                    Modifier
                                        .zIndex(2f)
                                        .scale(if (reducedMotion) 1f else 1.02f)
                                        .alpha(0.92f)
                                        .offset {
                                            IntOffset(
                                                x = if (reducedMotion) 0 else dragState.dragTranslationX.roundToInt(),
                                                y = 0,
                                            )
                                        }
                                } else {
                                    Modifier.zIndex(0f)
                                },
                            )
                            .then(
                                if (useEqualDistribution && !isLocked) {
                                    Modifier.pointerInput(tab.id, tabs, isLocked) {
                                        var pointerX = 0.0
                                        detectHorizontalDragGestures(
                                            onDragStart = { startOffset ->
                                                val currentBounds = tabFrames[tab.id]
                                                pointerX = (currentBounds?.minX ?: 0.0) + startOffset.x
                                                dragState = dragState.beginDrag(tab.id, isLocked = isLocked).first
                                            },
                                            onDragEnd = {
                                                dragState = dragState.cancelAll()
                                            },
                                            onDragCancel = {
                                                dragState = dragState.cancelAll()
                                            },
                                            onHorizontalDrag = { change, dragAmount ->
                                                change.consume()
                                                pointerX += dragAmount
                                                val bounds = tabFrames[tab.id]
                                                val offset = if (bounds != null) {
                                                    (pointerX - bounds.midX).coerceIn(-28.0, 28.0)
                                                } else {
                                                    0.0
                                                }
                                                dragState = dragState.updateTranslation(offset)
                                                val orderedFrames = tabs.mapNotNull { tabFrames[it.id] }
                                                val currentIdx = tabs.indexOfFirst { it.id == tab.id }
                                                if (orderedFrames.size == tabs.size && currentIdx >= 0) {
                                                    val dest = SessionTabDragLayout.targetIndex(
                                                        pointerX = pointerX,
                                                        fromIndex = currentIdx,
                                                        tabFrames = orderedFrames,
                                                    )
                                                    if (dest != currentIdx) {
                                                        onHaptic(NativeHapticStyle.SELECTION)
                                                        onMoveTab(tab.id, dest)
                                                    }
                                                }
                                            },
                                        )
                                    }
                                } else {
                                    Modifier
                                },
                            )

                        TabletSessionTabPill(
                            tab = tab,
                            index = index,
                            totalCount = tabs.size,
                            title = title,
                            hostLabel = hostLabel,
                            dot = dot,
                            isActive = isActive,
                            isDirty = isDirty,
                            isLocked = isLocked,
                            isMultiWindowSupported = isMultiWindowSupported,
                            onSelect = {
                                dragState = dragState.cancelAll()
                                onHaptic(NativeHapticStyle.SELECTION)
                                onSelectTab(tab.id)
                            },
                            onDoubleTapPin = {
                                dragState = dragState.cancelAll()
                                onHaptic(NativeHapticStyle.SELECTION)
                                onPinPreviewTab(tab.id)
                                onSelectTab(tab.id)
                            },
                            onPin = {
                                onHaptic(NativeHapticStyle.SELECTION)
                                onPinPreviewTab(tab.id)
                            },
                            onClose = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onRequestCloseTab(tab.id)
                            },
                            onCloseOthers = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onRequestCloseOtherTabs(tab.id)
                            },
                            onOpenInNewWindow = {
                                onHaptic(NativeHapticStyle.SELECTION)
                                onRequestOpenTabInNewWindow(tab.id)
                            },
                            onMoveLeft = if (index > 0) {
                                {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    onMoveTab(tab.id, index - 1)
                                }
                            } else {
                                null
                            },
                            onMoveRight = if (index + 1 < tabs.size) {
                                {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    onMoveTab(tab.id, index + 1)
                                }
                            } else {
                                null
                            },
                            modifier = pillModifier,
                        )
                    }
                }
            }
        }

        HorizontalDivider(color = colors.Border.copy(alpha = 0.7f))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TabletSessionTabPill(
    tab: SessionTab,
    index: Int,
    totalCount: Int,
    title: String,
    hostLabel: String?,
    dot: com.shifamily.pocketagent.core.TabletSidebarTrailingDot,
    isActive: Boolean,
    isDirty: Boolean,
    isLocked: Boolean,
    isMultiWindowSupported: Boolean,
    onSelect: () -> Unit,
    onDoubleTapPin: () -> Unit,
    onPin: () -> Unit,
    onClose: () -> Unit,
    onCloseOthers: () -> Unit,
    onOpenInNewWindow: () -> Unit,
    onMoveLeft: (() -> Unit)?,
    onMoveRight: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val interactionSource = remember { MutableInteractionSource() }
    val isHovered by interactionSource.collectIsHoveredAsState()
    var menuExpanded by remember { mutableStateOf(false) }

    val showCloseButton = isActive || isHovered || isDirty
    val pillShape = RoundedCornerShape(999.dp)
    val pillBg = when {
        isActive -> colors.Background
        isHovered -> colors.Text.copy(alpha = 0.06f)
        else -> Color.Transparent
    }
    val pillBorder = when {
        isActive -> colors.BorderStrong
        else -> Color.Transparent
    }

    val a11yLabel = remember(title, tab.kind, dot, tab.isPreview, isDirty, hostLabel) {
        SessionTabStatusResolver.accessibilityLabel(
            title = title,
            kind = tab.kind,
            dot = dot,
            isPreview = tab.isPreview,
            hasUnsavedNote = isDirty,
            hostLabel = hostLabel,
        )
    }

    val tooltipText = remember(title, hostLabel, tab.isPreview, isDirty) {
        buildString {
            if (!hostLabel.isNullOrBlank()) append("$hostLabel · ")
            append(title)
            if (tab.isPreview) append(" (Preview — double-tap to keep open)")
            if (isDirty) append(" · Unsaved edits")
        }
    }

    DesktopTooltipBox(
        tooltipText = tooltipText,
        modifier = modifier,
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                .clip(pillShape)
                .background(pillBg, pillShape)
                .then(
                    if (pillBorder != Color.Transparent) {
                        Modifier.border(0.75.dp, pillBorder, pillShape)
                    } else {
                        Modifier
                    },
                )
                .hoverable(interactionSource = interactionSource, enabled = !isLocked)
                .pocketHoverAndFocusRing(
                    shape = pillShape,
                    isDarkSurface = colors.isDark,
                    enabled = !isLocked,
                )
                .pocketSecondaryClick(enabled = !isLocked) { menuExpanded = true }
                .testTag("tabletWide.sessionTabBar.tab.${tab.id}"),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                        .combinedClickable(
                            enabled = !isLocked,
                            role = Role.Tab,
                            onClick = onSelect,
                            onDoubleClick = onDoubleTapPin,
                            onLongClick = { menuExpanded = true },
                        )
                        .padding(start = 12.dp, end = if (showCloseButton) 2.dp else 12.dp)
                        .semantics(mergeDescendants = true) {
                            contentDescription = a11yLabel
                            selected = isActive
                            stateDescription = "Tab ${index + 1} of $totalCount"
                            val actions = mutableListOf<CustomAccessibilityAction>()
                            if (onMoveLeft != null) {
                                actions.add(CustomAccessibilityAction("Move Tab Left") { onMoveLeft(); true })
                            }
                            if (onMoveRight != null) {
                                actions.add(CustomAccessibilityAction("Move Tab Right") { onMoveRight(); true })
                            }
                            if (tab.isPreview) {
                                actions.add(CustomAccessibilityAction("Keep Tab Open") { onPin(); true })
                            }
                            actions.add(CustomAccessibilityAction("Close Tab") { onClose(); true })
                            if (totalCount >= 2) {
                                actions.add(CustomAccessibilityAction("Close Other Tabs") { onCloseOthers(); true })
                            }
                            customActions = actions
                        },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    TabletSidebarTrailingDotView(dot)

                    if (!hostLabel.isNullOrBlank()) {
                        Text(
                            text = hostLabel,
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }

                    Text(
                        text = title,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = if (isActive) FontWeight.Medium else FontWeight.Normal,
                        fontStyle = if (tab.isPreview) FontStyle.Italic else FontStyle.Normal,
                        color = if (isActive) colors.Text else colors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                }

                if (showCloseButton) {
                    DesktopTooltipBox(
                        tooltipText = if (isDirty) "Close $title (unsaved edits)" else "Close Tab",
                        shortcutHint = "Ctrl+W",
                    ) {
                        IconButton(
                            onClick = onClose,
                            enabled = !isLocked,
                            modifier = Modifier
                                .size(TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                                .pocketHoverAndFocusRing(
                                    shape = CircleShape,
                                    isDarkSurface = colors.isDark,
                                    enabled = !isLocked,
                                )
                                .testTag("tabletWide.sessionTabBar.close.${tab.id}")
                                .semantics {
                                    contentDescription = if (isDirty) {
                                        "Close $title, unsaved edits"
                                    } else {
                                        "Close $title"
                                    }
                                },
                        ) {
                            if (isDirty && !isHovered && !isActive) {
                                Box(
                                    modifier = Modifier
                                        .size(7.dp)
                                        .background(colors.TextDim.copy(alpha = 0.85f), CircleShape),
                                )
                            } else {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = null,
                                    tint = colors.TextDim,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }
                }
            }

            TabletSessionTabContextMenu(
                expanded = menuExpanded && !isLocked,
                isPreview = tab.isPreview,
                canCloseOthers = totalCount >= 2,
                isMultiWindowSupported = isMultiWindowSupported,
                canMoveLeft = onMoveLeft != null,
                canMoveRight = onMoveRight != null,
                onDismiss = { menuExpanded = false },
                onPin = {
                    menuExpanded = false
                    onPin()
                },
                onClose = {
                    menuExpanded = false
                    onClose()
                },
                onCloseOthers = {
                    menuExpanded = false
                    onCloseOthers()
                },
                onMoveLeft = {
                    menuExpanded = false
                    onMoveLeft?.invoke()
                },
                onMoveRight = {
                    menuExpanded = false
                    onMoveRight?.invoke()
                },
                onOpenInNewWindow = {
                    menuExpanded = false
                    onOpenInNewWindow()
                },
            )
        }
    }
}

@Composable
private fun TabletSessionTabContextMenu(
    expanded: Boolean,
    isPreview: Boolean,
    canCloseOthers: Boolean,
    isMultiWindowSupported: Boolean,
    canMoveLeft: Boolean,
    canMoveRight: Boolean,
    onDismiss: () -> Unit,
    onPin: () -> Unit,
    onClose: () -> Unit,
    onCloseOthers: () -> Unit,
    onMoveLeft: () -> Unit,
    onMoveRight: () -> Unit,
    onOpenInNewWindow: () -> Unit,
) {
    DropdownMenu(
        expanded = expanded,
        onDismissRequest = onDismiss,
    ) {
        if (isPreview) {
            DropdownMenuItem(
                text = { Text("Keep Tab Open") },
                leadingIcon = { Icon(Icons.Rounded.PushPin, contentDescription = null, modifier = Modifier.size(18.dp)) },
                onClick = onPin,
            )
            HorizontalDivider()
        }

        DropdownMenuItem(
            text = { Text("Close") },
            leadingIcon = { Icon(Icons.Rounded.Close, contentDescription = null, modifier = Modifier.size(18.dp)) },
            onClick = onClose,
        )

        DropdownMenuItem(
            text = { Text("Close Others") },
            leadingIcon = { Icon(Icons.Rounded.TabUnselected, contentDescription = null, modifier = Modifier.size(18.dp)) },
            enabled = canCloseOthers,
            onClick = onCloseOthers,
        )

        if (canMoveLeft || canMoveRight) {
            HorizontalDivider()
            if (canMoveLeft) {
                DropdownMenuItem(
                    text = { Text("Move Tab Left") },
                    leadingIcon = {
                        Icon(
                            Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp),
                        )
                    },
                    onClick = onMoveLeft,
                )
            }
            if (canMoveRight) {
                DropdownMenuItem(
                    text = { Text("Move Tab Right") },
                    leadingIcon = {
                        Icon(
                            Icons.AutoMirrored.Rounded.ArrowForward,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp),
                        )
                    },
                    onClick = onMoveRight,
                )
            }
        }

        if (isMultiWindowSupported) {
            HorizontalDivider()
            DropdownMenuItem(
                text = { Text("Open in Adjacent Window") },
                leadingIcon = {
                    Icon(
                        Icons.AutoMirrored.Rounded.OpenInNew,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                },
                onClick = onOpenInNewWindow,
            )
        }
    }
}
