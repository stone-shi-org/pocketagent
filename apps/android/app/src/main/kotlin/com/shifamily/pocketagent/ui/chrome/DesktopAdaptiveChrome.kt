package com.shifamily.pocketagent.ui.chrome

import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.MenuOpen
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material.icons.outlined.Inbox
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.ChatBubbleOutline
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Memory
import androidx.compose.material.icons.rounded.Menu
import androidx.compose.material.icons.rounded.MoreHoriz
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.VerticalDivider
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.isSecondaryPressed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.DesktopChromeMode
import com.shifamily.pocketagent.core.DesktopChromePolicy
import com.shifamily.pocketagent.core.DesktopContextMenuActionKind
import com.shifamily.pocketagent.core.DesktopContextMenuItem
import com.shifamily.pocketagent.core.DesktopHeaderAction
import com.shifamily.pocketagent.core.DesktopWindowLaunchTarget
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeDockStateMachine
import com.shifamily.pocketagent.core.NativeDockTab
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing

/**
 * Secondary pointer button (mouse right-click) listener for Android Desktop Mode,
 * Samsung DeX, ChromeOS, and tablets with attached mice/trackpads (`PA-390`).
 *
 * Pair with `Modifier.combinedClickable(onLongClick = ...)` so touch and mouse
 * both trigger context menus seamlessly.
 */
fun Modifier.pocketSecondaryClick(
    enabled: Boolean = true,
    onSecondaryClick: () -> Unit,
): Modifier = if (!enabled) {
    this
} else {
    this.pointerInput(enabled) {
        awaitPointerEventScope {
            while (true) {
                val event = awaitPointerEvent()
                if (event.type == PointerEventType.Press && event.buttons.isSecondaryPressed) {
                    event.changes.forEach { it.consume() }
                    onSecondaryClick()
                }
            }
        }
    }
}

/** Material 3 hover tooltip wrapper for desktop/DeX/ChromeOS chrome controls (`PA-390`). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DesktopTooltipBox(
    tooltipText: String,
    shortcutHint: String? = null,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val label = if (!shortcutHint.isNullOrBlank() && !tooltipText.contains(shortcutHint)) {
        "$tooltipText ($shortcutHint)"
    } else {
        tooltipText
    }
    // Wrap TooltipBox in a root Box carrying `modifier` so ParentDataModifiers from callers
    // (such as RowScope.weight, BoxScope.align, zIndex, offset, and onGloballyPositioned)
    // always attach to the direct child of the parent layout container (`PA-454`).
    Box(modifier = modifier) {
        TooltipBox(
            positionProvider = TooltipDefaults.rememberPlainTooltipPositionProvider(),
            tooltip = {
                PlainTooltip {
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelSmall,
                        maxLines = 1,
                    )
                }
            },
            state = rememberTooltipState(),
            content = content,
        )
    }
}

/** Material 3 right-click / long-press context menu with optional monospace keyboard shortcut hints. */
@Composable
fun DesktopContextMenuDropdown(
    expanded: Boolean,
    items: List<DesktopContextMenuItem>,
    onDismiss: () -> Unit,
    onSelect: (DesktopContextMenuActionKind) -> Unit,
    testTagPrefix: String = "desktop.contextMenu",
) {
    DropdownMenu(
        expanded = expanded && items.isNotEmpty(),
        onDismissRequest = onDismiss,
        modifier = Modifier.testTag(testTagPrefix),
    ) {
        for (item in items) {
            DropdownMenuItem(
                text = {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = item.label,
                            style = MaterialTheme.typography.bodyMedium,
                            color = PocketColors.Text,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        val hint = item.shortcutHint
                        if (!hint.isNullOrBlank()) {
                            Text(
                                text = hint,
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = PocketColors.TextDim,
                            )
                        }
                    }
                },
                onClick = {
                    onDismiss()
                    onSelect(item.kind)
                },
                modifier = Modifier.testTag("$testTagPrefix.${item.kind.name}"),
            )
        }
    }
}

/**
 * Compact desktop-class window header bar rendered on tablets, unfolded foldables,
 * Samsung DeX, Android Desktop Mode, and ChromeOS (`PA-390`).
 *
 * Provides persistent sidebar collapse toggle, server identity chip with right-click context menu,
 * and one-click hover-tooltipped **Quick Capture**, **Command Palette**, **Diff**, **Reload**,
 * **New Window** (with right-click Notes / Terminal / Agents presets), and opt-in **Floating Bubble**
 * actions. Strictly disabled/hidden while App Lock is active.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun DesktopWindowHeaderBar(
    chromeMode: DesktopChromeMode,
    serverName: String,
    serverKindLabel: String,
    windowSubtitle: String? = null,
    colorBadge: HostColorBadgeInfo? = null,
    hasLoadError: Boolean,
    isAppLockEnabled: Boolean,
    isLocked: Boolean,
    isDarkSurface: Boolean,
    supportsMultiWindow: Boolean,
    isBubblesEnabled: Boolean,
    isSidebarCollapsed: Boolean,
    isSecondaryWindow: Boolean = false,
    hasDiffTarget: Boolean = true,
    onToggleSidebar: () -> Unit = {},
    onOpenServerSwitcher: () -> Unit = {},
    onQuickCapture: () -> Unit = {},
    onOpenCommandPalette: () -> Unit = {},
    onOpenDiff: () -> Unit = {},
    onReload: () -> Unit = {},
    onOpenNewWindow: (DesktopWindowLaunchTarget) -> Unit = {},
    onPinFloatingBubble: () -> Unit = {},
    onOpenKeyboardShortcuts: () -> Unit = {},
    onCloseWindow: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val actions = remember(
        chromeMode,
        isLocked,
        supportsMultiWindow,
        isBubblesEnabled,
        isSidebarCollapsed,
        isSecondaryWindow,
        hasDiffTarget,
    ) {
        DesktopChromePolicy.headerActions(
            chromeMode = chromeMode,
            isLocked = isLocked,
            hasActiveServer = true,
            supportsMultiWindow = supportsMultiWindow,
            isBubblesEnabled = isBubblesEnabled,
            isSidebarCollapsed = isSidebarCollapsed,
            isSecondaryWindow = isSecondaryWindow,
            hasDiffTarget = hasDiffTarget,
        )
    }
    if (actions.isEmpty()) return

    val headerContextMenuItems = remember(isLocked, supportsMultiWindow, isBubblesEnabled, isSecondaryWindow) {
        DesktopChromePolicy.buildHeaderContextMenu(
            isLocked = isLocked,
            supportsMultiWindow = supportsMultiWindow,
            isBubblesEnabled = isBubblesEnabled,
            isSecondaryWindow = isSecondaryWindow,
        )
    }

    var showHeaderContextMenu by remember { mutableStateOf(false) }
    var showNewWindowMenu by remember { mutableStateOf(false) }

    val bgColor = if (isDarkSurface) Color(0xFF12161D) else Color(0xFFF7F8FA)
    val fgColor = if (isDarkSurface) PocketColors.ConsoleText else PocketColors.Text
    val subFgColor = if (isDarkSurface) PocketColors.ConsoleText.copy(alpha = 0.72f) else PocketColors.TextDim
    val borderColor = if (isDarkSurface) Color.White.copy(alpha = 0.12f) else PocketColors.Border

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(bgColor)
            .testTag("desktop.headerBar"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(DesktopChromePolicy.HEADER_HEIGHT_DP.dp)
                .padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            // Start: sidebar collapse button + server identity pill (click -> switcher, right-click -> context menu)
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (!isSecondaryWindow) {
                    val toggleTooltip = if (isSidebarCollapsed) "Expand sidebar" else "Collapse sidebar"
                    DesktopTooltipBox(tooltipText = toggleTooltip) {
                        IconButton(
                            onClick = {
                                if (!isLocked) {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    onToggleSidebar()
                                }
                            },
                            enabled = !isLocked,
                            modifier = Modifier
                                .size(32.dp)
                                .pocketHoverAndFocusRing(
                                    shape = RoundedCornerShape(8.dp),
                                    isDarkSurface = isDarkSurface,
                                    enabled = !isLocked,
                                )
                                .testTag("desktop.header.toggleSidebar")
                                .semantics { contentDescription = toggleTooltip },
                        ) {
                            Icon(
                                imageVector = if (isSidebarCollapsed) Icons.Rounded.Menu else Icons.AutoMirrored.Rounded.MenuOpen,
                                contentDescription = null,
                                tint = subFgColor,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }

                Box {
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(8.dp),
                                isDarkSurface = isDarkSurface,
                                enabled = !isLocked,
                            )
                            .pocketSecondaryClick(enabled = !isLocked) {
                                showHeaderContextMenu = true
                            }
                            .combinedClickable(
                                enabled = !isLocked,
                                onClick = {
                                    if (!isLocked) {
                                        if (!isSecondaryWindow) {
                                            onOpenServerSwitcher()
                                        } else {
                                            showHeaderContextMenu = true
                                        }
                                    }
                                },
                                onLongClick = {
                                    if (!isLocked) {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        showHeaderContextMenu = true
                                    }
                                },
                            )
                            .padding(horizontal = 8.dp, vertical = 4.dp)
                            .testTag(if (isSecondaryWindow) "desktop.header.windowTitle" else "shell.serverSwitcherButton")
                            .semantics {
                                contentDescription = if (isSecondaryWindow) {
                                    "Window menu for $serverName"
                                } else {
                                    "Open Server Switcher"
                                }
                            },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .background(
                                    if (hasLoadError) PocketColors.Danger else PocketColors.Ok,
                                    CircleShape,
                                ),
                        )
                        Text(
                            text = if (!windowSubtitle.isNullOrBlank()) "$serverName · $windowSubtitle" else serverName,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = fgColor,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (colorBadge != null) {
                            HostColorBadgePill(
                                badge = colorBadge,
                                isDarkSurface = isDarkSurface,
                                compact = true,
                            )
                        }
                        if (isAppLockEnabled) {
                            Icon(
                                imageVector = Icons.Rounded.Lock,
                                contentDescription = "App Lock enabled",
                                tint = subFgColor,
                                modifier = Modifier.size(13.dp),
                            )
                        }
                        if (!isSecondaryWindow) {
                            Icon(
                                imageVector = Icons.Rounded.KeyboardArrowDown,
                                contentDescription = null,
                                tint = subFgColor,
                                modifier = Modifier.size(15.dp),
                            )
                        }
                        if (chromeMode == DesktopChromeMode.DESKTOP_FULL && windowSubtitle.isNullOrBlank()) {
                            Text(
                                text = serverKindLabel,
                                style = MaterialTheme.typography.labelSmall,
                                color = subFgColor,
                                maxLines = 1,
                            )
                        }
                    }

                    DesktopContextMenuDropdown(
                        expanded = showHeaderContextMenu,
                        items = headerContextMenuItems,
                        onDismiss = { showHeaderContextMenu = false },
                        onSelect = { kind ->
                            when (kind) {
                                DesktopContextMenuActionKind.COMMAND_PALETTE -> onOpenCommandPalette()
                                DesktopContextMenuActionKind.RELOAD -> onReload()
                                DesktopContextMenuActionKind.NEW_NOTES_WINDOW -> onOpenNewWindow(DesktopWindowLaunchTarget.NOTES)
                                DesktopContextMenuActionKind.NEW_AGENTS_WINDOW -> onOpenNewWindow(DesktopWindowLaunchTarget.AGENTS)
                                DesktopContextMenuActionKind.NEW_TERMINAL_WINDOW -> onOpenNewWindow(DesktopWindowLaunchTarget.TERMINAL)
                                DesktopContextMenuActionKind.PIN_CHAT_BUBBLE -> onPinFloatingBubble()
                                DesktopContextMenuActionKind.KEYBOARD_SHORTCUTS -> onOpenKeyboardShortcuts()
                                DesktopContextMenuActionKind.SWITCH_SERVER -> onOpenServerSwitcher()
                                DesktopContextMenuActionKind.CLOSE_WINDOW -> onCloseWindow?.invoke()
                                DesktopContextMenuActionKind.OPEN_HERE,
                                DesktopContextMenuActionKind.OPEN_IN_NEW_WINDOW,
                                -> Unit
                            }
                        },
                        testTagPrefix = "desktop.headerContextMenu",
                    )
                }
            }

            // End: compact hover-tooltipped action cluster
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                for (spec in actions) {
                    if (spec.action == DesktopHeaderAction.TOGGLE_SIDEBAR) continue
                    when (spec.action) {
                        DesktopHeaderAction.QUICK_CAPTURE -> {
                            DesktopHeaderIconButton(
                                icon = Icons.Rounded.Add,
                                contentDesc = spec.label,
                                tooltip = spec.tooltip,
                                shortcutHint = spec.shortcutHint,
                                tint = PocketColors.Accent,
                                isDarkSurface = isDarkSurface,
                                enabled = !isLocked,
                                testTag = "desktop.header.quickCapture",
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onQuickCapture()
                                },
                            )
                        }

                        DesktopHeaderAction.COMMAND_PALETTE -> {
                            DesktopHeaderIconButton(
                                icon = Icons.Rounded.Search,
                                contentDesc = spec.label,
                                tooltip = spec.tooltip,
                                shortcutHint = spec.shortcutHint,
                                tint = fgColor,
                                isDarkSurface = isDarkSurface,
                                enabled = !isLocked,
                                testTag = "desktop.header.commandPalette",
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onOpenCommandPalette()
                                },
                            )
                        }

                        DesktopHeaderAction.DIFF -> {
                            val diffEnabled = !isLocked && spec.enabled
                            DesktopHeaderIconButton(
                                icon = Icons.Rounded.Difference,
                                contentDesc = spec.label,
                                tooltip = spec.tooltip,
                                shortcutHint = spec.shortcutHint,
                                tint = if (diffEnabled) fgColor else subFgColor.copy(alpha = 0.45f),
                                isDarkSurface = isDarkSurface,
                                enabled = diffEnabled,
                                testTag = "desktop.header.diff",
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onOpenDiff()
                                },
                            )
                        }

                        DesktopHeaderAction.RELOAD -> {
                            DesktopHeaderIconButton(
                                icon = Icons.Rounded.Refresh,
                                contentDesc = spec.label,
                                tooltip = spec.tooltip,
                                shortcutHint = spec.shortcutHint,
                                tint = fgColor,
                                isDarkSurface = isDarkSurface,
                                enabled = !isLocked,
                                testTag = "desktop.header.reload",
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onReload()
                                },
                            )
                        }

                        DesktopHeaderAction.NEW_WINDOW -> {
                            Box {
                                DesktopTooltipBox(
                                    tooltipText = spec.tooltip,
                                    shortcutHint = spec.shortcutHint,
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(32.dp)
                                            .clip(RoundedCornerShape(8.dp))
                                            .pocketHoverAndFocusRing(
                                                shape = RoundedCornerShape(8.dp),
                                                isDarkSurface = isDarkSurface,
                                                enabled = !isLocked,
                                            )
                                            .pocketSecondaryClick(enabled = !isLocked) {
                                                showNewWindowMenu = true
                                            }
                                            .combinedClickable(
                                                enabled = !isLocked,
                                                role = Role.Button,
                                                onClick = {
                                                    onHaptic(NativeHapticStyle.LIGHT)
                                                    onOpenNewWindow(DesktopWindowLaunchTarget.CURRENT_PAGE)
                                                },
                                                onLongClick = {
                                                    onHaptic(NativeHapticStyle.LIGHT)
                                                    showNewWindowMenu = true
                                                },
                                            )
                                            .testTag("desktop.header.newWindow")
                                            .semantics { contentDescription = spec.tooltip },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Icon(
                                            imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                                            contentDescription = null,
                                            tint = fgColor,
                                            modifier = Modifier.size(17.dp),
                                        )
                                    }
                                }

                                DropdownMenu(
                                    expanded = showNewWindowMenu && !isLocked,
                                    onDismissRequest = { showNewWindowMenu = false },
                                    modifier = Modifier.testTag("desktop.newWindowMenu"),
                                ) {
                                    listOf(
                                        DesktopWindowLaunchTarget.CURRENT_PAGE,
                                        DesktopWindowLaunchTarget.NOTES,
                                        DesktopWindowLaunchTarget.AGENTS,
                                        DesktopWindowLaunchTarget.TERMINAL,
                                    ).forEach { target ->
                                        DropdownMenuItem(
                                            text = { Text(target.label, style = MaterialTheme.typography.bodyMedium) },
                                            onClick = {
                                                showNewWindowMenu = false
                                                onOpenNewWindow(target)
                                            },
                                            modifier = Modifier.testTag("desktop.newWindowMenu.${target.name}"),
                                        )
                                    }
                                }
                            }
                        }

                        DesktopHeaderAction.PIN_BUBBLE -> {
                            DesktopHeaderIconButton(
                                icon = Icons.Rounded.ChatBubbleOutline,
                                contentDesc = spec.label,
                                tooltip = spec.tooltip,
                                shortcutHint = spec.shortcutHint,
                                tint = PocketColors.Accent,
                                isDarkSurface = isDarkSurface,
                                enabled = !isLocked,
                                testTag = "desktop.header.pinBubble",
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onPinFloatingBubble()
                                },
                            )
                        }

                        DesktopHeaderAction.SERVER_SWITCHER,
                        DesktopHeaderAction.TOGGLE_SIDEBAR,
                        -> Unit
                    }
                }

                if (isSecondaryWindow && onCloseWindow != null) {
                    DesktopHeaderIconButton(
                        icon = Icons.Rounded.Close,
                        contentDesc = "Close Window",
                        tooltip = "Close Window",
                        shortcutHint = null,
                        tint = subFgColor,
                        isDarkSurface = isDarkSurface,
                        enabled = true,
                        testTag = "desktop.header.closeWindow",
                        onClick = onCloseWindow,
                    )
                }
            }
        }
        HorizontalDivider(color = borderColor)
    }
}

@Composable
private fun DesktopHeaderIconButton(
    icon: ImageVector,
    contentDesc: String,
    tooltip: String,
    shortcutHint: String?,
    tint: Color,
    isDarkSurface: Boolean,
    enabled: Boolean,
    testTag: String,
    onClick: () -> Unit,
) {
    DesktopTooltipBox(
        tooltipText = tooltip,
        shortcutHint = shortcutHint,
    ) {
        IconButton(
            onClick = { if (enabled) onClick() },
            enabled = enabled,
            modifier = Modifier
                .size(32.dp)
                .pocketHoverAndFocusRing(
                    shape = RoundedCornerShape(8.dp),
                    isDarkSurface = isDarkSurface,
                    enabled = enabled,
                )
                .testTag(testTag)
                .semantics { contentDescription = tooltip },
        ) {
            Icon(
                imageVector = icon,
                contentDescription = contentDesc,
                tint = tint,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

/**
 * Persistent collapsible desktop sidebar rendered on tablets, unfolded foldables,
 * Samsung DeX, Android Desktop Mode, and ChromeOS (`PA-390`).
 *
 * - Smoothly collapses between a compact 76dp rail (with hover tooltips) and an expanded
 *   216dp desktop sidebar (showing labels, badges, and `Ctrl+1..4` shortcut hints).
 * - Every tab supports mouse right-click (`pocketSecondaryClick`) and touch long-press
 *   context menus (**Open Here**, **Open in New Window**, **Pin as Floating Bubble**).
 * - Strictly disables all interactions when App Lock is active.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun DesktopCollapsibleSidebar(
    state: NativeDockStateMachine,
    collapsed: Boolean,
    isDarkSurface: Boolean,
    isVoiceActive: Boolean,
    supportsMultiWindow: Boolean,
    isBubblesEnabled: Boolean,
    reducedMotion: Boolean = false,
    onSelectTab: (NativeDockTab) -> Unit,
    onOpenTabInNewWindow: (NativeDockTab) -> Unit,
    onPinTabAsBubble: (NativeDockTab) -> Unit,
    onOpenInbox: () -> Unit,
    onTriggerVoice: () -> Unit,
    onOpenCommandPalette: () -> Unit,
    onOpenNewWindow: () -> Unit,
    onOpenServerSwitcher: () -> Unit,
    onQuickCapture: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
    modifier: Modifier = Modifier,
) {
    val containerColor = if (isDarkSurface) Color(0xFF12161D) else Color(0xFFF7F8FA)
    val borderColor = if (isDarkSurface) Color.White.copy(alpha = 0.12f) else PocketColors.Border
    val fgColor = if (isDarkSurface) Color.White else PocketColors.Text
    val inactiveFg = if (isDarkSurface) Color.White.copy(alpha = 0.72f) else PocketColors.TextDim
    val activeBg = if (isDarkSurface) PocketColors.Accent.copy(alpha = 0.24f) else PocketColors.Accent.copy(alpha = 0.12f)

    val targetWidth = if (collapsed) {
        DesktopChromePolicy.SIDEBAR_COLLAPSED_WIDTH_DP.dp
    } else {
        DesktopChromePolicy.SIDEBAR_EXPANDED_WIDTH_DP.dp
    }
    val sidebarWidth by animateDpAsState(
        targetValue = targetWidth,
        animationSpec = tween(durationMillis = if (reducedMotion) 0 else 180),
        label = "desktopSidebarWidth",
    )

    Row(
        modifier = modifier
            .fillMaxHeight()
            .testTag("rail.container"),
    ) {
        Column(
            modifier = Modifier
                .width(sidebarWidth)
                .fillMaxHeight()
                .background(containerColor)
                .padding(horizontal = 10.dp, vertical = 10.dp)
                .testTag(if (collapsed) "desktop.sidebar.collapsed" else "desktop.sidebar.expanded"),
            horizontalAlignment = if (collapsed) Alignment.CenterHorizontally else Alignment.Start,
        ) {
            // Primary Quick Capture action
            DesktopTooltipBox(
                tooltipText = "Quick Capture to Notes",
            ) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = PocketColors.Accent,
                    contentColor = PocketColors.OnAccent,
                    shadowElevation = 2.dp,
                    modifier = Modifier
                        .then(if (collapsed) Modifier.size(44.dp) else Modifier.fillMaxWidth().height(42.dp))
                        .clip(RoundedCornerShape(12.dp))
                        .pocketHoverAndFocusRing(
                            shape = RoundedCornerShape(12.dp),
                            isDarkSurface = true,
                            enabled = !state.isLocked,
                        )
                        .combinedClickable(
                            enabled = !state.isLocked,
                            role = Role.Button,
                            onClick = {
                                if (!state.isLocked) {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onQuickCapture()
                                }
                            },
                        )
                        .testTag("rail.quickCaptureButton")
                        .semantics { contentDescription = "Quick capture to Notes" },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = if (collapsed) 0.dp else 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Add,
                            contentDescription = null,
                            modifier = Modifier.size(20.dp),
                        )
                        if (!collapsed) {
                            Spacer(modifier = Modifier.width(8.dp))
                            Text(
                                text = "Quick Capture",
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }

            Spacer(modifier = Modifier.height(10.dp))

            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                horizontalAlignment = if (collapsed) Alignment.CenterHorizontally else Alignment.Start,
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                for (tab in state.visibleTabs) {
                    val isActive = state.nav.activeTab == tab
                    val badgeText = if (tab == NativeDockTab.AGENTS) state.pendingApprovalsBadgeText else null
                    val showRunningDot = tab == NativeDockTab.AGENTS && badgeText == null && state.nav.runningAgents > 0
                    val shortcutHint = DesktopChromePolicy.shortcutHintForTab(tab)
                    val tabContextItems = remember(tab, state.isLocked, supportsMultiWindow, isBubblesEnabled) {
                        DesktopChromePolicy.buildTabContextMenu(
                            tab = tab,
                            isLocked = state.isLocked,
                            supportsMultiWindow = supportsMultiWindow,
                            isBubblesEnabled = isBubblesEnabled,
                        )
                    }
                    var showTabMenu by remember(tab) { mutableStateOf(false) }

                    Box(modifier = Modifier.fillMaxWidth()) {
                        DesktopTooltipBox(
                            tooltipText = tab.title,
                            shortcutHint = shortcutHint,
                        ) {
                            SidebarItemRow(
                                icon = sidebarTabIcon(tab, active = isActive),
                                label = tab.title,
                                shortcutHint = if (collapsed) null else shortcutHint,
                                badgeText = badgeText,
                                showRunningDot = showRunningDot,
                                selected = isActive,
                                collapsed = collapsed,
                                isDarkSurface = isDarkSurface,
                                activeBg = activeBg,
                                fgColor = if (isActive) PocketColors.Accent else inactiveFg,
                                enabled = !state.isLocked,
                                testTag = "rail.tab.${tab.wireValue}",
                                badgeTestTag = if (badgeText != null) "rail.agentsBadge" else null,
                                onClick = {
                                    if (!state.isLocked) {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        onSelectTab(tab)
                                    }
                                },
                                onSecondaryOrLongClick = {
                                    if (!state.isLocked && tabContextItems.isNotEmpty()) {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        showTabMenu = true
                                    }
                                },
                            )
                        }

                        DesktopContextMenuDropdown(
                            expanded = showTabMenu,
                            items = tabContextItems,
                            onDismiss = { showTabMenu = false },
                            onSelect = { kind ->
                                when (kind) {
                                    DesktopContextMenuActionKind.OPEN_HERE -> onSelectTab(tab)
                                    DesktopContextMenuActionKind.OPEN_IN_NEW_WINDOW -> onOpenTabInNewWindow(tab)
                                    DesktopContextMenuActionKind.PIN_CHAT_BUBBLE -> onPinTabAsBubble(tab)
                                    else -> Unit
                                }
                            },
                            testTagPrefix = "desktop.tabContextMenu.${tab.wireValue}",
                        )
                    }
                }

                HorizontalDivider(
                    color = borderColor,
                    modifier = Modifier.padding(vertical = 6.dp),
                )

                DesktopTooltipBox(tooltipText = "Attention Inbox") {
                    SidebarItemRow(
                        icon = if (state.nav.pendingApprovals > 0) Icons.Rounded.Inbox else Icons.Outlined.Inbox,
                        label = "Inbox",
                        shortcutHint = null,
                        badgeText = state.pendingApprovalsBadgeText,
                        showRunningDot = false,
                        selected = false,
                        collapsed = collapsed,
                        isDarkSurface = isDarkSurface,
                        activeBg = activeBg,
                        fgColor = if (state.nav.pendingApprovals > 0) PocketColors.Danger else inactiveFg,
                        enabled = !state.isLocked,
                        testTag = "rail.inboxButton",
                        onClick = {
                            if (!state.isLocked) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onOpenInbox()
                            }
                        },
                    )
                }

                DesktopTooltipBox(tooltipText = if (isVoiceActive) "Voice session active" else "Voice Mode") {
                    SidebarItemRow(
                        icon = Icons.Rounded.GraphicEq,
                        label = "Voice",
                        shortcutHint = null,
                        badgeText = null,
                        showRunningDot = isVoiceActive,
                        selected = isVoiceActive,
                        collapsed = collapsed,
                        isDarkSurface = isDarkSurface,
                        activeBg = activeBg,
                        fgColor = if (isVoiceActive) PocketColors.Danger else PocketColors.Accent,
                        enabled = !state.isLocked,
                        testTag = "rail.voiceButton",
                        onClick = {
                            if (!state.isLocked) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onTriggerVoice()
                            }
                        },
                    )
                }

                DesktopTooltipBox(tooltipText = "Command Palette", shortcutHint = "Ctrl+K") {
                    SidebarItemRow(
                        icon = Icons.Rounded.Search,
                        label = "Search",
                        shortcutHint = if (collapsed) null else "Ctrl+K",
                        badgeText = null,
                        showRunningDot = false,
                        selected = false,
                        collapsed = collapsed,
                        isDarkSurface = isDarkSurface,
                        activeBg = activeBg,
                        fgColor = inactiveFg,
                        enabled = !state.isLocked,
                        testTag = "rail.searchButton",
                        onClick = {
                            if (!state.isLocked) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onOpenCommandPalette()
                            }
                        },
                    )
                }

                if (supportsMultiWindow) {
                    DesktopTooltipBox(tooltipText = "Open New Window", shortcutHint = "Ctrl+N") {
                        SidebarItemRow(
                            icon = Icons.AutoMirrored.Rounded.OpenInNew,
                            label = "New Window",
                            shortcutHint = if (collapsed) null else "Ctrl+N",
                            badgeText = null,
                            showRunningDot = false,
                            selected = false,
                            collapsed = collapsed,
                            isDarkSurface = isDarkSurface,
                            activeBg = activeBg,
                            fgColor = inactiveFg,
                            enabled = !state.isLocked,
                            testTag = "rail.newWindowButton",
                            onClick = {
                                if (!state.isLocked) {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onOpenNewWindow()
                                }
                            },
                        )
                    }
                }
            }

            HorizontalDivider(
                color = borderColor,
                modifier = Modifier.padding(vertical = 6.dp),
            )

            DesktopTooltipBox(tooltipText = "Servers & Security", shortcutHint = "Ctrl+Shift+S") {
                SidebarItemRow(
                    icon = Icons.Rounded.MoreHoriz,
                    label = "Servers",
                    shortcutHint = if (collapsed) null else "Ctrl+Shift+S",
                    badgeText = null,
                    showRunningDot = false,
                    selected = false,
                    collapsed = collapsed,
                    isDarkSurface = isDarkSurface,
                    activeBg = activeBg,
                    fgColor = fgColor.copy(alpha = 0.8f),
                    enabled = !state.isLocked,
                    testTag = "rail.serverSwitcherButton",
                    onClick = {
                        if (!state.isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenServerSwitcher()
                        }
                    },
                )
            }
        }
        VerticalDivider(color = borderColor)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SidebarItemRow(
    icon: ImageVector,
    label: String,
    shortcutHint: String?,
    badgeText: String?,
    showRunningDot: Boolean,
    selected: Boolean,
    collapsed: Boolean,
    isDarkSurface: Boolean,
    activeBg: Color,
    fgColor: Color,
    enabled: Boolean,
    testTag: String,
    badgeTestTag: String? = null,
    onClick: () -> Unit,
    onSecondaryOrLongClick: (() -> Unit)? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(42.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(if (selected) activeBg else Color.Transparent)
            .pocketHoverAndFocusRing(
                shape = RoundedCornerShape(12.dp),
                isDarkSurface = isDarkSurface,
                enabled = enabled,
            )
            .pocketSecondaryClick(enabled = enabled && onSecondaryOrLongClick != null) {
                onSecondaryOrLongClick?.invoke()
            }
            .combinedClickable(
                enabled = enabled,
                role = Role.Tab,
                onClick = onClick,
                onLongClick = onSecondaryOrLongClick,
            )
            .padding(horizontal = if (collapsed) 0.dp else 10.dp)
            .testTag(testTag)
            .semantics {
                contentDescription = if (badgeText != null) "$label, $badgeText pending" else label
                this.selected = selected
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = if (collapsed) Arrangement.Center else Arrangement.Start,
    ) {
        BadgedBox(
            badge = {
                when {
                    badgeText != null -> Badge(
                        containerColor = PocketColors.Danger,
                        contentColor = Color.White,
                        modifier = if (badgeTestTag != null) Modifier.testTag(badgeTestTag) else Modifier,
                    ) {
                        Text(text = badgeText, fontSize = 9.sp, fontWeight = FontWeight.Bold)
                    }

                    showRunningDot -> Badge(containerColor = PocketColors.Ok)
                }
            },
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = fgColor,
                modifier = Modifier.size(20.dp),
            )
        }

        if (!collapsed) {
            Spacer(modifier = Modifier.width(10.dp))
            Text(
                text = label,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                color = fgColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f)
                    .testTag("$testTag.label"),
            )
            if (!shortcutHint.isNullOrBlank()) {
                Text(
                    text = shortcutHint,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 10.sp,
                    color = fgColor.copy(alpha = 0.65f),
                    maxLines = 1,
                )
            }
        }
    }
}

private fun sidebarTabIcon(tab: NativeDockTab, active: Boolean): ImageVector = when (tab) {
    NativeDockTab.HOME -> if (active) Icons.Rounded.Home else Icons.Outlined.Home
    NativeDockTab.AGENTS -> if (active) Icons.Rounded.Memory else Icons.Outlined.Memory
    NativeDockTab.NOTES -> if (active) Icons.Rounded.Description else Icons.Outlined.Description
    NativeDockTab.HUB -> if (active) Icons.Rounded.Dns else Icons.Outlined.Dns
}
